// The agent's timers (round 2): schedule(at | in, note, chat?, onFailure?).
//
// data/agent/timers.json is the authority: the monitor checks it every loop and fires
// what is due, so a crash or automatic restart keeps timers (those due while it was
// down fire on start, marked late). A deliberate stop cancels them all, logged as
// timer_cancelled, and lists them in data/agent/handover.json as the agent's
// unfinished to-dos the user has taken over. The dashboard cancels a timer through a
// request file while the monitor runs (only one process writes timers.json).

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AGENT_DIR, HANDOVER_FILE, TIMER_CANCELS_DIR, TIMERS_FILE } from './paths.mjs';

const MAX_AHEAD_MS = 30 * 86_400_000, MAX_TIMERS = 200;
const ALERTS = ['alarm', 'notify', 'none'];

function writeJson(path, value) {
  mkdirSync(AGENT_DIR, { recursive: true });
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, path);
}
const readList = path => { try { const value = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(value) ? value : []; } catch { return []; } };

export const readTimers = () => readList(TIMERS_FILE);
export const readHandover = () => readList(HANDOVER_FILE);
export const dismissHandover = () => rmSync(HANDOVER_FILE, { force: true });

/** "90s", "10m", "1h 30m", "2d" or a number of minutes, in milliseconds. */
export function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value * 60_000);
  const text = String(value ?? '').trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 60_000);
  const units = { s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
    h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000 };
  let total = 0, rest = text;
  const part = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*,?/;
  for (let match; rest && (match = part.exec(rest));) {
    if (!units[match[2]]) return null;
    total += Number(match[1]) * units[match[2]];
    rest = rest.slice(match[0].length);
  }
  return rest.trim() || !total ? null : Math.round(total);
}

/** A clock time "14:30" (the next one), a date-time (local unless it names a zone), or ISO 8601. */
export function parseAt(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(text);
  if (clock) {
    let hours = Number(clock[1]);
    const ampm = clock[4]?.toLowerCase();
    if (ampm === 'pm' && hours < 12) hours += 12;
    if (ampm === 'am' && hours === 12) hours = 0;
    if (hours > 23 || Number(clock[2]) > 59) return null;
    const date = new Date(now);
    date.setHours(hours, Number(clock[2]), Number(clock[3] || 0), 0);
    if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    return date.getTime();
  }
  // "2026-12-07 09:00" and "2026-12-07T09:00" without a zone are local time, as JavaScript reads the T form.
  const parsed = Date.parse(/^\d{4}-\d\d-\d\d \d/.test(text) ? text.replace(' ', 'T') : text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Validate and normalize a timer request into a stored timer (throws a message the agent can act on). */
export function makeTimer({ at, in: delay, note, chat = null, chatName = null, onFailure, sessionId = null }, now = Date.now()) {
  if ((at === undefined || at === null || at === '') === (delay === undefined || delay === null || delay === '')) throw new Error('Give either at (a clock time or date-time) or in (a duration such as "10m"), not both.');
  let due;
  if (at !== undefined && at !== null && at !== '') {
    due = parseAt(at, now);
    if (due === null) throw new Error(`Could not read the time "${at}". Use a clock time such as "14:30" or a date-time such as "2026-12-07T09:00".`);
    if (due <= now) throw new Error(`${new Date(due).toLocaleString()} has already passed.`);
  } else {
    const ms = parseDuration(delay);
    if (!ms) throw new Error(`Could not read the duration "${delay}". Use e.g. "90s", "10m", "1h 30m" or "2d".`);
    due = now + ms;
  }
  if (due - now > MAX_AHEAD_MS) throw new Error('Timers can be set at most 30 days ahead.');
  const text = String(note ?? '').trim();
  if (!text) throw new Error('A timer needs a note: what to check or do when it fires.');
  const failure = onFailure ?? {};
  const alert = failure.alert ?? 'notify';
  if (!ALERTS.includes(alert)) throw new Error('onFailure.alert must be alarm, notify or none.');
  const policies = Array.isArray(failure.policies) ? failure.policies.map(String).slice(0, 50) : [];
  return { id: randomUUID().slice(0, 8), dueAt: new Date(due).toISOString(), note: text.slice(0, 2000), chat: chat || null, chatName: chatName || null,
    onFailure: { alert, policies }, createdAt: new Date(now).toISOString(), sessionId };
}

/**
 * The monitor's timer book. fire(timer, { late }) is called for each due timer, after
 * it has been removed from the file. log(event) records schedule/cancel/fire.
 */
export function createTimers({ fire, log = () => {}, now = () => Date.now() }) {
  let startedAt = now();
  return {
    list: () => readTimers().sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)),
    schedule(request) {
      const timers = readTimers();
      if (timers.length >= MAX_TIMERS) throw new Error(`There are already ${MAX_TIMERS} open timers; cancel some first.`);
      const timer = makeTimer(request, now());
      writeJson(TIMERS_FILE, [...timers, timer]);
      log({ kind: 'timer_scheduled', timerId: timer.id, dueAt: timer.dueAt, note: timer.note, chat: timer.chatName || timer.chat, onFailure: timer.onFailure });
      return timer;
    },
    cancel(id, by = 'agent') {
      const timers = readTimers();
      const timer = timers.find(t => t.id === id);
      if (!timer) return null;
      writeJson(TIMERS_FILE, timers.filter(t => t.id !== id));
      log({ kind: 'timer_cancelled', timerId: id, dueAt: timer.dueAt, note: timer.note, chat: timer.chatName || timer.chat, reason: by === 'user' ? 'Cancelled on the dashboard' : 'Cancelled by the agent' });
      return timer;
    },
    /** Each monitor loop: apply the dashboard's cancellations, then fire what is due. */
    async tick() {
      let requests = [];
      try { requests = readdirSync(TIMER_CANCELS_DIR); } catch {}
      for (const id of requests) {
        rmSync(join(TIMER_CANCELS_DIR, id), { force: true });
        this.cancel(id, 'user');
      }
      const due = readTimers().filter(t => Date.parse(t.dueAt) <= now());
      if (!due.length) return 0;
      const ids = new Set(due.map(t => t.id));
      writeJson(TIMERS_FILE, readTimers().filter(t => !ids.has(t.id)));
      for (const timer of due) {
        // Due before this run started: it fell due while the monitor was down.
        const late = Date.parse(timer.dueAt) < startedAt - 1000;
        log({ kind: 'timer_fired', timerId: timer.id, dueAt: timer.dueAt, note: timer.note, chat: timer.chatName || timer.chat, late });
        try { await fire(timer, { late }); } catch (error) { log({ kind: 'error', error: `Timer ${timer.id} could not start the agent: ${error.message}` }); }
      }
      return due.length;
    },
    restartClock() { startedAt = now(); },
  };
}

