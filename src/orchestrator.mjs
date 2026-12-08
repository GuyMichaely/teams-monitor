// The monitor loop: find Teams chats with unread messages, read the new ones, alert
// on those that match an alert policy (now or after its delay), log everything for
// the dashboard. Chats stay unread. One process, one step at a time.

const CANCELLED = 'Monitor stopped before the alert was due';
const CANCELLED_AGENT = 'The monitor stopped: you have taken over';
// A chat whose read failed is retried on this many polls in all (about 10 minutes at the default interval).
const READ_ATTEMPTS = 40;

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './local-paths.mjs';
import { loadConfig } from './context.mjs';
import { loadState, saveState, logEvent, logEventToLatest, startEventSession } from './state.mjs';
import { cancelAllRequests } from './agent/requests.mjs';
import { cancelAllTimers } from './agent/timers.mjs';
import { STATUS_FILE as AGENT_STATUS_FILE } from './agent/paths.mjs';
import { createPoll } from './poll-status.mjs';
import { chatKind, isSelf } from './rules.mjs';
import { matchPolicies, messageFacts, policiesOf } from './policies.mjs';
import { cancelOrphanedAlerts, cancelPendingAlerts, scheduleAlert } from './delayed-alerts.mjs';
import { chatListReloadMinutes, readChatList, rememberChats, saveChatList } from './chat-list.mjs';
import { sendAgentAlert, sendAlert } from './alerts.mjs';
import { agentSettings } from './agent/settings.mjs';
import { EMOJI } from './agent/format.mjs';
import { monitorMessage } from './teams-messages.mjs';
import { applyDueStatus } from './status-schedule.mjs';

const STOP_FILE = join(DATA_DIR, 'STOP'), HEARTBEAT_FILE = join(DATA_DIR, 'heartbeat.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const errorText = error => String(error?.message || error || 'unknown error').slice(0, 300);

export function requestStop() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STOP_FILE, `stop requested ${new Date().toISOString()}\n`);
}

// Break glass: only a fresh heartbeat permits signalling, never an old PID file.
export function hardStop({ maxHeartbeatAgeMs = 120000 } = {}) {
  requestStop();
  let heartbeat;
  try { heartbeat = JSON.parse(readFileSync(HEARTBEAT_FILE, 'utf8')); }
  catch { return { killed: false, reason: 'no heartbeat file' }; }
  const pid = heartbeat?.pid, age = Date.now() - Date.parse(heartbeat.at);
  if (!pid || !(age >= 0 && age < maxHeartbeatAgeMs)) return { killed: false, pid, reason: 'stale or invalid heartbeat; not killing' };
  try {
    process.kill(pid, 'SIGKILL');
    rmSync(HEARTBEAT_FILE, { force: true }); rmSync(STOP_FILE, { force: true });
    cancelOrphanedAlerts(CANCELLED);
    // The agent's part of a deliberate stop (round 3): waiting approvals are cancelled and
    // timers handed over. The harness exits when its parent's pipe closes.
    for (const request of cancelAllRequests()) logEventToLatest({ kind: request.kind === 'question' ? 'agent_question' : 'agent_approval', tool: request.tool, question: request.question, decision: 'cancelled', status: 'cancelled' });
    cancelAllTimers(CANCELLED_AGENT, logEventToLatest);
    markAgentStopped();
    return { killed: true, pid };
  } catch (error) {
    if (error.code === 'ESRCH') return { killed: false, pid, reason: 'process not found' };
    throw error;
  }
}

// The dashboard reads the agent's status file; a killed monitor can't clear it itself.
function markAgentStopped() {
  try {
    const status = JSON.parse(readFileSync(AGENT_STATUS_FILE, 'utf8'));
    writeFileSync(AGENT_STATUS_FILE, JSON.stringify({ ...status, active: false, session: null, queued: 0, retryAt: null, updatedAt: new Date().toISOString() }, null, 2) + '\n');
  } catch { /* no status yet */ }
}

/** Teams over its own web services (monitor.mjs). Loaded lazily so tests can inject fakes. */
export async function teamsIO() {
  const { createTeamsIO } = await import('./monitor.mjs');
  return createTeamsIO();
}

// How far back each poll asks Teams for updated chats, beyond the last poll's start:
// clocks differ, and a message's arrival time is the server's.
const OVERLAP_MS = 60_000;
// A chat list load that failed is tried again after a minute.
const CHAT_LIST_RETRY_MS = 60_000;
// Reactions: Teams files a reaction a moment after it is made, so a poll also looks at
// reactions this much older than the feed version it read up to; the ones already
// handled are remembered for an hour.
const REACTION_OVERLAP_MS = 60_000, REACTION_MEMORY_MS = 3600_000;
let reactionError = null; // the last failed feed read, logged once until it changes

