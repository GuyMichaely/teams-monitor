// The monitor in agent mode: new messages from others go to the agent (not the
// policies), mine never do, and the mode switch starts and stops the agent.
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pollOnce, run } from '../src/orchestrator.mjs';
import { loadState, readEvents } from '../src/state.mjs';
import { createPoll } from '../src/poll-status.mjs';
import { CONFIG_FILE } from '../src/local-paths.mjs';

const startedAt = new Date(Date.now() - 60_000).toISOString();
const at = offsetMs => new Date(Date.now() + offsetMs).toISOString();
const id = offsetMs => String(Date.now() + offsetMs);
const DM = '19:a_me@unq.gbl.spaces', GROUP = '19:team@thread.v2', NOTES = '48:notes';
const config = { pollIntervalMs: 1000, alerts: { transport: 'fcm', mentionNames: ['Guy Michaely'] } };
const chats = {
  Alex: { threadId: DM, messages: [{ id: id(-1000), author: 'Alex', authorId: '8:orgid:a', time: at(-1000), text: 'quick question' }, { id: id(-500), author: 'Guy Michaely', time: at(-500), text: 'my reply' }] },
  Team: { threadId: GROUP, messages: [{ id: id(-900), author: 'Dana', time: at(-900), text: 'standup moved' }] },
  Notes: { threadId: NOTES, messages: [{ id: id(-800), author: 'Guy Michaely', time: at(-800), text: 'note to self' }] },
};
const io = {
  changed: async () => Object.entries(chats).map(([name, chat]) => ({ name, threadId: chat.threadId, latestId: Math.max(...chat.messages.map(m => Number(m.id))), readUpTo: 0, unread: true })),
  read: async (chat, after) => chats[chat.name].messages.filter(m => Number(m.id) > after),
};
const delivered = [], enqueued = [];
const deliver = async alert => { delivered.push(alert); return { alertId: 'x', delivered: 'fcm', attempts: [] }; };
const agent = { enqueue: items => enqueued.push(...items) };

await pollOnce({ config, state: await loadState(), startedAt, io, deliver, poll: createPoll(1000), agent });
assert.deepEqual(enqueued.map(item => item.message.text), ['quick question', 'standup moved'], 'only other people\'s messages, once per poll');
assert.equal(enqueued[0].chat.id, DM);
assert.equal(enqueued[0].chat.kind, 'dm');
assert.equal(enqueued[0].facts.kind, 'dm', 'facts are kept for the policy fallback');
assert.equal(delivered.length, 0, 'the policies don\'t alert in agent mode');
const messageEvents = readEvents().filter(e => e.kind === 'message');
assert.ok(messageEvents.filter(e => e.agent).length === 2 && messageEvents.find(e => e.text === 'my reply' && !e.agent), 'my own messages are logged but never given to the agent');

// ---- reactions to my messages: others' new ones go to the agent once; the policies skip them ----------------
{
  const ME_ID = '8:orgid:me', DANA = '8:orgid:dana';
  const raw = { id: id(-30_000), conversationId: GROUP, messagetype: 'RichText/Html', content: '<p>right, understood</p>', from: ME_ID, imdisplayname: 'Guy Michaely', originalarrivaltime: at(-30_000),
    properties: { emotions: [
      { key: 'like', users: [{ mri: DANA, time: id(-2000) }] },
      { key: 'heart', users: [{ mri: ME_ID, time: id(-1500) }] },                                  // mine
      { key: 'laugh', users: [{ mri: DANA, time: String(Date.parse(startedAt) - 3600_000) }] },  // before the monitor started
    ] } };
  const { reactionsOf } = await import('../src/teams-messages.mjs');
  let reads = 0, version = Date.now();
  const reacting = { ...io, changed: async () => [], me: () => ME_ID, feedVersion: () => version,
    reactions: async after => { reads++; return { version, messages: after < version ? [{ chat: { id: GROUP, name: 'Team' }, raw, reactions: reactionsOf(raw) }] : [] }; } };
  const state = await loadState();
  enqueued.length = 0;
  await pollOnce({ config, state, startedAt, io: reacting, deliver, poll: createPoll(1000), agent });
  assert.deepEqual(enqueued.map(item => [item.kind, item.reaction.key, item.reaction.by.id, item.chat.id, item.chat.kind]), [['reaction', 'like', DANA, GROUP, 'group']],
    'only others\' reactions made since the monitor started');
  assert.equal(enqueued[0].raw.id, raw.id, 'with the message as Teams has it now');
  assert.ok(readEvents().some(e => e.kind === 'reaction' && e.emoji === '👍' && e.text === 'right, understood' && e.agent));
  assert.equal(state.feedVersion, version);
  await pollOnce({ config, state, startedAt, io: reacting, deliver, poll: createPoll(1000), agent });
  assert.equal(enqueued.length, 1, 'a reaction is given to the agent once');
  // Policies mode: the feed isn't read, only skipped forward, so a later switch doesn't replay it.
  version += 10_000;
  await pollOnce({ config, state, startedAt, io: reacting, deliver, poll: createPoll(1000), agent: null });
  assert.equal(reads, 2, 'no feed reads without the agent');
  assert.equal(state.feedVersion, version);
  assert.equal(delivered.length, 0, 'reactions never alert through the policies');
}

// ---- the mode switch: the agent starts with a poll and stops on the switch back ----------------------------
writeFileSync(CONFIG_FILE, 'pollIntervalMs: 1000\nalerts:\n  transport: fcm\nagent:\n  mode: agent\n');
let created = 0, stops = [];
const agentFactory = async () => {
  created++;
  return { runner: { enqueue: () => {}, tick: async () => {} },
    stop: async (reason, options = {}) => { stops.push([reason, !!options.deactivate]); } };
};
const controller = new AbortController();
const running = run({ io: { ...io, changed: async () => [] }, deliver, signal: controller.signal, agentFactory });
await new Promise(resolve => setTimeout(resolve, 600));
assert.equal(created, 1, 'agent mode starts the agent');
writeFileSync(CONFIG_FILE, 'pollIntervalMs: 1000\nalerts:\n  transport: fcm\nagent:\n  mode: policies\n');
await new Promise(resolve => setTimeout(resolve, 1500));
assert.deepEqual(stops, [['Switched to policies', true]], 'switching to policies deactivates it: unfinished messages go to the policies');
writeFileSync(CONFIG_FILE, 'pollIntervalMs: 1000\nalerts:\n  transport: fcm\nagent:\n  mode: agent\n');
await new Promise(resolve => setTimeout(resolve, 1500));
assert.equal(created, 2);
controller.abort();
await running;
assert.equal(stops.length, 2);
assert.equal(stops[1][1], false, 'stopping the monitor is a deliberate stop, not a switch');
assert.ok(readEvents().some(e => e.kind === 'agent_mode' && e.on === false));

console.log('agent poll: messages go to the agent (not mine, not the self-chat), reactions to my messages go to it once (not mine, not in policies mode), and the mode switch starts and stops the agent passed.');
process.exit(0);
