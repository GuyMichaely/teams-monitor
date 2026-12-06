// The monitor loop: find unread Teams chats, read them, alert on new messages
// that match an alert policy (now or after its delay), mark the chats read, log
// everything for the dashboard. One process, one step at a time.

const CANCELLED = 'Monitor stopped before the alert was due';
const CANCELLED_AGENT = 'The monitor stopped: you have taken over';
// A chat whose read failed is retried on this many polls in all (about 10 minutes at the default interval).
const READ_ATTEMPTS = 40;

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './local-paths.mjs';
import { loadConfig } from './context.mjs';
import { loadState, saveState, markSeen, logEvent, logEventToLatest, startEventSession } from './state.mjs';
import { cancelAllRequests } from './agent/requests.mjs';
import { cancelAllTimers } from './agent/timers.mjs';
import { STATUS_FILE as AGENT_STATUS_FILE } from './agent/paths.mjs';
import { createPoll } from './poll-status.mjs';
import { isSelf } from './rules.mjs';
import { matchPolicies, messageFacts, policiesOf } from './policies.mjs';
import { cancelOrphanedAlerts, cancelPendingAlerts, scheduleAlert } from './delayed-alerts.mjs';
import { chatListRequested, clearChatListRequest, readChatList, rememberChats, requestChatList, saveChatList } from './chat-list.mjs';
import { sendAgentAlert, sendAlert } from './alerts.mjs';
import { agentSettings } from './agent/settings.mjs';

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

/** Real Teams access over CDP. Loaded lazily so tests can inject fakes. */
export async function teamsIO() {
  const { getUnreadChats, readChat, markChatRead, getFullChatList, readTeamsCache } = await import('./monitor.mjs');
  const { readReceipt } = await import('./teams-read-state.mjs');
  return {
    unread: () => getUnreadChats(),
    read: (chat, threadId) => readChat(chat, 15, undefined, threadId),
    markRead: (chat, messages, threadId) => markChatRead(chat, readReceipt(messages), undefined, undefined, threadId),
    chatList: cancelled => getFullChatList(undefined, cancelled),
    teamsCache: () => readTeamsCache(),
  };
}

/** One Teams job at a time: polls, and the agent's sign-in refresh (a Teams reload). */
export function createLock() {
  let tail = Promise.resolve();
  return { run(work) { const result = tail.then(work, work); tail = result.catch(() => {}); return result; } };
}

/**
 * One pass over the unread chats. Messages older than startedAt are recorded as
 * seen but never alert, so a restart does not replay the unread backlog.
 *
 * In agent mode (agent given), new messages from other people go to the agent instead
 * of the policies: agent.enqueue(items) once per poll. agent.skipUnread(chat) says
 * whether a chat the agent marked unread still has nothing new (it is then left alone).
 */
