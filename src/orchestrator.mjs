// The monitor loop: find unread Teams chats, read them, alert on new messages
// that match the rules, mark the chats read, log everything for the dashboard.
// One process, one step at a time, no queues.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './local-paths.mjs';
import { loadConfig } from './context.mjs';
import { loadState, saveState, markSeen, logEvent } from './state.mjs';
import { createPoll } from './poll-status.mjs';
import { alertReasons, chatKind } from './rules.mjs';
import { sendAlert } from './alerts.mjs';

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
    return { killed: true, pid };
  } catch (error) {
    if (error.code === 'ESRCH') return { killed: false, pid, reason: 'process not found' };
    throw error;
  }
}

/** Real Teams access over CDP. Loaded lazily so tests can inject fakes. */
export async function teamsIO() {
  const { getUnreadChats, readChat, markChatRead } = await import('./monitor.mjs');
  const { readReceipt } = await import('./teams-read-state.mjs');
  return {
    unread: () => getUnreadChats(),
    read: chat => readChat(chat, 15),
    markRead: (chat, messages) => markChatRead(chat, readReceipt(messages)),
  };
}

/**
 * One pass over the unread chats. Messages older than startedAt are recorded as
 * seen but never alert, so a restart does not replay the unread backlog.
 */
export async function pollOnce({ config, state, startedAt, io, deliver = sendAlert, poll }) {
  const me = config.alerts?.mentionNames || [];
  const unread = await io.unread();
  await poll.update({ unreadChats: unread.length, unreadFound: unread.length, unreadCheckedAt: new Date().toISOString(),
    targets: unread.length, status: 'processing', stage: 'Reading chats' });
  for (const chat of unread) {
    await poll.update({ currentChat: chat.name, stage: 'Reading messages' });
    const kind = chatKind(chat.threadId);
    let messages;
    try { ({ messages } = await io.read(chat.name)); }
    catch (error) {
      poll.state.errors++;
      logEvent({ kind: 'error', chat: chat.name, error: `Could not read chat: ${errorText(error)}` });
      continue;
    }
    poll.state.examined++;
    if (!Array.isArray(messages)) messages = [];
    const valid = messages.filter(message => message && typeof message.text === 'string' && typeof message.author === 'string');
    for (const message of [...valid].sort((a, b) => (Date.parse(a.time) || 0) - (Date.parse(b.time) || 0))) {
      if (!markSeen(state, chat.name, message)) continue;
      if (!(Date.parse(message.time) >= Date.parse(startedAt))) continue;
      poll.state.handled++;
      const reasons = alertReasons({ chat: chat.name, kind, message, me });
      const event = { kind: 'message', chat: chat.name, chatKind: kind, author: message.author,
        text: message.text.slice(0, 1000), time: message.time, reasons };
      if (reasons.length) {
        const result = await deliver({ chat: chat.name, author: message.author, text: message.text, time: message.time }, config);
        event.alert = result;
        if (!result.delivered) poll.state.errors++;
      }
      logEvent(event);
    }
    // Opening a chat does not reliably mark it read; acknowledge only a fully captured tail.
    if (valid.length && valid.length === messages.length) {
      try {
        const result = await io.markRead(chat.name, messages);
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
}

export async function run({ io, deliver = sendAlert, signal, configLoader = loadConfig } = {}) {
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
  logEvent({ kind: 'started', pid: process.pid });
  let lastError = null;
  try {
    while (!stopped()) {
      try { config = await configLoader(); } catch { /* keep the last valid config */ }
      const intervalMs = Math.max(1000, Number(config.pollIntervalMs) || 15000);
      // Only a real polling pass refreshes the heartbeat.
      try { writeFileSync(HEARTBEAT_FILE, JSON.stringify({ ...owner, at: new Date().toISOString() }) + '\n'); } catch {}
      const poll = createPoll(intervalMs);
      let failure;
      try {
        await poll.update();
        await pollOnce({ config, state, startedAt, io, deliver, poll });
        if (lastError) logEvent({ kind: 'recovered', message: 'Teams polling works again.' });
        lastError = null;
      } catch (error) {
        failure = error;
        // Teams being down fails every poll; log the first and any change, not each repeat.
        if (errorText(error) !== lastError) logEvent({ kind: 'error', error: `Poll failed: ${errorText(error)}` });
        lastError = errorText(error);
      } finally { await poll.finish(failure); }
      const next = Date.now() + intervalMs;
      while (!stopped() && Date.now() < next) await sleep(250);
    }
  } finally {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    try { if (JSON.parse(readFileSync(HEARTBEAT_FILE, 'utf8')).runId === owner.runId) rmSync(HEARTBEAT_FILE, { force: true }); } catch {}
    logEvent({ kind: 'stopped', pid: process.pid });
  }
}
