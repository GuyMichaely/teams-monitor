import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../src/local-paths.mjs';
import { pollOnce, run } from '../src/orchestrator.mjs';
import { loadState, readEvents } from '../src/state.mjs';
import { createPoll, readPoll } from '../src/poll-status.mjs';
import { cancelOrphanedAlerts, cancelPendingAlerts, PENDING_ALERTS_FILE } from '../src/delayed-alerts.mjs';
import { readChatList } from '../src/chat-list.mjs';
import { addStatusEntry, readStatusSchedule } from '../src/status-schedule.mjs';

const config = { pollIntervalMs: 1000, alerts: { transport: 'fcm', mentionNames: ['Guy Michaely', 'Guy'] } };
const startMs = Date.now() - 60_000, startedAt = new Date(startMs).toISOString();
// Message IDs are arrival times in ms, as in Teams; each new message is a little later.
let clock = startMs + 1000;
const msg = (author, text, extra = {}) => { const t = clock += 1000; return { id: String(t), author, time: new Date(t).toISOString(), text, ...extra }; };
const at = offsetMs => new Date(Date.now() + offsetMs).toISOString();
const DM = '19:a_b@unq.gbl.spaces', GROUP = '19:x@thread.v2', ME = '8:orgid:me';

// Teams' chat service, faked: a chat is unread while its newest message is past readUpTo.
function fakeTeams(chats) {
  const reads = [], since = [];
  return { reads, since, io: {
    me: () => null,
    changed: async from => {
      since.push(from);
      return Object.entries(chats).filter(([, chat]) => chat.messages.length)
        .map(([name, chat]) => ({ name, threadId: chat.threadId, latestId: Math.max(...chat.messages.map(m => Number(m.id))), readUpTo: chat.readUpTo || 0 }))
        .filter(chat => chat.latestId >= from).map(chat => ({ ...chat, unread: chat.latestId > chat.readUpTo }));
    },
    read: async (chat, after) => {
      reads.push([chat.name, after]);
      if (chats[chat.name].fail) throw Error(chats[chat.name].fail);
      return chats[chat.name].messages.filter(m => Number(m.id) > after);
    },
  } };
}
const delivered = [];
const deliver = async (alert) => { delivered.push(alert); return alert.text.includes('fail') ?
  { alertId: 'x', delivered: null, attempts: [{ transport: 'fcm', ok: false, error: 'boom' }, { transport: 'websocket', ok: false, error: 'no phone' }] } :
  { alertId: 'x', delivered: 'fcm', attempts: [{ transport: 'fcm', ok: true }] }; };

const chats = {
  'Alex Smith': { threadId: DM, messages: [
    { id: String(startMs - 120_000), author: 'Alex Smith', time: new Date(startMs - 120_000).toISOString(), text: 'from before startup' },
    msg('Alex Smith', 'quick question'),
    msg('Guy Michaely', 'my own reply'),
  ] },
  'Project X': { threadId: GROUP, messages: [
    msg('Dana', 'standup moved'),
    // Before the chat list (and so my user ID) is known, my mention names match by exact label.
    msg('Dana', '@Guy Michaely please fail review', { mentions: [{ id: ME, name: 'Guy Michaely' }] }),
  ] },
  Broken: { threadId: '19:broken@thread.v2', fail: 'HTTP 403: not a member', messages: [msg('Sam', 'cannot read me')] },
};
const { io, reads, since } = fakeTeams(chats);
const poll = createPoll(1000);
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll });

assert.deepEqual(delivered.map(a => a.text), ['quick question', '@Guy Michaely please fail review']);
assert.equal(poll.state.handled, 4, 'four post-startup messages examined');
assert.equal(poll.state.errors, 2, 'failed delivery and unreadable chat both count');
assert.equal(since[0], startMs - 60_000, 'the first poll asks for chats updated since startup (with a minute of overlap)');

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
assert(events.some(e => e.kind === 'error' && e.chat === 'Broken' && /not a member/.test(e.error)));
assert(!messages.some(e => e.text === 'from before startup'), 'backlog from before startup is not replayed');

// A second pass: the chats are still unread (nothing is marked read), but nothing new is
// read again. The failing chat is retried; its error is logged once, not every poll.
delivered.length = 0; reads.length = 0;
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.equal(delivered.length, 0);
assert.deepEqual(reads, [['Broken', startMs - 1]], 'only the failing chat is read again, and a chat never read only from startup on');
assert.equal(readEvents().filter(e => e.kind === 'message').length, 4);
assert.equal(readEvents().filter(e => e.kind === 'error' && e.chat === 'Broken').length, 1, 'a repeating read error is logged once');
// The poll window reaches back to the failing chat's message, so it stays listed.
assert.equal(since[1], Number(chats.Broken.messages[0].id) - 60_000);
chats['Project X'].messages.push(msg('Dana', 'guy?'));
reads.length = 0;
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(delivered.map(a => a.text), ['guy?']);
assert.deepEqual(reads.find(read => read[0] === 'Project X'), ['Project X', Number(chats['Project X'].messages.at(-2).id)], 'only messages after the last handled one are read');