/** A deliberate stop: cancel every timer and hand them over to the user. Either process may call it. */
export function cancelAllTimers(reason, log = () => {}) {
  const timers = readTimers();
  rmSync(TIMERS_FILE, { force: true });
  try { for (const name of readdirSync(TIMER_CANCELS_DIR)) rmSync(join(TIMER_CANCELS_DIR, name), { force: true }); } catch {}
  if (!timers.length) return 0;
  const at = new Date().toISOString();
  writeJson(HANDOVER_FILE, timers.map(timer => ({ ...timer, cancelledAt: at })));
  for (const timer of timers) log({ kind: 'timer_cancelled', timerId: timer.id, dueAt: timer.dueAt, note: timer.note, chat: timer.chatName || timer.chat, reason });
  return timers.length;
}

/** The dashboard's Cancel: through the monitor while it runs, directly when it doesn't. */
export function requestTimerCancel(id, { monitorRunning, log = () => {} }) {
  if (!/^[\w-]{1,64}$/.test(id || '')) throw new Error('invalid timer id');
  if (!readTimers().some(t => t.id === id)) throw new Error('No such timer (it may have fired or been cancelled).');
  if (monitorRunning) {
    mkdirSync(TIMER_CANCELS_DIR, { recursive: true });
    writeFileSync(join(TIMER_CANCELS_DIR, id), new Date().toISOString());
    return { requested: true };
  }
  const timers = readTimers(), timer = timers.find(t => t.id === id);
  writeJson(TIMERS_FILE, timers.filter(t => t.id !== id));
  log({ kind: 'timer_cancelled', timerId: id, dueAt: timer.dueAt, note: timer.note, chat: timer.chatName || timer.chat, reason: 'Cancelled on the dashboard' });
  return { cancelled: true };
}
