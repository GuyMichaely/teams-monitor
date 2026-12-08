// The agent's building blocks: permission sets, settings, the message format and
// send checks, timers, approvals and questions, transcripts, the home folder and
// search_log.
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STARTER_SETS, currentSet, decide, validateSets, mcpName } from '../src/agent/catalog.mjs';
import { agentSettings, validateAgent } from '../src/agent/settings.mjs';
import { composeMessage, emojiKey, htmlToText, imagesOf, messageLines, toAgentMessage } from '../src/agent/format.mjs';
import { createTeamsApi } from '../src/teams-api.mjs';
import { createTimers, cancelAllTimers, makeTimer, parseAt, parseDuration, readHandover, readTimers, requestTimerCancel } from '../src/agent/timers.mjs';
import { answerRequest, askUser, cancelAllRequests, pendingRequests } from '../src/agent/requests.mjs';
import { listTranscripts, readTranscript, startTranscript } from '../src/agent/transcript.mjs';
import { commitSession, diff, ensureHome, history, readHomeFile, restore, writeHomeFile } from '../src/agent/home.mjs';
import { HOME_DIR } from '../src/agent/paths.mjs';
import { searchLog } from '../src/agent/log-search.mjs';
import { logEvent, startEventSession } from '../src/state.mjs';
import { ROOT } from '../src/local-paths.mjs';

// ---- permission sets -------------------------------------------------------------------
const [readOnly, confirm, allowAll] = STARTER_SETS;
assert.equal(decide(readOnly, 'send_message'), 'deny');
assert.equal(decide(confirm, mcpName('send_message')), 'ask');
assert.equal(decide(allowAll, 'rename_chat'), 'allow');
for (const set of STARTER_SETS) {
  assert.equal(decide(set, 'notify'), 'allow', 'notify is allowed in every starter set');
  for (const extra of ['Bash', 'PowerShell', 'WebSearch']) assert.equal(decide(set, extra), 'deny', `${extra} is denied in every starter set`);
}
assert.equal(decide(readOnly, 'read_chat'), 'allow', 'reads are always allowed');
assert.equal(decide(readOnly, 'schedule'), 'allow', 'timers are always allowed');
assert.equal(decide({ tools: {} }, 'send_message'), 'deny', 'a tool a set does not list is denied');
assert.equal(decide(allowAll, 'NotebookEdit'), 'deny', 'unknown tools are denied');
assert.equal(currentSet({ agent: { permissionSet: 'allow-all' } }).name, 'Allow all');
assert.equal(currentSet({ agent: { permissionSet: 'gone' } }).id, 'read-only', 'a missing choice falls back to the first set');
assert.throws(() => validateSets([{ id: 'a', name: 'A', tools: { send_message: 'maybe' } }]), /allow, ask or deny/);
assert.throws(() => validateSets([{ id: 'a', name: 'A', tools: { not_a_tool: 'allow' } }]), /unknown tool/);
assert.throws(() => validateSets([{ id: 'a', name: 'A', tools: {} }, { id: 'a', name: 'B', tools: {} }]), /unique id/);

// ---- settings ------------------------------------------------------------------------------
assert.equal(agentSettings({}).mode, 'policies');
assert.equal(agentSettings({ agent: { earlierMessages: 3 } }).earlierMessages, 3);
assert.throws(() => validateAgent({ mode: 'robot' }), /policies or agent/);
assert.throws(() => validateAgent({ earlierMessages: 99 }), /0 to 50/);
assert.throws(() => validateAgent({ effort: 'huge' }), /effort/);
validateAgent({ mode: 'agent', dryRun: true, permissionSet: 'confirm', model: 'claude-opus-5-5', effort: 'low', usageCapEnabled: true, usageCapPercent: 70 });

