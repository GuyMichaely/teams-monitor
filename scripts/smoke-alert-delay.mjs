import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { processChat } from '../src/orchestrator.mjs';
import { registerAction } from '../src/actions.mjs';
import { ACTIVITY_LOG } from '../src/state.mjs';
import { loadConfig, saveConfig } from '../src/context.mjs';
import { buildActivityGroups } from '../src/dashboard-activity.mjs';
import { PENDING_ALERTS_FILE, cancelOrphanedAlerts, cancelPendingAlerts, pendingAlertCount } from '../src/delayed-alerts.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rule = { id: 'direct', when: { type: 'direct_message' }, action: { type: 'alert_phone' } };
const config = delayMs => ({ alerts: { mentionNames: ['Guy'], delayMs }, replyPolicy: { mode: 'whitelist', entries: [] }, automation: { rules: [rule] } });
let alerts = [];
registerAction({ name: 'alert_phone', run: async args => { alerts.push(args); return { sent: true }; } });
const message = text => ({ author: 'Alex', text, time: new Date().toISOString() });
const handle = (cfg, text) => processChat({ chat: 'Alex', config: cfg, brain: { reviewPlan: async () => ({ changes: [], additions: [], reason: 'keep' }) },
  state: { chats: {} }, io: { readChat: async () => ({ messages: [message(text)] }), sendMessage: async () => 'sent' } });
const records = async () => (await readFile(ACTIVITY_LOG, 'utf8')).trim().split('\n').map(JSON.parse);
const phoneEffects = (all, text) => {
  const flowId = all.find(e => e.stage === 'message' && e.latest?.text === text).flowId;
  return { flowId, effects: all.filter(e => e.flowId === flowId && e.effect === 'phone_alert') };
};
const groupFor = (all, flowId) => buildActivityGroups([...all].reverse()).find(g => g.id === flowId);

// 0 keeps the old behaviour: sent during the poll.
await handle(config(0), 'now');
assert.equal(alerts.length, 1);

// A delay sends later, regardless of anything else, under the same trace.
alerts = [];
await handle(config(300), 'later');
assert.equal(alerts.length, 0, 'nothing sent during the poll');
assert.equal(pendingAlertCount(), 1);
assert(existsSync(PENDING_ALERTS_FILE));
let { flowId, effects } = phoneEffects(await records(), 'later');
assert.deepEqual(effects.map(e => e.status), ['scheduled']);
assert.equal(effects[0].delayMs, 300);
assert.deepEqual(groupFor(await records(), flowId).icons.map(i => i.symbol), ['⏳']);
await sleep(600);
assert.equal(alerts.length, 1);
assert.equal(alerts[0].text, 'later');
assert.equal(pendingAlertCount(), 0);
({ effects } = phoneEffects(await records(), 'later'));
assert.deepEqual(effects.map(e => e.status), ['scheduled', 'ok']);
assert.deepEqual(groupFor(await records(), flowId).icons.map(i => i.symbol), ['🚨']);

// Stopping the monitor before the alert is due cancels it, and says so.
alerts = [];
await handle(config(5000), 'stopped');
assert.equal(await cancelPendingAlerts('Monitor stopped before the alert was due'), 1);
await sleep(100);
assert.equal(alerts.length, 0);
assert(!existsSync(PENDING_ALERTS_FILE));
({ flowId, effects } = phoneEffects(await records(), 'stopped'));
assert.deepEqual(effects.map(e => e.status), ['scheduled', 'cancelled']);
const cancelled = groupFor(await records(), flowId);
assert.deepEqual(cancelled.icons.map(i => i.symbol), ['🚫']);
assert(!cancelled.outcomes.includes('ignore'), 'a cancelled alert is not shown as ignored');

// A killed monitor leaves its file behind; the next stop/start logs the cancellation.
writeFileSync(PENDING_ALERTS_FILE, JSON.stringify([{ id: 'x', flowId: 'killed-flow', flowStartedAt: new Date().toISOString(), chat: 'Dana', delayMs: 60000 }]));
assert.equal(await cancelOrphanedAlerts('Monitor stopped before the alert was due'), 1);
assert(!existsSync(PENDING_ALERTS_FILE));
assert((await records()).some(e => e.flowId === 'killed-flow' && e.status === 'cancelled'));
assert.equal(await cancelOrphanedAlerts('again'), 0);

// Config validation.
const live = await loadConfig();
for (const bad of [-1, 1.5, 3_600_001, '10']) await assert.rejects(saveConfig({ ...live, alerts: { ...live.alerts, delayMs: bad } }), /delayMs/);
await saveConfig({ ...live, alerts: { ...live.alerts, delayMs: 30000 } });
assert.equal((await loadConfig()).alerts.delayMs, 30000);
console.log('Alert delay: immediate at 0, delayed send under the same trace, cancellation on stop, orphan logging and validation passed.');
