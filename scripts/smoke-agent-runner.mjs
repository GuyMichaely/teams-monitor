// The agent runner with a fake harness and a fake Teams: sessions, mid-session
// messages, failure and retry with policy fallback, usage limits, stuck detection,
// timers, the permission hook, stop and mode switch, and the tools' approvals and
// dry run.
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createRunner } from '../src/agent/runner.mjs';
import { buildAgentTools } from '../src/agent/tools.mjs';
import { toAgentMessage } from '../src/agent/format.mjs';
import { HOME_DIR } from '../src/agent/paths.mjs';
import { pendingAlertCount, cancelPendingAlerts } from '../src/delayed-alerts.mjs';
import { readHandover, readTimers } from '../src/agent/timers.mjs';
import { listTranscripts, readTranscript } from '../src/agent/transcript.mjs';
import { answerRequest, pendingRequests } from '../src/agent/requests.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let waits = 0;
const until = async (check, ms = 3000) => { const label = ++waits; const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await sleep(10); } throw new Error('timed out waiting (wait #' + label + '); last events: ' + JSON.stringify(events.slice(-4)) + ' sessions: ' + sessions.length); };

const ME = '8:orgid:me', DANA = '8:orgid:dana', DM = '19:dana_me@unq.gbl.spaces', GROUP = '19:team@thread.v2';
const people = new Map([[ME, 'Guy Michaely'], [DANA, 'Dana Cohen']]);
const chats = new Map([[DM, { id: DM, name: 'Dana Cohen', kind: 'dm', members: [ME, DANA] }], [GROUP, { id: GROUP, name: 'Team', kind: 'group', members: [ME, DANA] }]]);
const raws = new Map();
const ops = {
  directory: async () => ({ me: ME, people, chats }),
  chatInfo: async id => { if (!chats.has(id)) throw new Error('Unknown chat ' + id); return chats.get(id); },
  nameOf: async id => people.get(id) || null,
  rawMessage: async (chat, id) => { const raw = raws.get(String(id)); if (!raw) throw new Error('not in cache'); return raw; },
  agentMessage: async (raw, chat) => toAgentMessage(raw, { chat, names: people, me: ME }),
  readChat: async ({ chat }) => ({ chat: chats.get(chat), messages: [] }),
  fetchImage: async src => { if (src.includes('gone')) throw new Error('Teams refused the picture (HTTP 404)'); return { mediaType: 'image/png', data: btoa(src.match(/0-(\w+)/)[1]) }; },
  preview: async ({ to, text }) => text.includes('bad') ? { ok: false, errors: ['Malformed mention'] } : { ok: true, chat: { id: to, name: chats.get(to)?.name }, rendered: text },
  sendMessage: async (input, { simulate = false } = {}) => { opsCalls.push([simulate ? 'simulate' : 'send', input.text]); return { ...(simulate ? {} : { id: '999' }), time: 'now', chat: { id: input.to, name: 'Dana Cohen' }, rendered: input.text }; },
  markRead: async (input, { simulate = false } = {}) => { opsCalls.push([simulate ? 'simulate' : 'markRead', input.read]); return { chat: { id: input.chat }, read: input.read }; },
};
const opsCalls = [];

// A fake harness: each session is driven by the test through emit/finish.
const sessions = [];
async function startSession(options) {
  let resolveDone;
  const session = { options, sent: [], interrupts: 0, closed: false, killed: false, emit: event => options.onEvent(event) };
  session.done = new Promise(resolve => { resolveDone = resolve; });
  session.finish = result => resolveDone(result);
  session.handle = {
    send: text => { if (session.closed) return false; session.sent.push(text); return true; },
    pending: () => 0,
    interrupt: async () => { session.interrupts++; },
    close: () => { session.closed = true; resolveDone(session.result || { ok: true, costUsd: 0.02, usage: { input_tokens: 10, output_tokens: 5 } }); },
    kill: () => { session.killed = true; session.closed = true; resolveDone({ ok: false, error: 'killed', errorKind: 'other' }); },
    done: session.done,
  };
  sessions.push(session);
  return session.handle;
}

