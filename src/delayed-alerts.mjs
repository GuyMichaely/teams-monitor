// Alerts held back by a policy's delay.
//
// User decision (November 24, 2026, made for main and kept for policies): a delayed
// alert is sent when due even if the message was read in Teams meanwhile. Only
// stopping the monitor before it is due cancels it.
//
// Pending alerts live in the monitor process. data/pending-alerts.json mirrors them
// so a hard stop (the dashboard's Stop kills the process) can still log each
// cancellation; the next monitor start logs anything a crash left behind.
// Never resend from that file: a restart is a stop.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './local-paths.mjs';
import { logEvent } from './state.mjs';

export const PENDING_ALERTS_FILE = join(DATA_DIR, 'pending-alerts.json');

const pending = new Map(); // id -> { timer, entry }
let sending = Promise.resolve(); // due alerts go out one at a time, in order

function persist() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const temporary = PENDING_ALERTS_FILE + '.tmp';
    writeFileSync(temporary, JSON.stringify([...pending.values()].map(p => p.entry), null, 2) + '\n');
    renameSync(temporary, PENDING_ALERTS_FILE);
  } catch { /* the in-memory timers are authoritative; the file only feeds cancellation logs */ }
}

/** Run send(entry) after delaySeconds. entry: { id, chat, author, text, time, policies }. */
export function scheduleAlert(entry, delaySeconds, send) {
  const record = { ...entry, delaySeconds, sendAt: new Date(Date.now() + delaySeconds * 1000).toISOString() };
  const timer = setTimeout(() => {
    pending.delete(record.id);
    persist();
    sending = sending.then(() => send(record)).catch(error => logEvent({ kind: 'error', chat: record.chat, error: `Delayed alert failed: ${error.message}` }));
  }, delaySeconds * 1000);
  pending.set(record.id, { timer, entry: record });
  persist();
  return record;
}

export const pendingAlertCount = () => pending.size;

/** Drop one waiting alert (an agent retry handled its message in time). Returns whether it was waiting. */
export function cancelScheduledAlert(id) {
  const entry = pending.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(id);
  persist();
  return true;
}

function logCancelled(entries, reason) {
  for (const e of entries) {
    if (!e || typeof e.chat !== 'string') continue;
    logEvent({ kind: 'alert_cancelled', chat: e.chat, author: e.author, text: e.text, policies: e.policies, sendAt: e.sendAt, reason });
  }
}

/** Graceful monitor stop: cancel everything not yet due, then let a due send finish. */
export async function cancelPendingAlerts(reason) {
  const entries = [...pending.values()].map(p => { clearTimeout(p.timer); return p.entry; });
  pending.clear();
  rmSync(PENDING_ALERTS_FILE, { force: true });
  logCancelled(entries, reason);
  await sending;
  return entries.length;
}

/** Alerts a killed or crashed monitor left behind. Only call when that process is gone. */
export function cancelOrphanedAlerts(reason) {
  let entries;
  try { entries = JSON.parse(readFileSync(PENDING_ALERTS_FILE, 'utf8')); }
  catch { return 0; }
  rmSync(PENDING_ALERTS_FILE, { force: true });
  if (!Array.isArray(entries)) return 0;
  logCancelled(entries, reason);
  return entries.length;
}