/**
 * Reactions others made to my messages since the last poll, for the agent (the policies
 * have no reaction conditions). In policies mode the feed is only skipped forward, so
 * switching to the agent doesn't replay old reactions.
 */
async function newReactions({ state, io, agent, startMs, meId }) {
  if (!io.reactions) return [];
  const since = Math.max(state.feedVersion || 0, startMs);
  if (!agent) { state.feedVersion = Math.max(since, io.feedVersion?.() || 0); return []; }
  let found;
  try { found = await io.reactions(since); reactionError = null; }
  catch (error) {
    if (errorText(error) !== reactionError) logEvent({ kind: 'error', error: `Could not read reactions to your messages: ${errorText(error)}` });
    reactionError = errorText(error);
    return [];
  }
  const handled = state.reactionsHandled ||= {};
  const items = [];
  const people = new Map((readChatList()?.people || []).map(person => [person.id, person.name]));
  for (const { chat, raw, reactions, names = {} } of found.messages) {
    const message = monitorMessage(raw);
    for (const reaction of reactions) {
      const key = `${chat.id}/${raw.id}/${reaction.by}/${reaction.key}/${reaction.time}`;
      if (reaction.by === meId || handled[key] || reaction.time < Math.max(since - REACTION_OVERLAP_MS, startMs)) continue;
      handled[key] = reaction.time;
      const by = { id: reaction.by, name: people.get(reaction.by) || names[reaction.by] || null };
      const kind = chatKind(chat.id);
      items.push({ kind: 'reaction', chat: { id: chat.id, name: chat.name, kind }, raw, reaction: { key: reaction.key, by, time: new Date(reaction.time).toISOString() }, at: reaction.time });
      logEvent({ kind: 'reaction', chat: chat.name, chatKind: kind, author: by.name || by.id, emoji: EMOJI[reaction.key] || reaction.key,
        text: String(message?.text || '').slice(0, 1000), time: new Date(reaction.time).toISOString(), agent: true });
    }
  }
  for (const [key, time] of Object.entries(handled)) if (time < Date.now() - REACTION_MEMORY_MS) delete handled[key];
  state.feedVersion = Math.max(since, found.version);
  return items.sort((a, b) => a.at - b.at);
}

/**
 * One pass over the chats with unread messages. Only messages past what I have read and
 * past what the monitor already handled (state.cursors, per chat) are looked at; nothing
 * is marked read. Messages older than startedAt are skipped but never alert, so a restart
 * does not replay the unread backlog.
 *
 * In agent mode (agent given), new messages from other people go to the agent instead
 * of the policies, with reactions others made to my messages: agent.enqueue(items) once
 * per poll.
 */