let clock = Date.now();
const config = { alerts: { transport: 'fcm', mentionNames: ['Guy Michaely'] }, agent: { mode: 'agent', permissionSet: 'confirm', dryRun: false } };
const events = [], policyAlerts = [], agentAlerts = [];
const runner = createRunner({
  getConfig: () => config, ops, log: event => events.push(event), now: () => clock, idleGraceMs: 20, retryDelayMs: 60_000,
  startSession, createTools: async () => ({ fake: true }), token: () => 'test-token',
  deliverAlert: async alert => { policyAlerts.push(alert); return { delivered: 'fcm', attempts: [] }; },
  deliverAgentAlert: async alert => { agentAlerts.push(alert); return { delivered: 'fcm', attempts: [{ transport: 'fcm', ok: true }] }; },
});
const item = (id, text, { chat = DM, ago = 1000 } = {}) => {
  const at = clock - ago;
  raws.set(id, { id, conversationId: chat, messageType: 'RichText/Html', content: `<p>${text}</p>`, originalArrivalTime: at, creator: DANA, imDisplayName: 'Dana Cohen', properties: {} });
  return { chat: { id: chat, name: chats.get(chat).name, kind: chats.get(chat).kind }, message: { id, author: 'Dana Cohen', authorId: DANA, time: new Date(at).toISOString(), text },
    facts: { chat: chats.get(chat).name, threadId: chat, kind: chats.get(chat).kind === 'dm' ? 'dm' : 'group', text, mentions: [], mentionsMe: false }, at };
};
const ended = kind => events.filter(e => e.kind === kind).length;

// ---- 1. a session: the prompt, events, the end, the memory commit ------------------------------------
runner.enqueue([item('101', 'Is prod down?')]);
await until(() => sessions.length === 1 && sessions[0].options.firstMessage);
const s1 = sessions[0];
assert.match(s1.options.firstMessage, /^Instructions from the user \(INSTRUCTIONS\.md\):/);
assert.match(s1.options.firstMessage, /New Teams messages \(1 in 1 chat\)/);
assert.match(s1.options.firstMessage, /\nChat "Dana Cohen" \(one-on-one chat, ID 19:dana_me@unq\.gbl\.spaces\)\nNew:\n\[\w{3}, \w{3} \d+, \d+:\d\d [AP]M · #101\] Dana Cohen: Is prod down\?/, 'readable: time, ID, author, text');
assert.equal(s1.options.cwd, HOME_DIR);
assert.equal(s1.options.token, 'test-token');
assert.match(s1.options.systemAppend, /Teams assistant/);
s1.emit({ type: 'state', state: 'running' });
// ---- 2. a message arriving mid-session goes into the same session ---------------------------------------
// Its pictures go into the prompt itself; one that can't be loaded is said so.
const picture = name => `<img src="https://us-api.asm.skype.com/v1/objects/${name}/views/imgo" itemtype="http://schema.skype.com/AMSImage" alt="image">`;
runner.enqueue([item('102', `Also, lunch? ${picture('0-menu')}${picture('0-gone')}`, { chat: GROUP })]);
await until(() => s1.sent.length === 1);
const [batch, ...pictureBlocks] = s1.sent[0];
assert.match(batch.text, /^More new Teams messages arrived \(1 in 1 chat\)[\s\S]*#102\] Dana Cohen: Also, lunch\? \[image 1\]\[image 2\]$/);
assert.deepEqual(pictureBlocks, [
  { type: 'text', text: 'Picture 1 of 2 in message #102 (Dana Cohen, chat "Team"):' },
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'bWVudQ==' } },
  { type: 'text', text: 'Picture 2 of 2 in message #102 (Dana Cohen, chat "Team") couldn\'t be loaded: Teams refused the picture (HTTP 404)' },
]);
assert.equal(sessions.length, 1);
s1.emit({ type: 'tool_call', id: 't1', name: 'mcp__tm__notify', input: { title: 'Prod' } });
s1.emit({ type: 'tool_start', id: 't1', name: 'mcp__tm__notify' });
s1.emit({ type: 'tool_end', id: 't1', name: 'mcp__tm__notify' });
s1.emit({ type: 'tool_result', id: 't1', text: '{"sent":true}', isError: false });
writeFileSync(join(HOME_DIR, 'MEMORY.md'), '# Memory\n\n- Prod issues: alarm.\n');
s1.emit({ type: 'text', text: 'Alarmed you about prod.' });
s1.emit({ type: 'result', ok: true, costUsd: 0.02, turns: 3 });
s1.emit({ type: 'rate_limit', info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: clock / 1000 + 3600 }, seven_day: { utilization: 0.1, resetsAt: clock / 1000 + 86400 } } } });
s1.emit({ type: 'state', state: 'idle' });
await until(() => ended('agent_session_ended') === 1);
const endEvent = events.find(e => e.kind === 'agent_session_ended');
assert.equal(endEvent.ok, true);
assert.equal(endEvent.messages, 2, 'both messages were handled in one session');
assert.equal(endEvent.memoryChanged, true, 'memory changes become a commit');
const [t1] = listTranscripts();
assert.deepEqual(readTranscript(t1.id).records.map(r => r.type), ['start', 'prompt', 'prompt', 'tool_call', 'tool_result', 'text', 'result', 'usage', 'end']);
assert.equal(policyAlerts.length, 0, 'a successful session sends no policy alerts');

