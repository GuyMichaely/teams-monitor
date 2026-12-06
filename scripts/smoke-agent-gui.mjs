// The dashboard's agent API: the mode switch, settings, permission sets, the
// instructions and memory with history, approvals and questions, timers and the
// handover list, and transcripts (read and streamed).
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { loadConfig, saveConfig } from '../src/context.mjs';
import { startGui } from '../src/gui-server.mjs';
import { askUser } from '../src/agent/requests.mjs';
import { cancelAllTimers, createTimers } from '../src/agent/timers.mjs';
import { startTranscript } from '../src/agent/transcript.mjs';
import { DASHBOARD_PAGE } from '../src/dashboard-page.mjs';

process.env.GUI_SMOKE_TOKEN = 'gui-token';
const config = await loadConfig();
config.gui = { host: '127.0.0.1', port: 18171, authTokenEnv: 'GUI_SMOKE_TOKEN' };
await saveConfig(config);
const base = 'http://127.0.0.1:18171';
const call = (path, method = 'GET', body) => fetch(base + path, { method, headers: { Authorization: 'Bearer gui-token' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async (...args) => { const response = await call(...args); return { status: response.status, body: await response.json() }; };

const { server, close } = startGui(config);
try {
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  // The page's script still parses with the agent parts.
  const script = DASHBOARD_PAGE.match(/<script>([\s\S]*)<\/script>/)[1];
  new Function(script);
  assert.equal((await fetch(base + '/api/agent')).status, 401, 'the agent API needs the token');

  // ---- overview and the mode switch -------------------------------------------------------------------------
  let { body: agent } = await json('/api/agent');
  assert.equal(agent.mode, 'policies');
  assert.deepEqual(agent.sets.map(s => s.id), ['read-only', 'confirm', 'allow-all']);
  assert.equal(agent.permissionSet, 'confirm');
  assert.equal(agent.status.active, false);
  assert.equal((await json('/api/agent/mode', 'PUT', { mode: 'agent', dryRun: true })).body.mode, 'agent');
  assert.equal((await json('/api/agent/mode', 'PUT', { permissionSet: 'nope' })).status, 400);
  assert.equal((await json('/api/agent/mode', 'PUT', { mode: 'robot' })).status, 400);
  assert.equal((await loadConfig()).agent.dryRun, true);
  assert.deepEqual((await json('/api/overview')).body.agent.mode, 'agent', 'the Main tab sees the mode');
  const sync = (await json('/api/control/sync', 'POST', {})).body;
  assert.deepEqual(sync.agent, { mode: 'agent', permissionSet: 'Confirm with user', dryRun: true }, 'the phone sees the mode');

  // ---- settings ------------------------------------------------------------------------------------------------
  assert.equal((await json('/api/agent/settings', 'PUT', { earlierMessages: 5, model: 'claude-sonnet-5-5', effort: 'low' })).body.settings.earlierMessages, 5);
  assert.equal((await json('/api/agent/settings', 'PUT', { earlierMessages: 500 })).status, 400);
  assert.equal((await json('/api/agent/settings', 'PUT', { model: '' })).body.settings.model, null, 'an empty model means the account default');
  assert.equal((await loadConfig()).agent.effort, 'low');

  // ---- permission sets: the set in use can't be deleted ---------------------------------------------------------
  const { body: sets } = await json('/api/agent/sets');
  assert.equal(sets.usingStarter, true);
  const withoutCurrent = sets.sets.filter(s => s.id !== 'confirm');
  assert.match((await json('/api/agent/sets', 'PUT', { sets: withoutCurrent })).body.error, /in use/);
  const edited = sets.sets.map(s => s.id === 'confirm' ? { ...s, name: 'Mine', tools: { ...s.tools, react: 'allow' } } : s);
  assert.equal((await json('/api/agent/sets', 'PUT', { sets: edited })).status, 200);
  assert.equal((await loadConfig()).agent.permissionSets.find(s => s.id === 'confirm').tools.react, 'allow');
  assert.equal((await json('/api/agent/sets', 'PUT', { sets: [{ id: 'confirm', name: 'X', tools: { Bash: 'sometimes' } }] })).status, 400);
  assert.ok((await json('/api/agent/catalog')).body.always.some(t => t.name === 'read_chat'));

  // ---- instructions and memory, with history -------------------------------------------------------------------------
  assert.match((await json('/api/agent/file?name=INSTRUCTIONS.md')).body.text, /# Instructions/);
  assert.ok((await json('/api/agent/file', 'PUT', { name: 'MEMORY.md', text: '# Memory\n\n- one\n' })).body.commit);
  assert.ok((await json('/api/agent/file', 'PUT', { name: 'MEMORY.md', text: '# Memory\n\n- two\n' })).body.commit);
  const { body: { versions } } = await json('/api/agent/history?name=MEMORY.md');
  assert.equal(versions[0].subject, 'Edited MEMORY.md');
  assert.match((await json(`/api/agent/diff?name=MEMORY.md&rev=${versions[0].rev}`)).body.diff, /-- one\n\+- two/);
  assert.equal((await json('/api/agent/restore', 'POST', { name: 'MEMORY.md', rev: versions[1].rev })).status, 200);
  assert.match((await json('/api/agent/file?name=MEMORY.md')).body.text, /- one/);
  assert.equal((await json('/api/agent/file?name=../../x')).status, 400);

  // ---- approvals and questions ------------------------------------------------------------------------------------------------
  const approval = askUser({ kind: 'approval', tool: 'send_message', input: { to: 'c', text: 'hi' } }, { timeoutMs: 10_000, pollMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 80));
  const { body: requests } = await json('/api/agent/requests');
  assert.equal(requests.length, 1);
  assert.equal((await json('/api/overview')).body.agent.pending, 1, 'the banner count');
  assert.equal((await json('/api/agent/requests/answer', 'POST', { id: requests[0].id, decision: 'maybe' })).status, 400);
  assert.equal((await json('/api/agent/requests/answer', 'POST', { id: requests[0].id, decision: 'deny' })).status, 200);
  assert.equal((await approval).status, 'denied');
  assert.equal((await json('/api/agent/requests/answer', 'POST', { id: requests[0].id, decision: 'approve' })).status, 400, 'an answered request is gone');

  // ---- timers and the handover list ---------------------------------------------------------------------------------------------
  const timers = createTimers({ fire: () => {}, log: () => {} });
  const timer = timers.schedule({ in: '1h', note: 'check back' });
  assert.equal((await json('/api/agent')).body.timers[0].note, 'check back');
  assert.deepEqual((await json('/api/agent/timers/cancel', 'POST', { id: timer.id })).body, { ok: true, cancelled: true }, 'with no monitor running the dashboard cancels directly');
  assert.equal((await json('/api/agent/timers/cancel', 'POST', { id: timer.id })).status, 400);
  timers.schedule({ in: '2h', note: 'hand me over' });
  cancelAllTimers('stopped');
  assert.equal((await json('/api/agent')).body.handover[0].note, 'hand me over');
  await json('/api/agent/handover/dismiss', 'POST');
  assert.equal((await json('/api/agent')).body.handover.length, 0);

  // ---- transcripts: read, and streamed live ---------------------------------------------------------------------------------------
  const transcript = startTranscript({ reason: 'messages', messages: 1 });
  transcript.append({ type: 'text', text: 'First' });
  const [listed] = (await json('/api/agent/sessions')).body;
  assert.equal(listed.id, transcript.id);
  assert.deepEqual((await json(`/api/agent/transcript?session=${transcript.id}`)).body.records.map(r => r.type), ['start', 'text']);
  const stream = await call(`/api/agent/transcript/stream?session=${transcript.id}`);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body.getReader(), decoder = new TextDecoder();
  let received = '';
  const read = async until => { while (!until(received)) { const { value, done } = await reader.read(); if (done) break; received += decoder.decode(value); } };
  await read(text => text.includes('"First"'));
  transcript.append({ type: 'text', text: 'Second, live' });
  await read(text => text.includes('Second, live'));
  transcript.append({ type: 'end', ok: true, summary: 'Done' });
  await read(text => text.includes('event: end'));
  assert.ok(received.includes('event: end'), 'the stream ends with the session');
  assert.equal((await json('/api/agent/transcript/stream?session=nope')).status, 400);
} finally {
  await close();
}
console.log('agent GUI: the mode switch, settings, permission sets, instructions and memory history, approvals, timers and handover, and transcript streaming passed.');
process.exit(0);