// Read before the poll: a message I already read in Teams is left alone; a newer one isn't.
delivered.length = 0;
chats['Alex Smith'].messages.push(msg('Alex Smith', 'read it already'));
chats['Alex Smith'].readUpTo = Number(chats['Alex Smith'].messages.at(-1).id);
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.equal(delivered.length, 0, 'read in Teams before the poll: no alert');
chats['Alex Smith'].messages.push(msg('Alex Smith', 'one more'), msg('Alex Smith', 'and another'));
chats['Alex Smith'].readUpTo = Number(chats['Alex Smith'].messages.at(-2).id); // read the first of the two
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(delivered.map(a => a.text), ['and another']);
assert(!readEvents().some(e => e.kind === 'message' && e.text === 'read it already'));

// A chat that keeps failing is given up after 40 attempts in all: logged, and its messages skipped.
while ((await loadState()).readRetries['19:broken@thread.v2'].attempts < 39) await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.ok((await loadState()).readRetries['19:broken@thread.v2'], 'still retrying after 39 attempts');
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.ok(readEvents()[0].kind === 'error' && /gave up after 40 attempts/.test(readEvents()[0].error), JSON.stringify(readEvents()[0]));
reads.length = 0;
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(reads, [], 'given up: not read again until something new arrives');
chats.Broken.fail = null;
chats.Broken.messages.push(msg('Sam', 'readable again'));
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(reads, [['Broken', Number(chats.Broken.messages[0].id)]]);
assert.ok(readEvents().some(e => e.kind === 'message' && e.text === 'readable again'));

// A chat that failed and was then read in Teams is dropped from the retries, so the poll
// window goes back to the last poll instead of the failure.
chats.Gone = { threadId: '19:gone@thread.v2', fail: 'HTTP 500', messages: [msg('Sam', 'cannot read me yet')] };
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.ok((await loadState()).readRetries['19:gone@thread.v2']);
chats.Gone.readUpTo = Number(chats.Gone.messages[0].id);
since.length = 0;
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual((await loadState()).readRetries, {}, 'read in Teams: no retry left');
const afterDrop = await loadState(), lastPoll = afterDrop.lastPollAt;
await pollOnce({ config, state: afterDrop, startedAt, io, deliver, poll: createPoll(1000) });
assert.equal(since[1], lastPoll - 60_000, 'the window is back to the last poll');
delete chats.Gone;

// The run loop: heartbeat, repeated Teams outage logged once, recovery, STOP file.
let calls = 0;
const outage = { ...io, changed: async () => { calls++; if (calls <= 3) throw Error('Teams is not running'); return []; } };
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
let cacheReads = 0;
const blip = { ...io, teamsCache: async () => (cacheReads++, { me: ME, chats: [{ name: 'Zoe Group', threadId: ZOE }, { name: 'Old standup', threadId: '19:meeting_a@thread.v2' },
    { name: 'Alex Smith', threadId: DM }, { name: 'Guy Michaely (You)', threadId: '48:notes' }], people: [{ id: '8:orgid:dana', name: 'Dana Levi' }, { id: ME, name: 'Guy Michaely' }] }),
  changed: async () => { blipCalls++; if (blipCalls === 1) throw Error('Teams blinked'); return []; } };
const stopBlip = setInterval(() => { if (blipCalls >= 3) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: blip, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopBlip));
const blipStart = readEvents().findIndex(e => e.kind === 'started');
const blipEvents = readEvents().slice(0, blipStart);
assert.equal(blipEvents.filter(e => e.kind === 'error' && /Teams blinked/.test(e.error)).length, 1, JSON.stringify(blipEvents));
assert.equal(blipEvents.filter(e => e.kind === 'recovered').length, 1, JSON.stringify(blipEvents));

// The run loads the chat list from Teams' cache when it starts (once in a three-poll run: the next load is minutes away),
// in Teams' order; meeting chats go with the other chats, and the self-chat is left out.
assert.equal(cacheReads, 1);
assert.deepEqual(readChatList().chats.map(c => [c.name, c.kind]), [['Zoe Group', 'group'], ['Alex Smith', 'dm']]);
assert(blipEvents.some(e => e.kind === 'chats_loaded' && e.count === 2 && e.otherChats === 1 && e.people === 1));
// People with user IDs (never me), and my ID.
assert.deepEqual(readChatList().otherChats.map(c => c.name), ['Old standup']);
assert.deepEqual(readChatList().people, [{ id: '8:orgid:dana', name: 'Dana Levi' }]);
assert.equal(readChatList().me, ME);
// Chats with new messages move to the top (new ones are added), as in Teams. The poll
// window goes back to the start here, so it holds every test message however long the steps above took.
const fromStart = await loadState();
fromStart.lastPollAt = startMs;
await pollOnce({ config, state: fromStart, startedAt, io, deliver, poll: createPoll(1000) });
assert.deepEqual(readChatList().chats.map(c => c.name), ['Alex Smith', 'Project X', 'Broken', 'Zoe Group']);
// Every chat a poll sees changed keeps the list in step, unread or not: a chat I just
// started (my own message, so not unread) is added at the top, a renamed one keeps its
// place with its new name, and a chat Teams can't name yet waits for the next reload.
{
  const old = Date.now() - 3_600_000;
  const seen = [
    { name: 'Dana Levi', known: true, threadId: '19:new_dm@unq.gbl.spaces', latestId: Date.now(), readUpTo: Date.now(), unread: false },
    { name: "Zoe's Group", known: true, threadId: ZOE, latestId: old, readUpTo: old, unread: false },
    { name: 'Guy Michaely', known: false, threadId: '19:unnamed@thread.v2', latestId: Date.now(), readUpTo: 0, unread: false },
  ];
  await pollOnce({ config, state: await loadState(), startedAt, io: { ...io, changed: async () => seen }, deliver, poll: createPoll(1000) });
  assert.deepEqual(readChatList().chats.map(c => c.name), ['Dana Levi', 'Alex Smith', 'Project X', 'Broken', "Zoe's Group"]);
}

