import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConfig, saveConfig } from '../src/context.mjs';
import { startGui } from '../src/gui-server.mjs';
import { logEvent } from '../src/state.mjs';
import { FCM_REGISTRATION_FILE } from '../src/fcm-registration.mjs';
import { DASHBOARD_PAGE } from '../src/dashboard-page.mjs';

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
  assert.equal((await fetch(base + '/api/overview')).status, 401);
  assert.equal((await fetch(base + '/api/events', { headers: { Authorization: 'Bearer nope' } })).status, 401);

  const overview = (await json('/api/overview')).body;
  assert.equal(overview.orchestrator.running, false);
  assert.deepEqual(overview.names, ['Guy Michaely']);
  assert.equal(overview.delivery.primaryTransport, 'fcm');
  assert.equal(overview.delivery.fallbackTransport, 'websocket');
  assert.equal(overview.delivery.phonesConnected, 0);
  assert.equal(overview.delivery.fcmConfigured, false);

  logEvent({ kind: 'message', chat: 'Alex', text: 'first', reasons: [] });
  logEvent({ kind: 'error', error: 'second' });
  const events = (await json('/api/events?limit=10')).body;
  assert.deepEqual(events.map(e => e.text || e.error), ['second', 'first'], 'newest first');

  // Phone registration and the control sync the installed app polls.
  assert.equal((await json('/api/fcm/register', 'POST', { fid: 'short' })).status, 400);
  assert.equal((await json('/api/fcm/register', 'POST', { fid: 'fid-current-123', observedAt: '2026-11-10T10:00:00Z' })).body.registered, true);
  await json('/api/fcm/register', 'POST', { fid: 'fid-older-456', observedAt: '2026-11-09T10:00:00Z' });
  assert.equal(JSON.parse(await readFile(FCM_REGISTRATION_FILE, 'utf8')).value, 'fid-current-123', 'an older upload never replaces a newer FID');
  const sync = (await json('/api/control/sync', 'POST', { fid: 'fid-newest-789', registrationUpdatedAt: '2026-11-11T10:00:00Z' })).body;
  assert.equal(sync.primaryTransport, 'fcm');
  assert.equal(sync.websocketWanted, false);
  assert.equal(sync.fcm.registrationStatus, 'synced');
  assert.deepEqual(sync.controlWorker, { enabled: false, url: '' }, 'old app builds switch off the Worker mirror');
  assert.equal(JSON.parse(await readFile(FCM_REGISTRATION_FILE, 'utf8')).value, 'fid-newest-789');

  // Settings.
  assert.equal((await json('/api/config/alerts', 'PUT', { transport: 'carrier-pigeon' })).status, 400);
  assert.equal((await json('/api/config/alerts', 'PUT', { transport: 'websocket' })).body.websocketWanted, true);
  assert.equal((await loadConfig()).alerts.transport, 'websocket');
  assert.equal((await json('/api/config/poll-interval', 'PUT', { pollIntervalMs: 10 })).status, 400);
  assert.equal((await json('/api/config/poll-interval', 'PUT', { pollIntervalMs: 7000 })).status, 200);
  assert.equal((await loadConfig()).pollIntervalMs, 7000);

  // Alert ingress validation and the dashboard's test button (no phone, no FCM here).
  assert.equal((await json('/api/alerts', 'POST', { kind: 'nope' })).status, 400);
  assert.equal((await json('/api/alerts', 'POST', { kind: 'alert', alertId: 'a1', chat: 'c', author: 'a', text: 't' })).body.delivered, 0);
  const test = (await json('/api/test-alert', 'POST')).body;
  assert.equal(test.delivered, null);
  assert.deepEqual(test.attempts.map(a => a.transport), ['websocket', 'fcm']);

  assert.equal((await json('/api/unknown')).status, 404);
  console.log('GUI: auth, overview, newest-first events, FID registration ordering, control sync, settings, alert ingress and test alert passed.');
} finally { await close(); }
