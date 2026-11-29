import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { createMonitorWatch, monitorDownMinutes } from '../src/monitor-watch.mjs';
import { sendPhoneEvent } from '../src/alerts.mjs';

// The phone is told once per outage, after the grace period, and once on recovery.
let clock = 0, status = { pid: null, running: false, stale: false };
const sent = [];
const watch = createMonitorWatch({ status: async () => status, graceMs: () => 5 * 60_000, send: async e => sent.push(e), now: () => clock });

await watch();
assert.equal(sent.length, 0, 'no heartbeat means stopped on purpose');

status = { pid: 42, running: true, stale: false };
await watch();
assert.equal(sent.length, 0, 'running');

status = { pid: 42, running: false, stale: false }; // crashed: heartbeat left behind
await watch();
clock += 4 * 60_000; await watch();
assert.equal(sent.length, 0, 'still within the grace period');
clock += 60_000; await watch();
assert.deepEqual(sent.map(e => e.event), ['monitor_down']);
assert.match(sent[0].message, /is not running \(for 5 min\)/);
clock += 10 * 60_000; await watch();
assert.equal(sent.length, 1, 'once per outage');

status = { pid: 42, running: true, stale: false };
await watch();
assert.deepEqual(sent.map(e => e.event), ['monitor_down', 'monitor_recovered']);
await watch();
assert.equal(sent.length, 2);

// A hung monitor (alive, heartbeat stale) counts too; a recovery inside the grace period sends nothing.
status = { pid: 42, running: false, stale: true };
await watch(); clock += 2 * 60_000; await watch();
status = { pid: 43, running: true, stale: false };
await watch();
assert.equal(sent.length, 2, 'short outage: nothing sent');
status = { pid: 43, running: false, stale: true };
await watch(); clock += 5 * 60_000; await watch();
assert.match(sent[2].message, /has stopped polling/);

assert.equal(monitorDownMinutes({}), 5);
assert.equal(monitorDownMinutes({ alerts: { monitorDownMinutes: 12 } }), 12);
assert.equal(monitorDownMinutes({ alerts: { monitorDownMinutes: 0 } }), 5);

// Events use the same preferred-then-other delivery as alerts, with their own kind.
const tried = [];
const result = await sendPhoneEvent({ event: 'monitor_down', message: 'down' }, { alerts: { transport: 'fcm' } }, {
  fcm: async payload => { tried.push(['fcm', payload]); throw new Error('no registration'); },
  websocket: async payload => { tried.push(['websocket', payload]); return { phones: 1 }; },
});
assert.equal(result.delivered, 'websocket');
assert.deepEqual(tried.map(([t]) => t), ['fcm', 'websocket']);
assert.equal(tried[0][1].kind, 'event');
assert.equal(tried[0][1].eventId, tried[1][1].eventId, 'same eventId on both, so the phone dedupes');
console.log('monitor watch smoke ok');