// ---- reading Teams messages ------------------------------------------------------------------
const DANA = '8:orgid:dana', ME = '8:orgid:me';
const names = new Map([[DANA, 'Dana Cohen'], [ME, 'Guy Michaely']]);
// Teams writes a full-name mention as one span per word.
const read = htmlToText('<p>Hi <span itemscope itemtype="http://schema.skype.com/Mention" itemid="0">Guy</span> <span itemscope itemtype="http://schema.skype.com/Mention" itemid="1">Michaely</span>, see <a href="https://x.test/a">the doc</a> &amp; more</p><p>line two</p>',
  [{ itemid: '0', mri: ME, displayName: 'Guy' }, { itemid: '1', mri: ME, displayName: 'Michaely' }], names);
assert.equal(read.text, `Hi <@${ME}|Guy Michaely>, see the doc (https://x.test/a) & more\nline two`);
assert.deepEqual(read.mentions, [{ id: ME, name: 'Guy Michaely' }]);
const reply = toAgentMessage({ id: '200', conversationId: 'c', messageType: 'RichText/Html', creator: DANA, originalArrivalTime: 1796541994927,
  content: '<blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="100"><strong>Guy</strong><p itemprop="preview">quoted</p></blockquote><p>answer</p>',
  properties: { emotions: [{ key: 'like', users: [{ mri: ME }] }], files: JSON.stringify([{ itemid: 'f1', fileName: 'a.pdf' }]), edittime: '1796541999999' } }, { names });
assert.equal(reply.text, 'answer');
assert.equal(reply.replyTo, '100');
assert.deepEqual(reply.reactions, [{ emoji: '👍', by: ['Guy Michaely'] }]);
assert.deepEqual(reply.attachments, [{ id: 'f1', name: 'a.pdf' }]);
assert.equal(reply.from.name, 'Dana Cohen');
assert.ok(reply.edited);
assert.equal(toAgentMessage({ id: '1', messageType: 'RichText/Html', content: '', properties: { deletetime: '5' } }).deleted, true);
assert.equal(toAgentMessage({ id: '2', messageType: 'ThreadActivity/AddMember', content: `<addmember><initiator>${DANA}</initiator><target>${ME}</target></addmember>` }, { names }).text,
  'Dana Cohen added Guy Michaely to the chat');
// Pictures are numbered in the text, emoji aren't pictures, and quoted replies' pictures don't count.
const AMS = name => `https://us-api.asm.skype.com/v1/objects/${name}/views/imgo`;
const pictured = { id: '300', messageType: 'RichText/Html', creator: DANA, originalArrivalTime: 1796541994927,
  content: `<blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="9"><img src="${AMS('0-quoted')}"></blockquote><p>see <img src="${AMS('0-one')}" itemtype="http://schema.skype.com/AMSImage" width="922" height="158" alt="image"> <img itemtype="http://schema.skype.com/Emoji" alt="🙂" src="e.png"> and <img src="${AMS('0-two')}" alt="Q3 chart"></p>` };
