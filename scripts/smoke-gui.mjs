import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, saveConfig } from '../src/context.mjs';
import { startGui } from '../src/gui-server.mjs';
import { EVENTS_DIR, logEvent, startEventSession } from '../src/state.mjs';
import { FCM_REGISTRATION_FILE } from '../src/fcm-registration.mjs';
import { DASHBOARD_PAGE } from '../src/dashboard-page.mjs';
import { CONFIG_FILE } from '../src/local-paths.mjs';
import { saveChatList } from '../src/chat-list.mjs';

process.env.GUI_SMOKE_TOKEN = 'gui-token';
const config = await loadConfig();
config.gui = { host: '127.0.0.1', port: 18161, authTokenEnv: 'GUI_SMOKE_TOKEN' };
config.alerts.mentionNames = ['Guy Michaely'];
await saveConfig(config);
const base = 'http://127.0.0.1:18161';
const call = (path, method = 'GET', body) => fetch(base + path, { method, headers: { Authorization: 'Bearer gui-token' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async (...args) => { const response = await call(...args); return { status: response.status, body: await response.json() }; };

const { server, close } = startGui(config);
try {
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));

  // Page is public; its embedded script parses. Every API needs the token.
  const page = await (await fetch(base + '/')).text();
  assert.equal(page, DASHBOARD_PAGE);
  new Function(page.match(/<script>([\s\S]*?)<\/script>/)[1]);
  // The dashboard loads the policy language from the server without a token.
  const download = await fetch(base + '/app-debug.apk', { redirect: 'manual' });
  assert.equal(download.status, 200, 'the download link is a public page, no token');
  assert.match(download.headers.get('content-type'), /text\/html/);
  const downloadPage = await download.text();
  assert.match(downloadPage, /http-equiv="refresh" content="0;url=https:\/\/github\.com\/GuyMichaely\/teams-monitor\/releases\/download\/android-latest\/teams-monitor\.apk"/);
  assert(!downloadPage.includes('{{'), 'every placeholder filled');
  const language = await fetch(base + '/policy-lang.mjs');
  assert.match(language.headers.get('content-type'), /javascript/);
  assert.match(await language.text(), /export function compile/);
  assert.equal((await fetch(base + '/api/overview')).status, 401);
  assert.equal((await fetch(base + '/api/events', { headers: { Authorization: 'Bearer nope' } })).status, 401);

  const overview = (await json('/api/overview')).body;
  assert.equal(overview.orchestrator.running, false);
  assert.equal(overview.delivery.primaryTransport, 'fcm');
  assert.equal(overview.delivery.fallbackTransport, 'websocket');
  assert.equal(overview.delivery.phonesConnected, 0);
  assert.equal(overview.delivery.fcmConfigured, false);

  logEvent({ kind: 'message', chat: 'Alex', author: 'Alex', text: 'first', policies: [] });
  logEvent({ kind: 'error', error: 'second' });
  const events = (await json('/api/events?limit=10')).body;
  assert.deepEqual(events.map(e => e.text || e.error), ['second', 'first'], 'newest first');

  // Each monitor start logs to its own file; the dashboard shows the latest unless asked.
  const firstRun = (await json('/api/event-sessions')).body[0].id;
  const old = join(EVENTS_DIR, '2026-09-01T10-00-00-000Z.yaml');
  const recent = join(EVENTS_DIR, '2026-09-20T10-00-00-000Z.yaml');
  for (const [path, days] of [[old, 31], [recent, 29]]) {
    writeFileSync(path, '---\nat: 2026-09-01T10:00:00.000Z\nkind: started\n');
    utimesSync(path, new Date(Date.now() - days * 86_400_000), new Date(Date.now() - days * 86_400_000));
  }
  const now = Date.now();
  const secondRun = startEventSession(now);
  assert(!existsSync(old), 'files untouched for 30 days are deleted');
  assert(existsSync(recent));
  const thirdRun = startEventSession(now);
  assert.notEqual(thirdRun, secondRun, 'two starts in one millisecond get two files');
  logEvent({ kind: 'started', pid: 1 });
  const runs = (await json('/api/event-sessions')).body;
  assert.deepEqual(runs.map(run => run.id), [thirdRun, secondRun, firstRun, '2026-09-20T10-00-00-000Z'], 'newest first');
  assert.equal(runs[0].startedAt, new Date(now + 1).toISOString());
  assert.deepEqual((await json('/api/events')).body.map(e => e.kind), ['started']);
  assert.deepEqual((await json('/api/events?session=' + firstRun)).body.map(e => e.text || e.error), ['second', 'first']);
  assert.deepEqual((await json('/api/events?session=' + encodeURIComponent('../state'))).body, [], 'only event files can be read');

  // Phone registration and the control sync the installed app polls.
  assert.equal((await json('/api/fcm/register', 'POST', { fid: 'short' })).status, 400);
  assert.equal((await json('/api/fcm/register', 'POST', { fid: 'fid-current-123', observedAt: '2026-11-10T10:00:00Z' })).body.registered, true);
  await json('/api/fcm/register', 'POST', { fid: 'fid-older-456', observedAt: '2026-11-09T10:00:00Z' });
  assert.equal(JSON.parse(await readFile(FCM_REGISTRATION_FILE, 'utf8')).value, 'fid-current-123', 'an older upload never replaces a newer FID');
  const sync = (await json('/api/control/sync', 'POST', { fid: 'fid-newest-789', registrationUpdatedAt: '2026-11-11T10:00:00Z' })).body;
  assert.equal(sync.primaryTransport, 'fcm');
  assert.equal(sync.websocketWanted, false);
  assert.equal(sync.fcm.registrationStatus, 'synced');
  assert.equal(sync.controlWorker, undefined, 'the Worker mirror is gone from the app too');
  assert.equal(JSON.parse(await readFile(FCM_REGISTRATION_FILE, 'utf8')).value, 'fid-newest-789');

  // Settings.
  assert.equal((await json('/api/config/alerts', 'PUT', { transport: 'carrier-pigeon' })).status, 400);
  assert.equal((await json('/api/config/alerts', 'PUT', { transport: 'websocket' })).body.websocketWanted, true);
  assert.equal((await loadConfig()).alerts.transport, 'websocket');
  assert.equal((await json('/api/config/monitor-down', 'PUT', { minutes: 0 })).status, 400);
  assert.equal((await json('/api/config/monitor-down', 'PUT', { minutes: 9 })).body.minutes, 9);
  assert.equal((await loadConfig()).alerts.monitorDownMinutes, 9);
  assert.equal((await json('/api/overview')).body.monitorDownMinutes, 9);
  assert.equal((await json('/api/config/poll-interval', 'PUT', { pollIntervalMs: 10 })).status, 400);
  assert.equal((await json('/api/config/poll-interval', 'PUT', { pollIntervalMs: 7000 })).status, 200);
  assert.equal((await loadConfig()).pollIntervalMs, 7000);

  // Alert ingress validation and the dashboard's test button (no phone, no FCM here).
  assert.equal((await json('/api/alerts', 'POST', { kind: 'nope' })).status, 400);
  assert.equal((await json('/api/alerts', 'POST', { kind: 'alert', alertId: 'a1', chat: 'c', author: 'a', text: 't' })).body.delivered, 0);
  const test = (await json('/api/test-alert', 'POST')).body;
  assert.equal(test.delivered, null);
  assert.deepEqual(test.attempts.map(a => a.transport), ['websocket', 'fcm']);

  // Alert policies: defaults until saved, validated saves, and trying a message against a draft.
  const initial = (await json('/api/policies')).body;
  assert.equal(initial.usingDefaults, true);
  assert.deepEqual(initial.policies.map(p => p.id), ['dms', 'mentions', 'name']);
  const before = await readFile(CONFIG_FILE, 'utf8');
  const invalid = await json('/api/policies', 'PUT', { policies: [{ id: 'x', name: 'X', delaySeconds: 0, when: 'is_group && regex("(")' }] });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'Policy 1 (X): line 1, col 19: invalid regex: missing )');
  assert.equal(await readFile(CONFIG_FILE, 'utf8'), before, 'an invalid save leaves the config alone');
  // As the monitor saves it from Teams' cache: chats, people with user IDs, my ID.
  const ME_GUID = '11111111-1111-1111-1111-111111111111', DANA_GUID = '22222222-2222-2222-2222-222222222222';
  const DANA_DM = `19:${ME_GUID}_${DANA_GUID}@unq.gbl.spaces`, DANA_ID = '8:orgid:' + DANA_GUID;
  saveChatList({ me: '8:orgid:' + ME_GUID,
    chats: [{ name: 'Standup', threadId: '19:meeting_x@thread.v2' }, { name: 'Dana Cohen', threadId: DANA_DM }], people: [{ id: '8:orgid:alex', name: 'Alex Smith' }] });
  const mine = [{ id: 'later', name: 'Later', delaySeconds: 90, when: 'is_group && !contains("lunch")' },
    { id: 'dana', name: 'Dana', delaySeconds: 30, when: 'mentions("Dana Cohen")' }];
  assert.equal((await json('/api/policies', 'PUT', { policies: mine })).status, 200);
  assert.deepEqual((await loadConfig()).alerts.policies, [mine[0], { ...mine[1], people: { 'Dana Cohen': DANA_ID } }], 'a DM contact binds to their user ID');
  assert.equal((await json('/api/policies')).body.usingDefaults, false);
  const tried = (await json('/api/policies/try', 'POST', { policies: mine, sample: { chatId: '19:x@thread.v2', chatName: 'Project X', text: 'review please' } })).body;
  assert.deepEqual(tried, { ok: true, matched: [{ id: 'later', name: 'Later', delaySeconds: 90 }], delaySeconds: 90 });
  assert.equal((await json('/api/policies/try', 'POST', { policies: mine, sample: { chatId: '19:x@thread.v2', chatName: 'Project X', text: 'lunch?' } })).body.delaySeconds, null);
  // The sample's mentions box: "me" and other people's names; a name not in the people list is just a label.
  assert.equal((await json('/api/policies/try', 'POST', { policies: mine, sample: { chatName: 'Alex', text: 'lunch?', mentions: 'me, Dana Cohen' } })).body.delaySeconds, 30);
  assert.equal((await json('/api/policies/try', 'POST', { policies: mine, sample: { chatName: 'Alex', text: 'lunch?', mentions: 'Dana' } })).body.delaySeconds, null);
  assert.equal((await json('/api/policies/try', 'POST', { policies: [{ id: 'm', name: 'M', delaySeconds: 0, when: 'mentions(me)' }], sample: { text: 'hi', mentions: 'me' } })).body.delaySeconds, 0);
  assert.equal((await json('/api/policies/try', 'POST', { policies: 'nope', sample: {} })).status, 400);

  // The chat list comes from the monitor, which reloads it on its own; the overview says when it last changed.
  const chats = (await json('/api/chats')).body;
  assert.deepEqual({ ...chats, loadedAt: typeof chats.loadedAt }, { loadedAt: 'string',
    chats: [{ id: DANA_DM, name: 'Dana Cohen', kind: 'dm' }], otherChats: [{ id: '19:meeting_x@thread.v2', name: 'Standup', kind: 'meeting' }],
    people: [{ id: DANA_ID, name: 'Dana Cohen' }, { id: '8:orgid:alex', name: 'Alex Smith' }] }, 'DM contacts first, then people from Teams\' cache; my own ID stays on the PC');
  assert.equal(typeof (await json('/api/overview')).body.chatListChangedAt, 'number');
  assert.equal((await json('/api/overview')).body.chatListReloadMinutes, 5, 'reloaded every 5 minutes by default');
  assert.equal((await json('/api/chats/refresh', 'POST')).status, 404, 'no manual reload');

  // The status schedule: add, list, refuse what can't be done, cancel.
  const at = new Date(Date.now() + 3600_000).toISOString(), until = new Date(Date.now() + 7200_000).toISOString();
  const added = await json('/api/status-schedule', 'POST', { at, status: 'busy', until });
  assert.equal(added.status, 200);
  const schedule = (await json('/api/status-schedule')).body;
  assert.deepEqual(schedule.entries.map(e => [e.at, e.status, e.until, e.state]), [[at, 'busy', until, 'pending']]);
  assert.equal(schedule.statuses.dnd, 'Do not disturb');
  assert.equal((await json('/api/status-schedule', 'POST', { at, status: 'sleeping' })).status, 400);
  assert.equal((await json('/api/status-schedule', 'POST', { at: new Date(Date.now() - 3600_000).toISOString(), status: 'busy' })).status, 400, 'a time that passed');
  assert.equal((await json(`/api/status-schedule/${added.body.entry.id}`, 'DELETE')).status, 200);
  assert.equal((await json(`/api/status-schedule/${added.body.entry.id}`, 'DELETE')).status, 404);
  assert.deepEqual((await json('/api/status-schedule')).body.entries, []);

  assert.equal((await json('/api/unknown')).status, 404);
  console.log('GUI: auth, overview, newest-first events, FID registration ordering, control sync, settings, alert ingress, test alert, policies, chat list and status schedule passed.');
} finally { await close(); }