export async function pollOnce({ config, state, startedAt, io, deliver = sendAlert, poll, agent = null }) {
  const me = config.alerts?.mentionNames || [];
  const policies = policiesOf(config);
  const unread = await io.unread();
  rememberChats(unread);
  const meId = readChatList()?.me || null; // my Teams user ID, for mentions(me)
  const forAgent = [];
  // Opening a chat can mark it read even when reading it then fails, so a failed chat
  // is read again on the next polls whether or not it still shows as unread.
  const retries = state.readRetries ||= {};
  const retryKey = chat => chat.threadId || chat.name;
  const chats = [...unread];
  for (const retry of Object.values(retries)) {
    if (!chats.some(chat => retryKey(chat) === retryKey(retry))) chats.push({ name: retry.name, threadId: retry.threadId || null });
  }
  for (const chat of chats) {
    try { if (agent?.skipUnread && await agent.skipUnread(chat)) continue; } catch { /* check failed: read it as usual */ }
    let messages;
    try { ({ messages } = await io.read(chat.name, chat.threadId)); }
    catch (error) {
      poll.state.errors++;
      const retry = retries[retryKey(chat)] ||= { name: chat.name, threadId: chat.threadId || null, attempts: 0 };
      retry.attempts++;
      const giveUp = retry.attempts >= READ_ATTEMPTS;
      if (giveUp) delete retries[retryKey(chat)];
      logEvent({ kind: 'error', chat: chat.name, error: `Could not read chat: ${errorText(error)}${giveUp ? ` (gave up after ${READ_ATTEMPTS} attempts)` : ''}` });
      continue;
    }
    delete retries[retryKey(chat)];
    if (!Array.isArray(messages)) messages = [];
    const valid = messages.filter(message => message && typeof message.text === 'string' && typeof message.author === 'string');
    for (const message of [...valid].sort((a, b) => (Date.parse(a.time) || 0) - (Date.parse(b.time) || 0))) {
      if (!markSeen(state, chat.name, message)) continue;
      if (!(Date.parse(message.time) >= Date.parse(startedAt))) continue;
      poll.state.handled++;
      const facts = messageFacts({ chat: chat.name, threadId: chat.threadId, message, me, meId });
      const mine = facts.kind === 'self' || isSelf(message.author, me) || (meId && message.authorId === meId);
      // Agent mode: the agent decides, the policies are its fallback. My own messages never wake it.
      if (agent && !mine && chat.threadId) {
        forAgent.push({ chat: { id: chat.threadId, name: chat.name, kind: /meeting_/.test(chat.threadId) ? 'meeting' : facts.kind }, message, facts, at: Date.parse(message.time) || Date.now() });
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
    // Opening a chat does not reliably mark it read; acknowledge only a fully captured tail.
    if (valid.length && valid.length === messages.length) {
      try {
        const result = await io.markRead(chat.name, messages, chat.threadId);
        if (!result?.verified && result?.state !== 'changed') {
          poll.state.errors++;
          logEvent({ kind: 'error', chat: chat.name, error: `Could not mark chat read (${result?.reason || result?.state || 'unconfirmed'})` });
        }
      } catch (error) {
        poll.state.errors++;
        logEvent({ kind: 'error', chat: chat.name, error: `Could not mark chat read: ${errorText(error)}` });
      }
    }
  }
  await saveState(state);
  if (agent && forAgent.length) agent.enqueue(forAgent);
}

/** Agent mode's parts: Teams' sign-in, its web API, the agent's Teams operations and the runner. */
async function createAgent({ getConfig, lock, deliver, deliverAgent, agentUnread }) {
  const [{ createRunner }, { createTeamsOps }, { createTeamsApi }, { createTeamsAuth }] = await Promise.all([
    import('./agent/runner.mjs'), import('./agent/teams-ops.mjs'), import('./teams-api.mjs'), import('./teams-auth.mjs')]);
  const auth = createTeamsAuth({ log: logEvent });
  auth.start();
  const api = createTeamsApi({ auth, lock: work => lock.run(work) });
  const ops = createTeamsOps({ api, auth, myName: () => getConfig().alerts?.mentionNames?.[0] || null,
    onMarkedUnread: (chatId, latestId) => agentUnread.set(chatId, latestId) });
  const runner = createRunner({ getConfig, ops, log: logEvent, deliverAlert: deliver, deliverAgentAlert: deliverAgent,
    myName: () => getConfig().alerts?.mentionNames?.[0] || null });
  return {
    runner, auth,
    // A chat the agent marked unread stays unread until something new arrives in it.
    async skipUnread(chat) {
      const marked = agentUnread.get(chat.threadId);
      if (!marked) return false;
      const latest = (await ops.latest([chat.threadId]))[chat.threadId];
      if (latest && String(latest.id) === marked) return true;
      agentUnread.delete(chat.threadId);
      return false;
    },
    async stop(reason, { deactivate = false } = {}) {
      try { await (deactivate ? runner.deactivate(reason) : runner.stop(reason)); }
      finally { auth.stop(); }
    },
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
  let lastError = null, chatListTried = false, agent = null, agentFailedAt = 0;
  const lock = createLock(), agentUnread = new Map();
  try {
    while (!stopped()) {
      try { config = await configLoader(); } catch { /* keep the last valid config */ }
      const intervalMs = Math.max(1000, Number(config.pollIntervalMs) || 15000);
      // The mode switch (round 4): the agent starts with the next poll and stops on a switch back.
      const agentMode = agentSettings(config).mode === 'agent';
      if (agentMode && !agent && Date.now() - agentFailedAt > 60_000) {
        try { agent = await agentFactory({ getConfig: () => config, lock, deliver, deliverAgent, agentUnread }); logEvent({ kind: 'agent_mode', on: true }); }
        catch (error) { agentFailedAt = Date.now(); logEvent({ kind: 'error', error: `Agent mode could not start, so the policies handle messages: ${errorText(error)}` }); }
      } else if (!agentMode && agent) {
        const stopping = agent; agent = null;
        await stopping.stop('Switched to policies', { deactivate: true }).catch(error => logEvent({ kind: 'error', error: `Stopping the agent: ${errorText(error)}` }));
        logEvent({ kind: 'agent_mode', on: false });
      }
      // Only a real polling pass refreshes the heartbeat.
      try { writeFileSync(HEARTBEAT_FILE, JSON.stringify({ ...owner, at: new Date().toISOString() }) + '\n'); } catch {}
      // The dashboard's chat picker asks for the full list; load it once per run if missing.
      // Polling waits meanwhile, so the two never toggle Teams' filters at the same time.
      if (io.chatList && !chatListTried && !readChatList()) requestChatList();
      if (io.chatList && chatListRequested()) {
        chatListTried = true;
        // The dashboard cancels by deleting the request; the old list is kept.
        try {
          const rows = await io.chatList(() => !chatListRequested() || stopped());
          // People and cache-only chats; the chat list is still saved if this fails.
          let cache = null;
          if (io.teamsCache) try { cache = await io.teamsCache(); }
          catch (error) { logEvent({ kind: 'error', error: `Could not read people and other chats from Teams' cache: ${errorText(error)}` }); }
          const saved = saveChatList(rows, cache);
          logEvent({ kind: 'chats_loaded', count: saved.chats, otherChats: saved.otherChats, people: saved.people });
        }
        catch (error) {
          if (error.cancelled) logEvent({ kind: 'chats_cancelled' });
          else logEvent({ kind: 'error', error: `Could not load the Teams chat list: ${errorText(error)}` });
        } finally { clearChatListRequest(); }
      }
      const poll = createPoll(intervalMs);
      let failure;
      try {
        await poll.update();
        const agentPort = agent ? { enqueue: items => agent.runner.enqueue(items), skipUnread: chat => agent.skipUnread(chat) } : null;
        await lock.run(() => pollOnce({ config, state, startedAt, io, deliver, poll, agent: agentPort }));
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
        await sleep(250);
      }
    }
  } finally {
    clearChatListRequest(); // nothing will load it until the monitor starts again
    // A deliberate stop: the user has taken over (waiting approvals and timers are cancelled).
    if (agent) await agent.stop(CANCELLED_AGENT).catch(error => logEvent({ kind: 'error', error: `Stopping the agent: ${errorText(error)}` }));
    await cancelPendingAlerts(CANCELLED);
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    try { if (JSON.parse(readFileSync(HEARTBEAT_FILE, 'utf8')).runId === owner.runId) rmSync(HEARTBEAT_FILE, { force: true }); } catch {}
    logEvent({ kind: 'stopped', pid: process.pid });
  }
}
