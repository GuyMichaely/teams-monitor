// Fixed-delay phone alerts (alerts.delayMs, set on the dashboard).
//
// User decision (November 24, 2026): an alert waits the configured delay and is
// then sent regardless of whether the message was read in Teams meanwhile. The
// only thing that cancels it is stopping the monitor before it is due.
//
// Pending alerts therefore live only in the monitor process. data/pending-alerts.json
// mirrors them so a hard stop (the dashboard's Stop kills the process) can still
// log each cancellation; the next monitor start logs anything a crash left behind.
// Never resend from that file: a restart is a stop.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './local-paths.mjs';
import { logActivity } from './state.mjs';

export const PENDING_ALERTS_FILE = join(DATA_DIR, 'pending-alerts.json');
export const MAX_ALERT_DELAY_MS = 3_600_000;

const pending = new Map(); // id -> { timer, entry }
// Due alerts send one at a time: concurrent sendAlert calls would race on the
// persisted transport/failover state in alert-runtime.
let sending = Promise.resolve();

export function validAlertDelay(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_ALERT_DELAY_MS;
}

export function alertDelayMs(config) {
  const value = Number(config?.alerts?.delayMs ?? 0);
  return validAlertDelay(value) ? value : 0;
}

function persist() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const temporary = PENDING_ALERTS_FILE + '.tmp';
    writeFileSync(temporary, JSON.stringify([...pending.values()].map(p => p.entry), null, 2) + '\n');
    renameSync(temporary, PENDING_ALERTS_FILE);
  } catch { /* the in-memory timers are authoritative; the file only feeds cancellation logs */ }
}

/** Schedule send(entry) after delayMs. entry needs flowId, flowStartedAt and chat for the log. */
export function scheduleAlert(entry, delayMs, send) {
  const record = { ...entry, delayMs, sendAt: new Date(Date.now() + delayMs).toISOString() };
  const timer = setTimeout(() => {
    pending.delete(record.id);
    persist();
    sending = sending.then(() => send(record)).catch(error => console.error('delayed alert failed: ' + error.message));
  }, delayMs);
  pending.set(record.id, { timer, entry: record });
  persist();
  return record;
}

export function pendingAlertCount() { return pending.size; }

async function logCancelled(entries, reason) {
  for (const e of entries) {
    if (!e || typeof e.flowId !== 'string' || typeof e.chat !== 'string') continue;
    await logActivity({ kind: 'flow', flowId: e.flowId, flowStartedAt: e.flowStartedAt, stage: 'effect', chat: e.chat,
      effect: 'phone_alert', status: 'cancelled', reason, ruleId: e.ruleId, delayMs: e.delayMs, sendAt: e.sendAt });
  }
}

/** Graceful monitor stop: cancel everything not yet due, then let a due send finish. */
export async function cancelPendingAlerts(reason) {
  const entries = [...pending.values()].map(p => { clearTimeout(p.timer); return p.entry; });
  pending.clear();
  rmSync(PENDING_ALERTS_FILE, { force: true });
  await logCancelled(entries, reason);
  await sending;
  return entries.length;
}

/** Alerts a killed or crashed monitor left behind. Only call when that process is gone. */
export async function cancelOrphanedAlerts(reason) {
  let entries;
  try { entries = JSON.parse(readFileSync(PENDING_ALERTS_FILE, 'utf8')); }
  catch { return 0; }
  rmSync(PENDING_ALERTS_FILE, { force: true });
  if (!Array.isArray(entries)) return 0;
  await logCancelled(entries, reason);
  return entries.length;
}
