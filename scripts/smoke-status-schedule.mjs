// Scheduled Teams status changes: entries, what is applied when, and the request Teams gets.
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { addStatusEntry, applyDueStatus, deleteStatusEntry, readStatusSchedule, statusScheduleView } from '../src/status-schedule.mjs';
import { createTeamsApi } from '../src/teams-api.mjs';

const MIN = 60_000, now = Date.parse('2026-12-08T09:00:00Z');
const iso = ms => new Date(ms).toISOString();

// ---- entries ---------------------------------------------------------------------------
assert.throws(() => addStatusEntry({ at: iso(now + MIN), status: 'sleeping' }, now), /status must be/);
assert.throws(() => addStatusEntry({ at: iso(now - 5 * MIN), status: 'busy' }, now), /passed/);
assert.throws(() => addStatusEntry({ at: 'soon', status: 'busy' }, now), /Choose when/);
assert.throws(() => addStatusEntry({ at: iso(now + MIN), status: 'busy', until: iso(now) }, now), /after the start/);
assert.throws(() => addStatusEntry({ at: iso(now + MIN), status: 'reset', until: iso(now + 9 * MIN) }, now), /no end time/);
assert.throws(() => addStatusEntry({ at: iso(now + 400 * 24 * 60 * MIN), status: 'busy' }, now), /next year/);

const busy = addStatusEntry({ at: iso(now + 10 * MIN), status: 'busy', until: iso(now + 70 * MIN) }, now);
const away = addStatusEntry({ at: iso(now + 20 * MIN), status: 'away' }, now);
const reset = addStatusEntry({ at: iso(now + 30 * MIN), status: 'reset' }, now);
assert.deepEqual(statusScheduleView(now).map(e => e.status), ['busy', 'away', 'reset'], 'by time');
assert.equal(busy.until, iso(now + 70 * MIN));

// ---- applying ----------------------------------------------------------------------------
const calls = [], logs = [];
let fail = null;
const setStatus = async (availability, until) => {
  calls.push([availability, until]);
  if (fail) throw new Error(fail);
  return { availability, until: until || iso(now + 7 * 24 * 60 * MIN) };
};
const apply = at => applyDueStatus({ setStatus, log: e => logs.push(e), now: at, retryAt });
const retryAt = new Map();
const byId = id => readStatusSchedule().find(e => e.id === id);

assert.equal(await apply(now + 5 * MIN), null, 'nothing due yet');
assert.equal(calls.length, 0);

// Due: set as Teams' availability, with its end time; Teams' answer is kept.
await apply(now + 10 * MIN);
assert.deepEqual(calls, [['Busy', busy.until]]);
assert.equal(byId(busy.id).state, 'done');
assert.deepEqual(byId(busy.id).shown, { availability: 'Busy', until: busy.until });
assert.deepEqual(logs.at(-1), { kind: 'status_set', status: 'busy', until: busy.until, late: false });
await apply(now + 11 * MIN);
assert.equal(calls.length, 1, 'applied once');

// A failure is kept on the entry, logged once, and retried a minute later.
fail = 'Teams refused the request (HTTP 503)';
await apply(now + 20 * MIN);
await apply(now + 20 * MIN + 30_000);
assert.equal(calls.length, 2, 'not retried within the minute');
assert.equal(byId(away.id).state, 'pending');
assert.equal(byId(away.id).error, fail);
assert.equal(logs.filter(e => e.kind === 'error').length, 1);
await apply(now + 21 * MIN + 1000);
assert.equal(calls.length, 3);
assert.equal(logs.filter(e => e.kind === 'error').length, 1, 'the same error is logged once');

// When a later entry is due too (the monitor was stopped, or kept failing), only the latest applies.
fail = null;
await apply(now + 35 * MIN);
assert.deepEqual(calls.at(-1), [null, null], 'reset: back to automatic');
assert.equal(byId(away.id).state, 'skipped');
assert.match(byId(away.id).detail, /later entry/);
assert.equal(byId(reset.id).state, 'done');
assert.equal(logs.at(-1).late, true, 'five minutes late');

// An entry whose end time passed before it could be set is skipped, not set.
const meeting = addStatusEntry({ at: iso(now + 40 * MIN), status: 'dnd', until: iso(now + 50 * MIN) }, now);
await apply(now + 55 * MIN);
assert.equal(byId(meeting.id).state, 'skipped');
assert.equal(calls.length, 4);
assert.equal(logs.at(-1).kind, 'status_skipped');

// Deleting cancels; finished entries leave the dashboard after a week and are dropped as new ones come in.
const later = addStatusEntry({ at: iso(now + 90 * MIN), status: 'brb' }, now);
assert.equal(deleteStatusEntry(later.id), true);
assert.equal(deleteStatusEntry(later.id), false);
assert.equal(statusScheduleView(now + 8 * 24 * 60 * MIN).length, 0);
addStatusEntry({ at: iso(now + 9 * 24 * 60 * MIN), status: 'offline' }, now + 8 * 24 * 60 * MIN);
assert.deepEqual(readStatusSchedule().map(e => e.status), ['offline']);

// ---- the request Teams gets ----------------------------------------------------------------
{
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, method: init.method, body: init.body, headers: init.headers });
    return new Response(url.endsWith('getpresence/') ? JSON.stringify([{ mri: '8:orgid:me', presence: { availability: 'Busy', forcedAvailability: { availability: 'Busy', expiry: '2026-12-08T10:10:00Z' } } }]) : '', { status: 200 });
  };
  try {
    const auth = { get: () => ({ token: 'mt-token', base: 'https://teams.cloud.microsoft/api/mt/amer', headers: { 'x-ms-client-version': '1' } }) };
    const api = createTeamsApi({ auth });
    await api.setPresence('Busy', '2026-12-08T10:10:00Z');
    await api.setPresence('Offline');
    await api.setPresence(null);
    const shown = await api.presence('8:orgid:me');
    assert.deepEqual(sent.map(r => [r.method, r.url]), [
      ['PUT', 'https://presence.teams.microsoft.com/v1/me/forceavailability/'],
      ['PUT', 'https://presence.teams.microsoft.com/v1/me/forceavailability/'],
      ['PUT', 'https://presence.teams.microsoft.com/v1/me/forceavailability/'],
      ['POST', 'https://presence.teams.microsoft.com/v1/presence/getpresence/']]);
    assert.deepEqual(JSON.parse(sent[0].body), { availability: 'Busy', desiredExpirationTime: '2026-12-08T10:10:00.000Z' });
    assert.deepEqual(JSON.parse(sent[1].body), { availability: 'Offline', activity: 'OffWork' }, 'appear offline, as Teams sends it');
    assert.equal(sent[2].body, undefined, 'a reset has no body');
    assert.equal(sent[0].headers.authorization, 'Bearer mt-token');
    assert.equal(sent[0].headers['x-ms-client-user-agent'], 'Teams-V2-Web');
    assert.deepEqual(JSON.parse(sent[3].body), [{ mri: '8:orgid:me' }]);
    assert.equal(shown.forcedAvailability.availability, 'Busy');
  } finally { globalThis.fetch = realFetch; }
}
console.log('Status schedule: entries checked, applied when due with the end time, retried a minute after a failure, only the latest of several due, skipped past its end time, and Teams\' presence requests passed.');