export async function pollOnce({ config, state, startedAt, io, deliver = sendAlert, poll, agent = null }) {
  const me = config.alerts?.mentionNames || [];
  const policies = policiesOf(config);
  const started = Date.now(), startMs = Date.parse(startedAt);
  const cursors = state.cursors ||= {};
  // A chat that couldn't be read is tried again on the next polls, as long as Teams still lists it.
  const retries = state.readRetries ||= {};
  const since = Math.max(startMs, Math.min(state.lastPollAt ?? startMs, ...Object.values(retries).map(retry => retry.latestId))) - OVERLAP_MS;
  // Every chat updated since then keeps the dashboard's chat list in step (new chats,
  // renames, recent activity); the unread ones are read.
  const changed = await io.changed(since);
  rememberChats(changed.filter(chat => chat.known !== false), since);
  const unread = changed.filter(chat => chat.unread);
  // A failed chat no longer unread was read in Teams (the window above lists it while it
  // is unread): nothing left to alert on, and its retry would keep the window open.
  for (const threadId of Object.keys(retries)) if (!unread.some(chat => chat.threadId === threadId)) delete retries[threadId];
  const meId = io.me?.() || readChatList()?.me || null; // my Teams user ID, for mentions(me)
  const forAgent = [];
  for (const chat of unread) {
    // Older messages never alert, so a chat never read (a meeting chat, a channel) isn't read back to its start.
    const after = Math.max(chat.readUpTo, cursors[chat.threadId] || 0, startMs - 1);
    if (chat.latestId <= after) continue;
    let messages;
    try { messages = await io.read(chat, after); }
    catch (error) {
      poll.state.errors++;
      const retry = retries[chat.threadId] ||= { name: chat.name, latestId: chat.latestId, attempts: 0, error: null };
      retry.attempts++;
      const giveUp = retry.attempts >= READ_ATTEMPTS;
      // Logged when it starts failing (or fails differently) and when the monitor gives up, not every poll.
      if (giveUp || retry.error !== errorText(error)) logEvent({ kind: 'error', chat: chat.name, error: `Could not read chat: ${errorText(error)}${giveUp ? ` (gave up after ${READ_ATTEMPTS} attempts)` : ''}` });
      retry.error = errorText(error);
      if (giveUp) { delete retries[chat.threadId]; cursors[chat.threadId] = chat.latestId; }
      continue;
    }
    delete retries[chat.threadId];
    const valid = (Array.isArray(messages) ? messages : []).filter(message => message && typeof message.text === 'string' && typeof message.author === 'string')
      .sort((a, b) => Number(a.id) - Number(b.id));
    cursors[chat.threadId] = Math.max(chat.latestId, ...valid.map(message => Number(message.id) || 0));
    for (const message of valid) {
      if (!(Date.parse(message.time) >= startMs)) continue;
      poll.state.handled++;
      const facts = messageFacts({ chat: chat.name, threadId: chat.threadId, message, me, meId });
      const mine = facts.kind === 'self' || isSelf(message.author, me) || (meId && message.authorId === meId);
      // Agent mode: the agent decides, the policies are its fallback. My own messages never wake it.
      if (agent && !mine) {
        forAgent.push({ chat: { id: chat.threadId, name: chat.name, kind: facts.kind }, message, facts, at: Date.parse(message.time) || Date.now() });
        logEvent({ kind: 'message', chat: chat.name, chatKind: facts.kind, author: message.author, text: message.text.slice(0, 1000), time: message.time, policies: [], agent: true });
        continue;
      }
      // My own messages (and the self-chat) never alert; see isSelf.
      const { matched, delaySeconds } = mine
        ? { matched: [], delaySeconds: null } : matchPolicies(policies, facts);
      const names = matched.map(policy => policy.name);
      const alert = { chat: chat.name, author: message.author, text: message.text, time: message.time };
      const event = { kind: 'message', chat: chat.name, chatKind: facts.kind, author: message.author,
        text: message.text.slice(0, 1000), time: message.time, policies: names };
      if (delaySeconds === 0) {
        event.alert = await deliver(alert, config);
        if (!event.alert.delivered) poll.state.errors++;
      } else if (delaySeconds > 0) {
        const entry = scheduleAlert({ id: randomUUID(), chat: chat.name, author: message.author, text: event.text, time: message.time, policies: names },
          delaySeconds, async record => {
            logEvent({ kind: 'alert', chat: record.chat, author: record.author, text: record.text, policies: record.policies,
              delaySeconds, alert: await deliver(alert, config) });
          });
        event.alert = { scheduled: true, delaySeconds, sendAt: entry.sendAt };
      }
      logEvent(event);
    }
  }
  forAgent.push(...await newReactions({ state, io, agent, startMs, meId }));
  state.lastPollAt = started;
  await saveState(state);
  if (agent && forAgent.length) agent.enqueue(forAgent);
}

/** Agent mode's parts: the agent's Teams operations and the runner, on the monitor's Teams sign-in. */
async function createAgent({ getConfig, io, deliver, deliverAgent }) {
  const [{ createRunner }, { createTeamsOps }] = await Promise.all([import('./agent/runner.mjs'), import('./agent/teams-ops.mjs')]);
  const ops = createTeamsOps({ api: io.api, auth: io.auth, myName: () => getConfig().alerts?.mentionNames?.[0] || null });
  const runner = createRunner({ getConfig, ops, log: logEvent, deliverAlert: deliver, deliverAgentAlert: deliverAgent,
    myName: () => getConfig().alerts?.mentionNames?.[0] || null });
  return {
    runner,
    stop: (reason, { deactivate = false } = {}) => deactivate ? runner.deactivate(reason) : runner.stop(reason),
  };
}