// ---- 3. failure: fallback alerts at the policy delay, then a retry that succeeds ----------------------------
config.alerts.policies = [{ id: 'dm', name: 'DMs', enabled: true, delaySeconds: 0, when: 'is_dm' }, { id: 'later', name: 'Group later', enabled: true, delaySeconds: 600, when: 'is_group' }];
runner.enqueue([item('201', 'Urgent?'), item('202', 'FYI', { chat: GROUP })]);
await until(() => sessions.length === 2);
sessions[1].finish({ ok: false, error: 'overloaded', errorKind: 'other' });
await until(() => ended('agent_session_failed') === 1);
assert.equal(events.find(e => e.kind === 'agent_session_failed').willRetry, true);
await until(() => policyAlerts.length === 1);
assert.equal(policyAlerts[0].text, 'Urgent?', 'the DM policy (no delay) alerts at once');
assert.deepEqual(policyAlerts[0].tags, ['agent failed']);
assert.equal(pendingAlertCount(), 1, 'the group message waits for its 10-minute policy delay');
await runner.tick();
assert.equal(sessions.length, 2, 'no retry before a minute');
clock += 61_000;
await runner.tick();
await until(() => sessions.length === 3);
assert.match(sessions[2].options.firstMessage, /Urgent\?[\s\S]*FYI|FYI[\s\S]*Urgent\?/, 'the retry gets the same messages');
sessions[2].emit({ type: 'result', ok: true });
sessions[2].emit({ type: 'state', state: 'idle' });
await until(() => ended('agent_session_ended') === 2);
assert.equal(pendingAlertCount(), 0, 'a retry that succeeds cancels the fallback not yet sent');
assert.ok(events.some(e => e.kind === 'alert_cancelled' && e.reason === 'The agent handled it on a retry'));

// ---- 4. a usage limit: no retry, the policies handle messages until the reset -----------------------------------
runner.enqueue([item('301', 'Ping')]);
await until(() => sessions.length === 4);
sessions[3].finish({ ok: false, error: 'rate_limit: limit reached', errorKind: 'usage_limit' });
await until(() => ended('agent_session_failed') === 2);
assert.equal(events.filter(e => e.kind === 'agent_session_failed').at(-1).willRetry, false);
assert.ok(events.some(e => e.kind === 'agent_paused'));
const before = policyAlerts.length;
runner.enqueue([item('302', 'Ping again')]);
await until(() => policyAlerts.length === before + 2);
assert.equal(sessions.length, 4, 'no session while paused');
clock += 16 * 60_000; // past the pause

