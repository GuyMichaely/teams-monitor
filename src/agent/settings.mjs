// Agent settings (config `agent:`), with the defaults the design rounds chose.
// The mode switch (policies or agent, the permission set, dry run) is on the Main
// tab; the numbers are on the Setup tab.

import { DEFAULT_SET, validateSets } from './catalog.mjs';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const DEFAULTS = {
  mode: 'policies',
  permissionSet: DEFAULT_SET,
  dryRun: false,
  model: null,           // the account's default model
  effort: null,          // the model's default effort
  earlierMessages: 10,   // per chat, marked as already seen (round 1)
  approvalTimeoutMinutes: 15,
  // Stuck detection (round 1): a tool may run this long before a nudge, a steer, a stop;
  // waiting for the API or nothing happening stops after these minutes.
  toolNudgeMinutes: 5,
  toolSteerMinutes: 10,
  toolStopMinutes: 15,
  apiStopMinutes: 15,
  idleStopMinutes: 15,
  // Round 4: optionally leave part of the 5-hour window for the user's own Claude use.
  usageCapEnabled: false,
  usageCapPercent: 80,
};

/** Settings with defaults filled in. */
export function agentSettings(config) {
  const value = { ...DEFAULTS, ...(config?.agent || {}) };
  return value;
}

const RANGES = {
  earlierMessages: [0, 50],
  approvalTimeoutMinutes: [1, 1440],
  toolNudgeMinutes: [1, 240],
  toolSteerMinutes: [1, 240],
  toolStopMinutes: [1, 240],
  apiStopMinutes: [1, 240],
  idleStopMinutes: [1, 240],
  usageCapPercent: [1, 100],
};

export function validateAgent(agent) {
  if (agent === undefined) return;
  if (!agent || typeof agent !== 'object' || Array.isArray(agent)) throw new Error('agent must be a mapping');
  if (agent.mode !== undefined && !['policies', 'agent'].includes(agent.mode)) throw new Error('agent.mode must be policies or agent');
  if (agent.permissionSet !== undefined && typeof agent.permissionSet !== 'string') throw new Error('agent.permissionSet must be a set id');
  for (const key of ['dryRun', 'usageCapEnabled']) if (agent[key] !== undefined && typeof agent[key] !== 'boolean') throw new Error(`agent.${key} must be true or false`);
  if (agent.model !== undefined && agent.model !== null && (typeof agent.model !== 'string' || !/^[\w.:-]{1,80}$/.test(agent.model))) throw new Error('agent.model must be a model name');
  if (agent.effort !== undefined && agent.effort !== null && !EFFORTS.includes(agent.effort)) throw new Error(`agent.effort must be one of ${EFFORTS.join(', ')}`);
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const value = agent[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) throw new Error(`agent.${key} must be a whole number from ${min} to ${max}`);
  }
  if (agent.permissionSets !== undefined) validateSets(agent.permissionSets);
}

// Only these keys may be changed from the dashboard's settings form.
export const SETTING_KEYS = ['model', 'effort', ...Object.keys(RANGES), 'usageCapEnabled'];
