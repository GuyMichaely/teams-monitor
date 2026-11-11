import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../src/local-paths.mjs';
import { pollOnce, run } from '../src/orchestrator.mjs';
import { loadState, readEvents } from '../src/state.mjs';
import { createPoll, readPoll } from '../src/poll-status.mjs';

const config = { pollIntervalMs: 1000, alerts: { transport: 'fcm', mentionNames: ['Guy Michaely', 'Guy'] } };
const startedAt = new Date(Date.now() - 60_000).toISOString();
const at = offsetMs => new Date(Date.now() + offsetMs).toISOString();
const DM = '19:a_b@unq.gbl.spaces', GROUP = '19:x@thread.v2';

function fakeTeams(chats) {
  const marked = [];
  return { marked, io: {
    unread: async () => Object.entries(chats).map(([name, chat]) => ({ name, threadId: chat.threadId })),
    read: async name => { if (chats[name].fail) throw Error('CDP closed'); return { chat: name, messages: chats[name].messages }; },
    markRead: async (name, messages) => { marked.push([name, messages.length]); return { verified: true, state: 'read' }; },
  } };
}
const delivered = [];
const deliver = async (alert) => { delivered.push(alert); return alert.text.includes('fail') ?
  { alertId: 'x', delivered: null, attempts: [{ transport: 'fcm', ok: false, error: 'boom' }, { transport: 'websocket', ok: false, error: 'no phone' }] } :
  { alertId: 'x', delivered: 'fcm', attempts: [{ transport: 'fcm', ok: true }] }; };

const chats = {
  'Alex Smith': { threadId: DM, messages: [
    { id: 'old', author: 'Alex Smith', time: at(-120_000), text: 'from before startup' },
    { id: 'a1', author: 'Alex Smith', time: at(-1000), text: 'quick question' },
    { id: 'a2', author: 'Guy Michaely', time: at(-500), text: 'my own reply' },
  ] },
  'Project X': { threadId: GROUP, messages: [
    { id: 'p1', author: 'Dana', time: at(-900), text: 'standup moved' },
    { id: 'p2', author: 'Dana', time: at(-800), text: '@Guy Michaely please fail review', mentions: ['Guy Michaely'] },
  ] },
  Broken: { threadId: GROUP, fail: true },
};
const { io, marked } = fakeTeams(chats);
const state = await loadState();
const poll = createPoll(1000);
await pollOnce({ config, state, startedAt, io, deliver, poll });

assert.deepEqual(delivered.map(a => a.text), ['quick question', '@Guy Michaely please fail review']);
assert.equal(poll.state.handled, 4, 'four post-startup messages examined');
assert.equal(poll.state.errors, 2, 'failed delivery and unreadable chat both count');
assert.deepEqual(marked, [['Alex Smith', 3], ['Project X', 2]], 'read chats are acknowledged; unreadable ones are not');

const events = readEvents();
const messages = events.filter(e => e.kind === 'message');
assert.equal(messages.length, 4);
const byText = Object.fromEntries(messages.map(e => [e.text, e]));
assert.deepEqual(byText['quick question'].reasons, ['dm']);
assert.equal(byText['quick question'].alert.delivered, 'fcm');
assert.deepEqual(byText['my own reply'].reasons, []);
assert.equal(byText['my own reply'].alert, undefined);
assert.deepEqual(byText['standup moved'].reasons, []);
assert.equal(byText['@Guy Michaely please fail review'].alert.delivered, null);
assert(events.some(e => e.kind === 'error' && e.chat === 'Broken' && /CDP closed/.test(e.error)));
assert(!messages.some(e => e.text === 'from before startup'), 'backlog from before startup is not replayed');

// A second pass over the same tail does nothing new; state survives reloads.
delivered.length = 0;
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.equal(delivered.length, 0);
assert.equal(readEvents().filter(e => e.kind === 'message').length, 4);
chats['Project X'].messages.push({ id: 'p3', author: 'Dana', time: at(0), text: 'guy?' });
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(delivered.map(a => a.text), ['guy?']);

// Mark-read failure is logged, not fatal.
const flaky = { ...io, markRead: async () => ({ verified: false, state: 'unread', reason: 'read-not-confirmed' }) };
chats['Alex Smith'].messages.push({ id: 'a3', author: 'Alex Smith', time: at(0), text: 'again' });
const flakyPoll = createPoll(1000);
await pollOnce({ config, state: await loadState(), startedAt, io: flaky, deliver, poll: flakyPoll });
assert(readEvents().some(e => e.kind === 'error' && /read-not-confirmed/.test(e.error)));

// The run loop: heartbeat, repeated Teams outage logged once, recovery, STOP file.
let calls = 0;
const outage = { ...io, unread: async () => { calls++; if (calls <= 3) throw Error('Teams is not running'); return []; } };
const stopAfter = setInterval(() => { if (calls >= 5) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: outage, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopAfter));
const loopEvents = readEvents();
assert.equal(loopEvents.filter(e => e.kind === 'error' && /Teams is not running/.test(e.error)).length, 1, 'same outage logged once');
assert(loopEvents.some(e => e.kind === 'recovered'));
assert.equal(loopEvents[0].kind, 'stopped');
assert(!existsSync(join(DATA_DIR, 'heartbeat.json')), 'own heartbeat removed on exit');
assert.equal((await readPoll()).status, 'completed');

console.log('Poll loop: DM/mention alerts, self/backlog skipping, dedupe across reloads, error logging, mark-read, outage dedupe and stop passed.');