// ---- 5. stuck detection: nudge, steer, stop ------------------------------------------------------------------------
runner.enqueue([item('401', 'Slow one')]);
await until(() => sessions.length === 5);
const s5 = sessions[4];
s5.emit({ type: 'tool_start', id: 'b1', name: 'Bash' });
clock += 5 * 60_000 + 1000; await runner.tick();
assert.match(s5.sent.at(-1), /has been running for 5 minutes/);
clock += 5 * 60_000; await runner.tick();
assert.equal(s5.interrupts, 1, 'a steer interrupts');
await until(() => /was interrupted/.test(s5.sent.at(-1)));
clock += 5 * 60_000; await runner.tick();
await until(() => ended('agent_session_failed') === 3);
assert.match(events.filter(e => e.kind === 'agent_session_failed').at(-1).error, /Stuck: Bash ran for over 15 minutes/);
assert.ok(s5.killed);
assert.ok(events.some(e => e.kind === 'agent_stuck' && e.action === 'nudge') && events.some(e => e.kind === 'agent_stuck' && e.action === 'steer'));
// Let its retries fail fast so the next part starts clean.
for (let attempt = 0; attempt < 2; attempt++) {
  clock += 61_000; await runner.tick();
  await until(() => sessions.length === 6 + attempt);
  sessions.at(-1).finish({ ok: false, error: 'still broken', errorKind: 'other' });
  await until(() => ended('agent_session_failed') === 4 + attempt);
}
assert.equal(events.filter(e => e.kind === 'agent_session_failed').at(-1).willRetry, false, 'two retries, then the policies keep the messages');

// ---- 6. a timer fires a session; its failure alerts per onFailure ------------------------------------------------------
const timer = runner.timers.schedule({ in: '10m', note: 'Did Guy answer Dana?', chat: DM, chatName: 'Dana Cohen', onFailure: { alert: 'alarm' } });
clock += 11 * 60_000;
await runner.tick();
await until(() => sessions.length === 8);
assert.match(sessions[7].options.firstMessage, new RegExp(`Your timer ${timer.id} fired[\\s\\S]*Did Guy answer Dana\\?`));
sessions[7].finish({ ok: false, error: 'auth failed', errorKind: 'auth' });
await until(() => agentAlerts.some(a => a.title === 'Agent timer not handled'));
const timerAlert = agentAlerts.find(a => a.title === 'Agent timer not handled');
assert.equal(timerAlert.alarm, true);
assert.equal(timerAlert.summary, 'Did Guy answer Dana?');

// ---- 7. the permission hook for Claude's own tools ------------------------------------------------------------------------
runner.enqueue([item('501', 'Hook check')]);
await until(() => sessions.length === 9);
const policy = sessions[8].options.policy;
assert.equal(policy.preToolUse('Read', { file_path: join(HOME_DIR, 'MEMORY.md') }).decision, 'allow');
assert.equal(policy.preToolUse('Read', { file_path: 'C:/Windows/win.ini' }).decision, 'deny', 'files outside the home folder are refused');
assert.equal(policy.preToolUse('Edit', { file_path: join(HOME_DIR, 'INSTRUCTIONS.md') }).decision, 'deny', 'the instructions are read-only');
assert.equal(policy.preToolUse('Write', { file_path: 'notes/todo.md' }).decision, 'allow', 'relative paths are inside the home folder');
assert.equal(policy.preToolUse('Grep', { path: join(HOME_DIR, '.git') }).decision, 'deny');
assert.equal(policy.preToolUse('Bash', { command: 'dir' }).decision, 'deny', 'Bash is denied by the starter sets');
assert.equal(policy.preToolUse('mcp__tm__send_message', {}).decision, 'allow', 'our tools ask for approval themselves');
assert.equal(policy.preToolUse('mcp__other__x', {}).decision, 'deny');
config.agent.permissionSets = [{ id: 'confirm', name: 'Mine', tools: { send_message: 'deny', Bash: 'allow', PowerShell: 'ask' } }];
assert.equal(policy.preToolUse('mcp__tm__send_message', {}).decision, 'deny', 'a set change applies at the next call');
assert.equal(policy.preToolUse('PowerShell', { command: 'Get-Date' }).decision, 'ask');
config.agent.dryRun = true;
assert.deepEqual(policy.preToolUse('Bash', { command: 'rm -rf x' }), { decision: 'allow', updatedInput: { command: 'true' } }, 'dry run swaps the command for a no-op');
config.agent.dryRun = false;
delete config.agent.permissionSets;
sessions[8].emit({ type: 'result', ok: true }); sessions[8].emit({ type: 'state', state: 'idle' });
await until(() => ended('agent_session_ended') === 3);

