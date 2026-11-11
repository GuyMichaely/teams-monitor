import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { sendAlert, deliveryPolicy } from '../src/alerts.mjs';
import { loadConfig, saveConfig } from '../src/context.mjs';
import { startGui } from '../src/gui-server.mjs';

const alert = { chat: 'Alex Smith', author: 'Alex Smith', text: 'x'.repeat(500), time: '2026-11-10T12:00:00.000Z' };
const fake = (log, outcomes) => Object.fromEntries(['fcm', 'websocket'].map(name => [name, async payload => {
  log.push([name, payload.alertId]);
  if (outcomes[name] !== true) throw Error(outcomes[name]);
  return {};
}]));

{ // Preferred transport works: no second attempt.
  const log = [];
  const result = await sendAlert(alert, { alerts: { transport: 'fcm' } }, fake(log, { fcm: true, websocket: true }));
  assert.equal(result.delivered, 'fcm');
  assert.deepEqual(log.map(([name]) => name), ['fcm']);
}
{ // Preferred fails: the other carries the same alertId.
  const log = [];
  const result = await sendAlert(alert, { alerts: { transport: 'websocket' } }, fake(log, { websocket: 'no phone', fcm: true }));
  assert.equal(result.delivered, 'fcm');
  assert.deepEqual(log.map(([name]) => name), ['websocket', 'fcm']);
  assert.equal(log[0][1], log[1][1], 'both attempts share one alertId so the phone rings once');
  assert.equal(result.attempts[0].error, 'no phone');
}
{ // Both fail: reported, not thrown.
  const log = [];
  const result = await sendAlert(alert, { alerts: { transport: 'fcm' } }, fake(log, { fcm: 'down', websocket: 'down too' }));
  assert.equal(result.delivered, null);
  assert.deepEqual(result.attempts.map(a => [a.transport, a.ok]), [['fcm', false], ['websocket', false]]);
}
{ // Payload shape the Android app parses.
  let seen;
  await sendAlert(alert, { alerts: { transport: 'fcm' } }, { fcm: async payload => { seen = payload; return {}; } });
  assert.equal(seen.kind, 'alert');
  assert.equal(seen.text.length, 200, 'text is flattened and truncated');
  assert.equal(seen.primaryTransport, 'fcm');
  assert.equal(seen.websocketWanted, 'false');
}
assert.deepEqual(deliveryPolicy({ alerts: { transport: 'websocket' } }), { primaryTransport: 'websocket', fallbackTransport: 'fcm', websocketWanted: true });
await assert.rejects(async () => sendAlert(alert, { alerts: { transport: 'pigeon' } }), /unknown alerts.transport/);

// Real transports end to end: FCM unconfigured here, WebSocket through the GUI hub.
const config = await loadConfig();
config.alerts.transport = 'websocket';
config.gui = { host: '127.0.0.1', port: 18151, authTokenEnv: 'DELIVERY_TEST_TOKEN' };
await saveConfig(config);
process.env.DELIVERY_TEST_TOKEN = 'delivery-token';
const gui = startGui(config);
try {
  if (!gui.server.listening) await new Promise(resolve => gui.server.once('listening', resolve));
  const none = await sendAlert(alert, config);
  assert.equal(none.delivered, null);
  assert.match(none.attempts[0].error, /no phone is connected/);
  assert.match(none.attempts[1].error, /FCM is not configured/);

  const received = [];
  const phone = new WebSocket('ws://127.0.0.1:18151/ws/alerts?access_token=delivery-token');
  phone.onmessage = event => received.push(JSON.parse(event.data));
  await new Promise((resolve, reject) => { phone.onopen = resolve; phone.onerror = reject; });
  const deadline = Date.now() + 3000;
  while (!received.some(m => m.kind === 'control') && Date.now() < deadline) await Bun.sleep(10);
  assert.deepEqual(received.find(m => m.kind === 'control').actions, ['set_primary_websocket', 'start_ws']);

  const sent = await sendAlert(alert, config);
  assert.equal(sent.delivered, 'websocket');
  while (!received.some(m => m.kind === 'alert') && Date.now() < deadline) await Bun.sleep(10);
  const delivered = received.find(m => m.kind === 'alert');
  assert.equal(delivered.alertId, sent.alertId);
  assert.equal(delivered.author, 'Alex Smith');
  phone.close();

  const rejected = new WebSocket('ws://127.0.0.1:18151/ws/alerts?access_token=wrong');
  await new Promise(resolve => { rejected.onerror = resolve; rejected.onclose = resolve; });
  assert.notEqual(rejected.readyState, WebSocket.OPEN);
} finally { await gui.close(); }

console.log('Delivery: preferred-then-other order, shared alertId, failure reporting, payload shape and live WebSocket hub passed.');
