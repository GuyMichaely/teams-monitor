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

console.log('agent poll: messages go to the agent (not mine, not the self-chat), and the mode switch starts and stops the agent passed.');
process.exit(0);
