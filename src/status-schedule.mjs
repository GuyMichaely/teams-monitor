// Scheduled Teams status changes (user request, December 7, 2026): one-time entries,
// "at <time> set my status to <value>", optionally "until <time>", added and deleted on
// the dashboard (data/status-schedule.json) and applied by the monitor while it runs.
//
//   entries  [{ id, at, status, until, createdAt, state, ranAt, shown, detail, error }]
//            state: pending, then done or skipped; shown: what Teams showed after it was
//            set ({ availability, until }); error: the last failed attempt's
//
// The monitor sets the status the way Teams' own status menu does (teams-api.mjs
// setPresence), so it shows in Teams like a status picked by hand: until the entry's
// end time if it has one, when Teams goes back to automatic; otherwise as long as Teams
// keeps a status picked by hand (7 days). "Reset" is Teams' "Reset status": back to automatic.
//
// An entry due while the monitor was stopped is applied when it starts, unless a later
// entry is due too (only the latest applies; the others are skipped) or its end time
// has passed. A failed attempt is retried every minute until one of those happens.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './local-paths.mjs';

export const STATUS_SCHEDULE_FILE = join(DATA_DIR, 'status-schedule.json');

// The dashboard's names for Teams' availabilities (Teams' own menu labels).
export const STATUSES = {
  available: { label: 'Available', availability: 'Available' },
  busy: { label: 'Busy', availability: 'Busy' },
  dnd: { label: 'Do not disturb', availability: 'DoNotDisturb' },
  brb: { label: 'Be right back', availability: 'BeRightBack' },
  away: { label: 'Appear away', availability: 'Away' },
  offline: { label: 'Appear offline', availability: 'Offline' },
  reset: { label: 'Reset status', availability: null },
};

const RETRY_MS = 60_000;
const KEEP_FINISHED_MS = 7 * 24 * 3600_000; // finished entries stay on the dashboard for a week
const MAX_AHEAD_MS = 366 * 24 * 3600_000;
const MAX_ENTRIES = 200;

const invalid = message => Object.assign(new Error(message), { httpCode: 400 });

export function readStatusSchedule() {
  try {
    const value = JSON.parse(readFileSync(STATUS_SCHEDULE_FILE, 'utf8'));
    return Array.isArray(value?.entries) ? value.entries : [];
  } catch { return []; }
}

function write(entries) {
  mkdirSync(DATA_DIR, { recursive: true });
  const temporary = STATUS_SCHEDULE_FILE + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify({ entries }, null, 2) + '\n');
  renameSync(temporary, STATUS_SCHEDULE_FILE);
}

// Read, change and write in one synchronous step: the dashboard and the monitor both write the file.
function update(change) {
  const entries = change(readStatusSchedule());
  write(entries);
  return entries;
}

const sorted = entries => [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/** Entries for the dashboard: pending ones and those finished in the last week, by time. */
export function statusScheduleView(now = Date.now()) {
  return sorted(readStatusSchedule().filter(entry => entry.state === 'pending' || now - Date.parse(entry.ranAt || entry.at) < KEEP_FINISHED_MS));
}

/** Add an entry: { at, status, until? } (times as ISO strings or ms). Returns it. */
export function addStatusEntry({ at, status, until = null }, now = Date.now()) {
  if (!Object.hasOwn(STATUSES, status)) throw invalid(`status must be one of ${Object.keys(STATUSES).join(', ')}`);
  const atMs = new Date(at).getTime(), untilMs = until === null || until === '' ? null : new Date(until).getTime();
  if (!Number.isFinite(atMs)) throw invalid('Choose when to set the status.');
  if (atMs < now - 60_000) throw invalid('That time has passed.');
  if (atMs > now + MAX_AHEAD_MS) throw invalid('Choose a time within the next year.');
  if (untilMs !== null) {
    if (!Number.isFinite(untilMs)) throw invalid('The end time is not a valid time.');
    if (status === 'reset') throw invalid('A reset has no end time.');
    if (untilMs <= atMs) throw invalid('The end time must be after the start.');
  }
  const entry = { id: randomUUID(), at: new Date(atMs).toISOString(), status, until: untilMs === null ? null : new Date(untilMs).toISOString(),
    createdAt: new Date(now).toISOString(), state: 'pending', ranAt: null, shown: null, detail: null, error: null };
  update(entries => {
    if (entries.filter(e => e.state === 'pending').length >= MAX_ENTRIES) throw invalid(`At most ${MAX_ENTRIES} pending entries.`);
    // Finished entries older than a week are dropped as new ones come in.
    return [...entries.filter(e => e.state === 'pending' || now - Date.parse(e.ranAt || e.at) < KEEP_FINISHED_MS), entry];
  });
  return entry;
}

/** Delete an entry (a pending one is cancelled). Returns whether it existed. */
export function deleteStatusEntry(id) {
  let found = false;
  update(entries => entries.filter(entry => entry.id === id ? !(found = true) : true));
  return found;
}

function finish(id, fields) {
  update(entries => entries.map(entry => entry.id === id && entry.state === 'pending' ? { ...entry, ...fields } : entry));
}

/**
 * Apply what is due (the monitor calls this between polls). setStatus(availability or
 * null to reset, until ISO or null) sets it in Teams and resolves with what Teams then
 * shows ({ availability, until }). A set Teams accepted is done even if it then shows
 * something else (say, a call's status); only a refused or failed request is retried.
 * retryAt (a Map, kept by the caller) spaces out retries.
 */
export async function applyDueStatus({ setStatus, log = () => {}, now = Date.now(), retryAt = new Map() }) {
  const due = sorted(readStatusSchedule().filter(entry => entry.state === 'pending' && Date.parse(entry.at) <= now));
  if (!due.length) return null;
  const latest = due.at(-1);
  for (const entry of due.slice(0, -1)) {
    finish(entry.id, { state: 'skipped', ranAt: new Date(now).toISOString(), detail: 'A later entry was due too' });
    retryAt.delete(entry.id);
  }
  if (latest.until && Date.parse(latest.until) <= now) {
    finish(latest.id, { state: 'skipped', ranAt: new Date(now).toISOString(), detail: 'Its end time passed before the monitor could set it' });
    log({ kind: 'status_skipped', status: latest.status, at: latest.at, until: latest.until });
    return null;
  }
  if (now < (retryAt.get(latest.id) || 0)) return null;
  try {
    const shown = await setStatus(STATUSES[latest.status].availability, latest.until);
    retryAt.delete(latest.id);
    finish(latest.id, { state: 'done', ranAt: new Date(now).toISOString(), error: null, shown: shown || null });
    log({ kind: 'status_set', status: latest.status, until: shown?.until || null, late: now - Date.parse(latest.at) > 120_000 });
    return latest;
  } catch (error) {
    retryAt.set(latest.id, now + RETRY_MS);
    const message = String(error?.message || error).slice(0, 300);
    if (latest.error !== message) {
      update(entries => entries.map(entry => entry.id === latest.id ? { ...entry, error: message } : entry));
      log({ kind: 'error', error: `Could not set your Teams status to ${STATUSES[latest.status].label} (trying again every minute): ${message}` });
    }
    return null;
  }
}