// With my user ID known, mentions(me) goes by ID: a shortened label is still me, another Guy is not.
delivered.length = 0;
chats['Project X'].messages.push(msg('Dana', '@GM look', { mentions: [{ id: ME, name: 'GM' }] }),
  msg('Dana', '@Guy (the other one) look', { mentions: [{ id: '8:orgid:other', name: 'Guy' }] }));
await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000) });
const byId = Object.fromEntries(readEvents().filter(e => e.kind === 'message').map(e => [e.text, e.policies]));
assert.deepEqual(byId['@GM look'], ['Mentions of me']);
assert.deepEqual(byId['@Guy (the other one) look'], ['My name']);
assert.deepEqual(delivered.map(a => a.text), ['@GM look', '@Guy (the other one) look']);

// chatListReloadMinutes (config) sets how often it is reloaded: here every poll. Only the run's first load is logged.
cacheReads = 0;
let quickPolls = 0;
const quick = { ...blip, changed: async () => (quickPolls++, []) };
const stopQuick = setInterval(() => { if (quickPolls >= 3) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: quick, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000, chatListReloadMinutes: 0.001 }) }).finally(() => clearInterval(stopQuick));
assert.equal(cacheReads, 3, 'reloaded before each of the three polls');
const quickStart = readEvents().findIndex(e => e.kind === 'started');
assert.equal(readEvents().slice(0, quickStart).filter(e => e.kind === 'chats_loaded').length, 1);

// A chat list that can't be loaded is logged once; polling goes on and the old list is kept.
const listBefore = JSON.stringify(readChatList());
let failingPolls = 0;
const failing = { ...io, changed: async () => (failingPolls++, []), teamsCache: async () => { throw Error('Teams cache not found'); } };
const stopFailing = setInterval(() => { if (failingPolls >= 2) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
await run({ io: failing, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopFailing));
const failStart = readEvents().findIndex(e => e.kind === 'started');
assert.equal(readEvents().slice(0, failStart).filter(e => e.kind === 'error' && /Could not load the Teams chat list: Teams cache not found/.test(e.error)).length, 1);
assert.equal(JSON.stringify(readChatList()), listBefore, 'old list kept');

// A scheduled status change that is due is made between polls (status-schedule.mjs).
{
  const entry = addStatusEntry({ at: new Date(Date.now() + 1500).toISOString(), status: 'dnd' });
  const set = [];
  const scheduling = { ...failing, teamsCache: io.teamsCache, setStatus: async (availability, until) => (set.push([availability, until]), { availability, until: null }) };
  const stopScheduling = setInterval(() => { if (set.length) writeFileSync(join(DATA_DIR, 'STOP'), 'stop'); }, 20);
  await run({ io: scheduling, deliver, configLoader: async () => ({ ...config, pollIntervalMs: 1000 }) }).finally(() => clearInterval(stopScheduling));
  assert.deepEqual(set, [['DoNotDisturb', null]]);
  assert.equal(readStatusSchedule().find(e => e.id === entry.id).state, 'done');
  assert.equal(readEvents()[0].kind === 'stopped' && readEvents().some(e => e.kind === 'status_set' && e.status === 'dnd'), true);
}

// Delayed alerts: the message is logged as waiting, then the alert is sent when due.
const delayed = { ...config, alerts: { ...config.alerts, policies: [
  { id: 'soon', name: 'Project X later', delaySeconds: 1, when: 'chat("Project X")', chats: { 'Project X': GROUP } },
  { id: 'much-later', name: 'Everything much later', delaySeconds: 600, when: 'true' },
] } };
delivered.length = 0;
chats['Project X'].messages.push(msg('Dana', 'release notes are up'));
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
chats['Alex Smith'].messages.push(msg('Alex Smith', 'whenever you get a chance'));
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

console.log('Poll loop: DM/mention alerts, self/backlog skipping, per-chat cursors across reloads, read-before-poll, read errors logged once, retries, giving up and dropping them once read, the poll window, outage dedupe, single-poll failure logging, chat list loading from the Teams cache on start, its reload interval and its failure, mentions(me) by user ID, delayed and cancelled alerts, a scheduled status change and stop passed.');