export async function run({ io, deliver = sendAlert, deliverAgent = sendAgentAlert, signal, configLoader = loadConfig, agentFactory = createAgent } = {}) {
  let config = await configLoader();
  let other;
  try { other = JSON.parse(readFileSync(HEARTBEAT_FILE, 'utf8')); } catch {}
  if (other?.pid && other.pid !== process.pid && Date.now() - Date.parse(other.at) < 120000) {
    let alive = false; try { process.kill(other.pid, 0); alive = true; } catch {}
    if (alive) throw new Error(`Another monitor (PID ${other.pid}) is running; stop it first.`);
  }
  io ||= await teamsIO();
  const owner = { pid: process.pid, runId: randomUUID() };
  const startedAt = new Date().toISOString();
  const state = await loadState();
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stopped = () => controller.signal.aborted || signal?.aborted || existsSync(STOP_FILE);
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  rmSync(STOP_FILE, { force: true });
  startEventSession(); // each run logs to its own file
  cancelOrphanedAlerts(CANCELLED); // a crash or kill left these behind
  logEvent({ kind: 'started', pid: process.pid });
  let lastError = null, agent = null, agentFailedAt = 0;
  let chatListAt = 0, chatListLoaded = false, chatListError = null;
  // Scheduled status changes (status-schedule.mjs), checked every second between polls.
  const statusRetryAt = new Map();
  let statusCheckedAt = 0, statusError = null;
  const statusTick = async () => {
    if (!io.setStatus || Date.now() - statusCheckedAt < 1000) return;
    statusCheckedAt = Date.now();
    try {
      await applyDueStatus({ setStatus: (availability, until) => io.setStatus(availability, until), log: logEvent, retryAt: statusRetryAt });
      statusError = null;
    } catch (error) { // the schedule file itself; logged once until it changes
      if (errorText(error) !== statusError) logEvent({ kind: 'error', error: `Status schedule: ${errorText(error)}` });
      statusError = errorText(error);
    }
  };
  try {
    while (!stopped()) {
      try { config = await configLoader(); } catch { /* keep the last valid config */ }
      const intervalMs = Math.max(1000, Number(config.pollIntervalMs) || 15000);
      // The mode switch (round 4): the agent starts with the next poll and stops on a switch back.
      const agentMode = agentSettings(config).mode === 'agent';
      if (agentMode && !agent && Date.now() - agentFailedAt > 60_000) {
        try { agent = await agentFactory({ getConfig: () => config, io, deliver, deliverAgent }); logEvent({ kind: 'agent_mode', on: true }); }
        catch (error) { agentFailedAt = Date.now(); logEvent({ kind: 'error', error: `Agent mode could not start, so the policies handle messages: ${errorText(error)}` }); }
      } else if (!agentMode && agent) {
        const stopping = agent; agent = null;
        await stopping.stop('Switched to policies', { deactivate: true }).catch(error => logEvent({ kind: 'error', error: `Stopping the agent: ${errorText(error)}` }));
        logEvent({ kind: 'agent_mode', on: false });
      }
      // Only a real polling pass refreshes the heartbeat.
      try { writeFileSync(HEARTBEAT_FILE, JSON.stringify({ ...owner, at: new Date().toISOString() }) + '\n'); } catch {}
      // The dashboard's chat list (chats, people, my ID) from Teams' cache, when the run
      // starts and every chatListReloadMinutes. Logged on the run's first load and after a
      // failure; an error is logged once until it changes.
      const chatListWaitMs = chatListError ? CHAT_LIST_RETRY_MS : chatListReloadMinutes(config) * 60_000;
      if (io.teamsCache && Date.now() - chatListAt >= chatListWaitMs) {
        chatListAt = Date.now();
        try {
          const saved = saveChatList(await io.teamsCache());
          if (!chatListLoaded || chatListError) logEvent({ kind: 'chats_loaded', count: saved.chats, otherChats: saved.otherChats, people: saved.people });
          chatListLoaded = true; chatListError = null;
        } catch (error) {
          if (errorText(error) !== chatListError) logEvent({ kind: 'error', error: `Could not load the Teams chat list: ${errorText(error)}` });
          chatListError = errorText(error);
        }
      }
      const poll = createPoll(intervalMs);
      let failure;
      try {
        await poll.update();
        const agentPort = agent ? { enqueue: items => agent.runner.enqueue(items) } : null;
        await pollOnce({ config, state, startedAt, io, deliver, poll, agent: agentPort });
        if (lastError) logEvent({ kind: 'recovered', message: 'Teams polling works again.' });
        lastError = null;
      } catch (error) {
        failure = error;
        // Teams being down fails every poll; log the first and any change, not each repeat.
        if (errorText(error) !== lastError) logEvent({ kind: 'error', error: `Poll failed: ${errorText(error)}` });
        lastError = errorText(error);
      } finally { await poll.finish(failure); }
      const next = Date.now() + intervalMs;
      // Timers, stuck detection and retries run between polls too.
      while (!stopped() && Date.now() < next) {
        if (agent) await agent.runner.tick();
        await statusTick();
        await sleep(250);
      }
    }
  } finally {
    // A deliberate stop: the user has taken over (waiting approvals and timers are cancelled).
    if (agent) await agent.stop(CANCELLED_AGENT).catch(error => logEvent({ kind: 'error', error: `Stopping the agent: ${errorText(error)}` }));
    await cancelPendingAlerts(CANCELLED);
    io.stop?.();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    try { if (JSON.parse(readFileSync(HEARTBEAT_FILE, 'utf8')).runId === owner.runId) rmSync(HEARTBEAT_FILE, { force: true }); } catch {}
    logEvent({ kind: 'stopped', pid: process.pid });
  }
}
