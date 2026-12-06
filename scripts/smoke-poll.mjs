import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../src/local-paths.mjs';
import { pollOnce, run } from '../src/orchestrator.mjs';
import { loadState, readEvents, saveState } from '../src/state.mjs';
import { createPoll, readPoll } from '../src/poll-status.mjs';
import { cancelOrphanedAlerts, cancelPendingAlerts, PENDING_ALERTS_FILE } from '../src/delayed-alerts.mjs';
import { chatListRequested, clearChatListRequest, readChatList, requestChatList } from '../src/chat-list.mjs';

const config = { pollIntervalMs: 1000, alerts: { transport: 'fcm', mentionNames: ['Guy Michaely', 'Guy'] } };
const startedAt = new Date(Date.now() - 60_000).toISOString();
const at = offsetMs => new Date(Date.now() + offsetMs).toISOString();
const DM = '19:a_b@unq.gbl.spaces', GROUP = '19:x@thread.v2', ME = '8:orgid:me';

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
    // Before the chat list (and so my user ID) is known, my mention names match by exact label.
    { id: 'p2', author: 'Dana', time: at(-800), text: '@Guy Michaely please fail review', mentions: [{ id: ME, name: 'Guy Michaely' }] },
  ] },
  Broken: { threadId: '19:broken@thread.v2', fail: true },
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
assert.deepEqual(byText['quick question'].policies, ['Direct messages']);
assert.equal(byText['quick question'].alert.delivered, 'fcm');
assert.deepEqual(byText['my own reply'].policies, []);
assert.equal(byText['my own reply'].alert, undefined);
assert.deepEqual(byText['standup moved'].policies, []);
assert.deepEqual(byText['@Guy Michaely please fail review'].policies, ['Mentions of me', 'My name']);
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

// A chat whose read failed is read again on the next poll even once it no longer shows as
// unread (opening it can mark it read), and the retry ends once it has been read.
const retryChats = { 'Sam Lee': { threadId: '19:s_t@unq.gbl.spaces', fail: true, messages: [{ id: 's1', author: 'Sam Lee', time: at(0), text: 'retry me' }] } };
let showUnread = true;
const retryIo = { ...fakeTeams(retryChats).io, unread: async () => showUnread ? [{ name: 'Sam Lee', threadId: '19:s_t@unq.gbl.spaces' }] : [] };
const retryState = { chats: {} };
await pollOnce({ config, state: retryState, startedAt, io: retryIo, deliver, poll: createPoll(1000) });
assert.equal(retryState.readRetries['19:s_t@unq.gbl.spaces'].attempts, 1);
showUnread = false;
retryChats['Sam Lee'].fail = false;
await pollOnce({ config, state: retryState, startedAt, io: retryIo, deliver, poll: createPoll(1000) });
assert.equal(delivered.at(-1).text, 'retry me');
assert.deepEqual(retryState.readRetries, {});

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

// A single failed poll (Teams stalling for a moment) is still logged, then its recovery.
let blipCalls = 0;
const ZOE = '19:zoe@thread.v2';
const blip = { ...io, chatList: async () => [{ name: 'Zoe Group', threadId: ZOE }, { name: 'Alex Smith', threadId: DM }, { name: 'Guy Michaely (You)', threadId: '48:notes' }],
  teamsCache: async () => ({ me: ME, chats: [{ name: 'Old standup', threadId: '19:meeting_a@thread.v2' }, { name: 'Zoe Group', threadId: ZOE }], people: [{ id: '8:orgid:dana', name: 'Dana Levi' }, { id: ME, name: 'Guy Michaely' }] }),
  unread: async () => { blipCalls++; if (blipCalls === 1) throw Error('Teams blinked'); return []; } };
const stopBlip = setInterval(() => { if (blipCalls >= 3) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: blip, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopBlip));
const blipStart = readEvents().findIndex(e => e.kind === 'started');
const blipEvents = readEvents().slice(0, blipStart);
assert.equal(blipEvents.filter(e => e.kind === 'error' && /Teams blinked/.test(e.error)).length, 1, JSON.stringify(blipEvents));
assert.equal(blipEvents.filter(e => e.kind === 'recovered').length, 1, JSON.stringify(blipEvents));

// With no chat list yet, the first run loads it from Teams in Teams' order; the self-chat is left out.
assert.deepEqual(readChatList().chats.map(c => [c.name, c.kind]), [['Zoe Group', 'group'], ['Alex Smith', 'dm']]);
assert(blipEvents.some(e => e.kind === 'chats_loaded' && e.count === 2 && e.otherChats === 1 && e.people === 1));
// Teams' cache adds chats outside its chat list, people with user IDs (never me), and my ID.
assert.deepEqual(readChatList().otherChats.map(c => c.name), ['Old standup']);
assert.deepEqual(readChatList().people, [{ id: '8:orgid:dana', name: 'Dana Levi' }]);
assert.equal(readChatList().me, ME);
assert(!chatListRequested(), 'the request is cleared once loaded');
// Chats seen unread while polling move to the top (new ones are added), as in Teams.
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(readChatList().chats.map(c => c.name), ['Alex Smith', 'Project X', 'Broken', 'Zoe Group']);