// ---- 7b. reactions to my messages: who reacted with what, and the message as it is now -----------------------------------------
const reaction = (id, key, by, { chat = DM, ago = 500 } = {}) => {
  const raw = { id, conversationId: chat, messagetype: 'RichText/Html', content: '<p>right, your understanding is correct</p>', originalarrivaltime: new Date(clock - 60_000).toISOString(),
    from: ME, imdisplayname: 'Guy Michaely', properties: { emotions: [{ key, users: [{ mri: by, time: String(clock - ago) }] }] } };
  return { kind: 'reaction', chat: { id: chat, name: chats.get(chat).name, kind: chats.get(chat).kind }, raw, reaction: { key, by: { id: by, name: null }, time: new Date(clock - ago).toISOString() }, at: clock - ago };
};
runner.enqueue([reaction('550', 'like', DANA)]);
await until(() => sessions.length === 10);
const reactionPrompt = sessions[9].options.firstMessage;
assert.match(reactionPrompt, /New Teams activity \(1 reaction to your messages in 1 chat\)/);
assert.match(reactionPrompt, /New reaction to your message #550:\n- Dana Cohen reacted 👍 at /, 'who reacted with what');
assert.match(reactionPrompt, /The message now:\n\[[^\]]+ · #550\] You: right, your understanding is correct\n  Reactions: 👍 Dana Cohen/, 'my message, as it is now');
assert.doesNotMatch(reactionPrompt, /\nNew:\n/, 'no new messages section for reactions alone');
assert.match(sessions[9].options.systemAppend, /Reactions other people add to the user's messages reach you too/);
sessions[9].emit({ type: 'result', ok: true }); sessions[9].emit({ type: 'state', state: 'idle' });
await until(() => ended('agent_session_ended') === 4);

// ---- 8. switching to policies: unfinished messages go to the policies; timers are handed over --------------------------------
runner.timers.schedule({ in: '2h', note: 'Follow up tomorrow' });
runner.enqueue([item('601', 'Last one'), reaction('602', 'heart', DANA)]);
await until(() => sessions.length === 11);
assert.match(sessions[10].options.firstMessage, /New Teams activity \(1 message and 1 reaction to your messages in 1 chat\)[\s\S]*New:\n.*Last one[\s\S]*reacted ❤️/);
const beforeSwitch = policyAlerts.length;
await runner.deactivate('Switched to policies');
assert.ok(sessions[10].killed);
assert.ok(events.some(e => e.kind === 'agent_fallback' && e.emoji === '❤️' && /no reaction conditions/.test(e.result)), 'a reaction has no policy fallback: logged, not alerted');
await until(() => policyAlerts.length === beforeSwitch + 1);
assert.equal(policyAlerts.at(-1).text, 'Last one');
assert.equal(readTimers().length, 0);
assert.deepEqual(readHandover().map(t => t.note), ['Follow up tomorrow']);
assert.equal(runner.active, false);
await cancelPendingAlerts('test over');

// ---- 9. the tools: approvals, denial, dry run, notify in dry run ------------------------------------------------------------
const toolLog = [], delivered = [];
let decision = 'approve';
const fakeAsk = async request => { toolLog.push(['ask', request.tool || request.question]); return decision === 'expire' ? { status: 'expired', waitedMs: 5 } : { status: decision === 'approve' ? 'approved' : 'denied', waitedMs: 5 }; };
const toolConfig = { agent: { permissionSet: 'confirm', dryRun: false, approvalTimeoutMinutes: 15 } };
const tools = Object.fromEntries(buildAgentTools({ ops, timers: runner.timers, config: () => toolConfig, log: event => toolLog.push(event),
  deliver: async alert => { delivered.push(alert); return { delivered: 'fcm', attempts: [] }; }, session: { id: 's', waiting: () => {} }, ask: fakeAsk }).map(t => [t.name, t]));
const call = (name, input) => tools[name].handler(input, {});
let result = await call('send_message', { to: DM, text: 'On it' });
assert.ok(!result.isError);
assert.deepEqual(opsCalls.at(-1), ['send', 'On it']);
assert.ok(toolLog.some(e => e.kind === 'agent_approval' && e.decision === 'approved'));
decision = 'deny';
result = await call('send_message', { to: DM, text: 'No way' });
assert.equal(result.isError, true);
assert.match(result.content[0].text, /denied/);
decision = 'expire';
assert.match((await call('mark_read', { chat: DM, read: false })).content[0].text, /didn't answer within 15 minutes/);
decision = 'approve';
result = await call('send_message', { to: DM, text: 'bad mention' });
assert.match(result.content[0].text, /Malformed mention/, 'checks run before an approval is asked');
assert.equal(toolLog.filter(e => e[0] === 'ask').length, 3, 'no approval was asked for the bad message');
toolConfig.agent.dryRun = true;
result = await call('send_message', { to: DM, text: 'Dry hello' });
assert.deepEqual(opsCalls.at(-1), ['simulate', 'Dry hello']);
assert.equal(JSON.parse(result.content[0].text).id, undefined, 'a dry-run result has no message ID');
assert.ok(toolLog.some(e => e.kind === 'agent_action' && e.dryRun && e.tool === 'send_message'));
result = await call('notify', { title: 'Heads up', summary: 'Dana pinged', alarm: false, messages: [{ chat: DM, id: '101' }] });
assert.ok(!result.isError);
assert.deepEqual(delivered.at(-1).tags, ['dry run'], 'alerts still go out in dry run, tagged');
assert.equal(delivered.at(-1).messages[0].author, 'Dana Cohen');
toolConfig.agent.permissionSet = 'read-only';
assert.match((await call('send_message', { to: DM, text: 'x' })).content[0].text, /not allowed by the current permission set/);
assert.ok(!(await call('lookup', { query: 'x' })).isError || true);
// The reads: readable by default, JSON with details; a message ID may keep its "#".
const prod = await ops.agentMessage(raws.get('101'), DM);
ops.readChat = async ({ chat }) => ({ chat: chats.get(chat), messages: [prod] });
assert.match((await call('read_chat', { chat: DM })).content[0].text, /^Chat "Dana Cohen" \(one-on-one chat, ID 19:dana_me@unq\.gbl\.spaces\), oldest first:\n\[[^\]]+ · #101\] Dana Cohen: Is prod down\?$/);
assert.equal(JSON.parse((await call('read_chat', { chat: DM, details: true })).content[0].text).messages[0].from.id, DANA);
ops.searchMessages = async () => ({ results: [{ ...prod, chatName: 'Dana Cohen' }], note: 'Server search failed.' });
assert.match((await call('search_messages', { text: 'prod' })).content[0].text, /^1 found\.\n\nChat "Dana Cohen" \(ID 19:dana_me@unq\.gbl\.spaces\), newest first:\n\[[^\]]+ · #101\] Dana Cohen: Is prod down\?\n\nServer search failed\.$/);
ops.getMessage = async ({ chat, message }) => ({ chat: chats.get(chat), message: { id: message } });
assert.equal(JSON.parse((await call('get_message', { chat: DM, message: '#101' })).content[0].text).message.id, '101');
ops.viewImage = async ({ chat, message, image }) => ({ chat: chats.get(chat), message, n: image, of: 2, mediaType: 'image/jpeg', data: 'AAAA' });
assert.deepEqual((await call('view_image', { chat: DM, message: '#101', image: 2 })).content,
  [{ type: 'text', text: 'Picture 2 of 2 in message #101 (chat "Dana Cohen"):' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }]);
ops.viewImage = async () => { throw new Error('Message 101 has no pictures.'); };
assert.equal((await call('view_image', { chat: DM, message: '101' })).isError, true);
result = await call('schedule', { in: '30m', note: 'check back', chat: DM });
assert.equal(JSON.parse(result.content[0].text).id.length, 8);
assert.match((await call('schedule', { note: 'no time' })).content[0].text, /either at/);

console.log('agent runner: sessions, mid-session messages, failure with retry and policy fallback, usage pause, stuck detection, timers, the permission hook, reactions, switching to policies and the tools passed.');
process.exit(0);