const pic = toAgentMessage(pictured, { names });
assert.equal(pic.text, 'see [image 1] 🙂 and [image 2: Q3 chart]');
assert.deepEqual(pic.images, [{ n: 1, width: 922, height: 158 }, { n: 2 }]);
assert.deepEqual(imagesOf(pictured).map(image => image.src), [AMS('0-one'), AMS('0-two')], 'the same numbering as the text');
assert.deepEqual(imagesOf({ id: '1', messageType: 'Text', content: '<img src="x">' }), [], 'plain text has no pictures');
// The sign-in only ever goes to Teams' media service.
const imageApi = createTeamsApi({ auth: { get: () => { throw new Error('no token should be asked for'); } } });
await assert.rejects(imageApi.image('https://evil.test/v1/objects/0-one/views/imgo'), /isn't stored in Teams/);
await assert.rejects(imageApi.image('https://us-api.asm.skype.com.evil.test/v1/objects/0-one/views/imgo'), /isn't stored in Teams/);

// The readable form the agent reads.
const line = messageLines(reply);
assert.match(line, /^\[\w{3}, \w{3} \d+, \d+:\d\d [AP]M · #200\] Dana Cohen \(edited, reply to #100\): answer\n  Files: a\.pdf\n  Reactions: 👍 Guy Michaely$/);
const mine = toAgentMessage({ id: '201', messageType: 'RichText/Html', creator: ME, originalArrivalTime: 1796541994927, content: '<p>one</p><p>two <span itemscope itemtype="http://schema.skype.com/Mention" itemid="0">Dana</span></p>',
  properties: { mentions: JSON.stringify([{ itemid: '0', mri: DANA, displayName: 'Dana' }]) } }, { names, me: ME });
assert.equal(mine.mine, true);
assert.match(messageLines(mine), /#201\] You: one\n  two @Dana Cohen$/, 'the user is "You", later lines indented, mentions as @Name');
assert.match(messageLines({ id: '3', time: null, from: { name: 'Dana' }, deleted: true, text: '' }), /\[\? · #3\] Dana: \(deleted\)$/);
assert.match(messageLines({ id: '4', time: '2026-12-08T18:00:00Z', from: { name: 'Dana' }, event: 'ThreadActivity/AddMember', text: 'Dana added Guy to the chat' }), /#4\] Dana added Guy to the chat$/);

assert.equal(emojiKey('👍'), 'like');
assert.equal(emojiKey('Heart'), 'heart');
assert.throws(() => emojiKey('<script>'), /Unknown reaction/);

// ---- sending: strict checks ---------------------------------------------------------------------
const people = new Map(names);
const okMessage = composeMessage(`Thanks <@${DANA}>!\nSecond line`, { people, members: [ME, DANA] });
assert.equal(okMessage.ok, true);
assert.equal(okMessage.rendered, 'Thanks @Dana Cohen!\nSecond line');
// One span per mention with the full name, as Teams' own client sends it.
assert.match(okMessage.html, /^<p>Thanks <span itemscope="" itemtype="http:\/\/schema\.skype\.com\/Mention" itemid="0">Dana Cohen<\/span>!<\/p><p>Second line<\/p>$/);
assert.deepEqual(okMessage.mentions.map(m => [m.itemid, m.mri, m.displayName]), [['0', DANA, 'Dana Cohen']]);
assert.equal(composeMessage(`Hi <@${DANA}|Dana Cohen>`, { people }).ok, true, 'the reading form with the exact name is accepted');
assert.match(composeMessage(`Hi <@${DANA}|Boss>`, { people }).errors[0], /exactly "Dana Cohen"/);
assert.match(composeMessage('Hi <@8:orgid:nobody>', { people }).errors[0], /Unknown user ID/);
assert.match(composeMessage('Hi <@8:orgid:dana', { people }).errors[0], /Malformed mention/);
assert.match(composeMessage('Hi @Dana, ready?', { people, members: [ME, DANA] }).errors[0], /looks like a mention of Dana Cohen/);
assert.equal(composeMessage('Hi @Dana, ready?', { people, members: [ME, DANA], plainAt: true }).ok, true, 'plainAt sends it as written');
assert.equal(composeMessage('mail dana@example.com', { people, members: [ME, DANA] }).ok, true, 'an e-mail address is not a mention');
assert.match(composeMessage('   ', { people }).errors[0], /empty/);
const withReply = composeMessage('Yes', { people, reply: { id: '100', from: DANA, fromName: 'Dana Cohen', preview: 'Can you?' } });
assert.match(withReply.html, /^<blockquote itemscope="" itemtype="http:\/\/schema\.skype\.com\/Reply" itemid="100">/);
assert.match(withReply.rendered, /^↪ Replying to Dana Cohen/);
assert.equal(composeMessage('<b>bold</b> & co', { people }).html, '<p>&lt;b&gt;bold&lt;/b&gt; &amp; co</p>', 'text is escaped');

// ---- timers ----------------------------------------------------------------------------------------
assert.equal(parseDuration('90s'), 90_000);
assert.equal(parseDuration('1h 30m'), 5_400_000);
assert.equal(parseDuration('10'), 600_000, 'a bare number is minutes');
assert.equal(parseDuration('soon'), null);
const base = new Date(2026, 11, 6, 15, 0, 0).getTime();
assert.equal(new Date(parseAt('14:30', base)).getDate(), 7, 'a clock time already past is tomorrow');
assert.equal(new Date(parseAt('16:00', base)).getHours(), 16);
assert.equal(new Date(parseAt('4:00 pm', base)).getHours(), 16);
assert.equal(parseAt('25:00', base), null);
assert.throws(() => makeTimer({ note: 'x' }, base), /either at/);
assert.throws(() => makeTimer({ in: '10m', at: '16:00', note: 'x' }, base), /not both/);
assert.throws(() => makeTimer({ in: '10m', note: ' ' }, base), /needs a note/);
assert.throws(() => makeTimer({ in: '40d', note: 'x' }, base), /30 days/);
assert.equal(makeTimer({ in: '10m', note: 'check' }, base).onFailure.alert, 'notify', 'the default on failure is a notification');

let clock = Date.now();
const fired = [], timerLog = [];
const book = createTimers({ now: () => clock, log: e => timerLog.push(e), fire: (timer, info) => fired.push([timer.id, info.late]) });
const t1 = book.schedule({ in: '10m', note: 'check Dana', chat: 'c1', chatName: 'Dana' });
const t2 = book.schedule({ in: '20m', note: 'second' });
assert.equal(book.list().length, 2);
assert.ok(timerLog.some(e => e.kind === 'timer_scheduled' && e.timerId === t1.id));
clock += 11 * 60_000;
assert.equal(await book.tick(), 1);
assert.deepEqual(fired, [[t1.id, false]]);
assert.deepEqual(readTimers().map(t => t.id), [t2.id], 'a fired timer leaves the file');
assert.equal(book.cancel(t2.id).id, t2.id);
assert.equal(readTimers().length, 0);
// A timer due while the monitor was down fires late on start.
book.schedule({ in: '5m', note: 'while down' });
const restarted = createTimers({ now: () => clock + 10 * 60_000, log: () => {}, fire: (timer, info) => fired.push([timer.note, info.late]) });
await restarted.tick();
assert.deepEqual(fired.at(-1), ['while down', true]);
// The dashboard cancels through the monitor while it runs, directly otherwise.
const t3 = book.schedule({ in: '1h', note: 'cancel me' });
assert.deepEqual(requestTimerCancel(t3.id, { monitorRunning: true }), { requested: true });
await book.tick();
assert.equal(readTimers().length, 0);
assert.ok(timerLog.some(e => e.kind === 'timer_cancelled' && e.reason === 'Cancelled on the dashboard'));
// A deliberate stop hands every timer over.
book.schedule({ in: '1h', note: 'handed over' });
assert.equal(cancelAllTimers('stopped'), 1);
assert.equal(readTimers().length, 0);
assert.deepEqual(readHandover().map(t => t.note), ['handed over']);

// ---- approvals and questions -------------------------------------------------------------------------
const waiting = askUser({ kind: 'approval', tool: 'send_message', input: { text: 'hi' } }, { timeoutMs: 10_000, pollMs: 20 });
await new Promise(resolve => setTimeout(resolve, 60));
const [pending] = pendingRequests();
assert.equal(pending.tool, 'send_message');
answerRequest(pending.id, { decision: 'approve' });
assert.equal(pendingRequests().length, 0, 'an answered request leaves the dashboard at once');
assert.equal((await waiting).status, 'approved');
assert.equal((await askUser({ kind: 'approval', tool: 'react' }, { timeoutMs: 50, pollMs: 10 })).status, 'expired');
const question = askUser({ kind: 'question', question: 'Cover the review?', options: ['Yes'] }, { timeoutMs: 10_000, pollMs: 20 });
await new Promise(resolve => setTimeout(resolve, 60));
assert.throws(() => answerRequest(pendingRequests()[0].id, { answer: ' ' }), /Write an answer/);
answerRequest(pendingRequests()[0].id, { answer: 'Yes' });
assert.deepEqual([(await question).status, (await question).answer], ['answered', 'Yes']);
const cancelled = askUser({ kind: 'approval', tool: 'mark_read' }, { timeoutMs: 10_000, pollMs: 20 });
await new Promise(resolve => setTimeout(resolve, 60));
assert.equal(cancelAllRequests().length, 1);
assert.equal((await cancelled).status, 'cancelled', 'a stop cancels waiting requests');
assert.throws(() => answerRequest('11111111-1111', { decision: 'approve' }), /no longer waiting/);

// ---- transcripts -------------------------------------------------------------------------------------
const transcript = startTranscript({ reason: 'messages', messages: 2, dryRun: true, set: 'Confirm with user' });
transcript.append({ type: 'text', text: 'Hello' });
const first = readTranscript(transcript.id);
assert.deepEqual(first.records.map(r => r.type), ['start', 'text']);
transcript.append({ type: 'end', ok: true, summary: 'Done' });
assert.deepEqual(readTranscript(transcript.id, first.offset).records.map(r => r.type), ['end'], 'reading continues from an offset');
const [listed] = listTranscripts();
assert.equal(listed.id, transcript.id);
assert.equal(listed.ok, true);
assert.equal(listed.summary, 'Done');
assert.equal(listed.dryRun, true);
assert.throws(() => readTranscript('../etc'), /invalid session id/);

// ---- the home folder and its history -----------------------------------------------------------------
const outerHead = Bun.spawnSync(['git', '-C', ROOT, 'rev-parse', 'HEAD']).stdout.toString().trim();
ensureHome();
assert.ok(existsSync(join(HOME_DIR, '.git')));
assert.match(readHomeFile('INSTRUCTIONS.md'), /# Instructions/);
assert.ok(writeHomeFile('INSTRUCTIONS.md', '# Instructions\n\nAlarm me for outages.\n'));
writeFileSync(join(HOME_DIR, 'MEMORY.md'), '# Memory\n\n- Dana is my manager.\n');
assert.ok(commitSession({ sessionId: 's1', dryRun: true, summary: 'Noted Dana' }));
assert.equal(commitSession({ sessionId: 's2' }), null, 'no change, no commit');
const versions = history('MEMORY.md');
assert.equal(versions[0].dryRun, true);
assert.equal(versions[0].by, 'Agent');
assert.match(diff(versions[0].rev, 'MEMORY.md'), /\+- Dana is my manager\./);
assert.ok(restore(versions[1].rev, 'MEMORY.md'));
assert.doesNotMatch(readHomeFile('MEMORY.md'), /Dana/);
assert.equal(history('MEMORY.md')[0].by, 'You');
assert.throws(() => diff('not-a-rev', 'MEMORY.md'), /invalid version/);
assert.throws(() => writeHomeFile('../x.md', 'x'), /unknown file/);
assert.equal(Bun.spawnSync(['git', '-C', ROOT, 'rev-parse', 'HEAD']).stdout.toString().trim(), outerHead, 'the project repository is untouched');

// ---- search_log ------------------------------------------------------------------------------------------
startEventSession();
logEvent({ kind: 'agent_alert', title: 'Outage', summary: 'Prod is down', alarm: true });
logEvent({ kind: 'agent_log', text: 'Dana asked about lunch; nothing to do' });
logEvent({ kind: 'agent_action', tool: 'send_message', chatName: 'Dana', summary: 'On it' });
logEvent({ kind: 'agent_action', tool: 'react', chatName: 'Dana', summary: 'like' });
assert.deepEqual(searchLog({ text: 'lunch' }).map(r => r.kind), ['agent_log']);
assert.deepEqual(searchLog({ kind: 'alert' }).map(r => r.summary), ['Alarm: Outage — Prod is down']);
assert.deepEqual(searchLog({ kind: 'send' }).map(r => r.summary), ['send_message in Dana: On it']);
assert.throws(() => searchLog({ kind: 'everything' }), /kind must be/);

console.log('agent basics: permission sets, settings, message format and send checks, timers, requests, transcripts, home history and search_log passed.');