// With my user ID known, mentions(me) goes by ID: a shortened label is still me, another Guy is not.
delivered.length = 0;
chats['Project X'].messages.push({ id: 'p5', author: 'Dana', time: at(0), text: '@GM look', mentions: [{ id: ME, name: 'GM' }] },
  { id: 'p6', author: 'Dana', time: at(0), text: '@Guy (the other one) look', mentions: [{ id: '8:orgid:other', name: 'Guy' }] });
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
const byId = Object.fromEntries(readEvents().filter(e => e.kind === 'message').map(e => [e.text, e.policies]));
assert.deepEqual(byId['@GM look'], ['Mentions of me']);
assert.deepEqual(byId['@Guy (the other one) look'], ['My name']);
assert.deepEqual(delivered.map(a => a.text), ['@GM look', '@Guy (the other one) look']);

// Cancelling a reload (the dashboard deletes the request) stops the load and keeps the old list.
const cleared = await loadState();
delete cleared.readRetries; // "Broken" above still fails; its retries are not this test's business
await saveState(cleared);
const listBefore = JSON.stringify(readChatList());
requestChatList();
let sawCancel = false;
const cancelling = { ...io, unread: async () => [], chatList: async cancelled => {
  assert.equal(cancelled(), false);
  clearChatListRequest();
  sawCancel = cancelled();
  throw Object.assign(Error('Chat list reload cancelled'), { cancelled: true });
} };
const stopCancel = setInterval(() => { if (sawCancel) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: cancelling, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopCancel));
assert.equal(sawCancel, true);
assert.equal(readEvents()[1].kind, 'chats_cancelled', JSON.stringify(readEvents().slice(0, 3)));
assert(!readEvents().slice(0, 3).some(e => e.kind === 'error'), 'a cancel is not an error');
assert.equal(JSON.stringify(readChatList()), listBefore, 'old list kept');

// Delayed alerts: the message is logged as waiting, then the alert is sent when due.
const delayed = { ...config, alerts: { ...config.alerts, policies: [
  { id: 'soon', name: 'Project X later', delaySeconds: 1, when: 'chat("Project X")', chats: { 'Project X': GROUP } },
  { id: 'much-later', name: 'Everything much later', delaySeconds: 600, when: 'true' },
] } };
delivered.length = 0;
chats['Project X'].messages.push({ id: 'p4', author: 'Dana', time: at(0), text: 'release notes are up' });
await pollOnce({ config: delayed, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
const waiting = readEvents().find(e => e.kind === 'message' && e.text === 'release notes are up');
assert.deepEqual(waiting.policies, ['Project X later', 'Everything much later']);
assert.equal(waiting.alert.scheduled, true);
assert.equal(waiting.alert.delaySeconds, 1, 'shortest delay wins');
assert.equal(delivered.length, 0, 'not sent before it is due');
assert(existsSync(PENDING_ALERTS_FILE));
await new Promise(resolve => setTimeout(resolve, 1400));
assert.deepEqual(delivered.map(a => a.text), ['release notes are up']);
const sent = readEvents().find(e => e.kind === 'alert');
assert.equal(sent.alert.delivered, 'fcm');
assert.deepEqual(sent.policies, ['Project X later', 'Everything much later']);

// Stopping the monitor cancels alerts that aren't due yet, and logs each one.
chats['Alex Smith'].messages.push({ id: 'a4', author: 'Alex Smith', time: at(0), text: 'whenever you get a chance' });
await pollOnce({ config: delayed, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.equal(await cancelPendingAlerts('Monitor stopped before the alert was due'), 1);
const cancelled = readEvents().find(e => e.kind === 'alert_cancelled');
assert.equal(cancelled.text, 'whenever you get a chance');
assert.match(cancelled.reason, /Monitor stopped/);
assert(!existsSync(PENDING_ALERTS_FILE));
// A killed monitor leaves its pending file behind; the next start logs those as cancelled, never sends them.
writeFileSync(PENDING_ALERTS_FILE, JSON.stringify([{ id: 'k', chat: 'Alex Smith', author: 'Alex Smith', text: 'left behind', sendAt: at(60_000) }]));
assert.equal(cancelOrphanedAlerts('Monitor stopped before the alert was due'), 1);
assert.equal(readEvents().find(e => e.kind === 'alert_cancelled').text, 'left behind');
assert.equal(delivered.length, 1);

console.log('Poll loop: DM/mention alerts, self/backlog skipping, dedupe across reloads, error logging, read retries, mark-read, outage dedupe, single-poll failure logging, chat list loading in Teams order with the Teams cache and cancelling, mentions(me) by user ID, delayed and cancelled alerts and stop passed.');
