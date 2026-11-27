// Alert policies (config alerts.policies). Each policy is a boolean expression
// over chat and text predicates, plus a delay. A message alerts when any enabled
// policy is true for it, once, after the shortest delay among those policies.
// There is no specificity ranking: exceptions are written with "not" inside the
// expression instead. See AGENTS.md for the user's decision.

import { chatKind, normalize } from './rules.mjs';

export const MAX_DELAY_SECONDS = 86_400;
const MAX_DEPTH = 8, MAX_CHILDREN = 50, MAX_TEXT = 500, MAX_POLICIES = 100;

export const GROUPS = ['and', 'or', 'xor', 'not'];
export const LEAVES = ['any', 'dm', 'group', 'chats', 'mentionsMe', 'contains', 'regex'];

// Used until the user saves their own list: the alerts the MVP had hardcoded.
export const DEFAULT_POLICIES = [
  { id: 'dms', name: 'Direct messages', enabled: true, delaySeconds: 0, when: { type: 'dm' } },
  { id: 'mentions', name: 'Mentions of me', enabled: true, delaySeconds: 0, when: { type: 'mentionsMe' } },
  { id: 'name', name: 'My name', enabled: true, delaySeconds: 0, when: { type: 'contains', value: 'guy' } },
];

export const policiesOf = config => config?.alerts?.policies ?? DEFAULT_POLICIES;

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole word or phrase, any case: "guy" matches "@Guy," but not "guys".
const wordPattern = value => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegex(value.trim())}($|[^\\p{L}\\p{N}_])`, 'iu');

function validateNode(node, path, depth) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${path} must be a condition`);
  if (depth > MAX_DEPTH) throw new Error(`${path}: conditions are nested too deeply`);
  const { type } = node;
  if (GROUPS.includes(type)) {
    if (!Array.isArray(node.of) || !node.of.length) throw new Error(`${path}: "${type}" needs at least one condition`);
    if (type === 'not' && node.of.length !== 1) throw new Error(`${path}: "not" takes exactly one condition`);
    if (node.of.length > MAX_CHILDREN) throw new Error(`${path}: too many conditions`);
    node.of.forEach((child, index) => validateNode(child, `${path}.${type}[${index + 1}]`, depth + 1));
    return;
  }
  if (!LEAVES.includes(type)) throw new Error(`${path}: unknown condition type "${type}"`);
  if (type === 'chats') {
    if (!Array.isArray(node.chats) || !node.chats.length) throw new Error(`${path}: pick at least one chat`);
    for (const chat of node.chats)
      if (!chat || typeof chat.name !== 'string' || !chat.name.trim() || (chat.id != null && typeof chat.id !== 'string'))
        throw new Error(`${path}: each chat needs a name`);
  }
  if (type === 'contains' || type === 'regex') {
    if (typeof node.value !== 'string' || !node.value.trim()) throw new Error(`${path}: enter the ${type === 'regex' ? 'pattern' : 'text'} to match`);
    if (node.value.length > MAX_TEXT) throw new Error(`${path}: text is too long`);
    if (type === 'regex') {
      try { new RegExp(node.value, 'i'); } catch (error) { throw new Error(`${path}: invalid regex: ${error.message}`); }
    }
  }
}

export function validatePolicies(policies) {
  if (!Array.isArray(policies)) throw new Error('alerts.policies must be a list');
  if (policies.length > MAX_POLICIES) throw new Error('too many policies');
  const ids = new Set();
  policies.forEach((policy, index) => {
    const label = `Policy ${index + 1}`;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error(`${label} must be a mapping`);
    if (typeof policy.id !== 'string' || !policy.id || ids.has(policy.id)) throw new Error(`${label} needs a unique id`);
    ids.add(policy.id);
    if (typeof policy.name !== 'string' || !policy.name.trim()) throw new Error(`${label} needs a name`);
    if (policy.enabled !== undefined && typeof policy.enabled !== 'boolean') throw new Error(`${label}: enabled must be true or false`);
    if (!Number.isInteger(policy.delaySeconds) || policy.delaySeconds < 0 || policy.delaySeconds > MAX_DELAY_SECONDS)
      throw new Error(`${label}: delay must be a whole number of seconds from 0 to ${MAX_DELAY_SECONDS}`);
    validateNode(policy.when, `${label} (${policy.name})`, 1);
  });
  return policies;
}

/**
 * What a policy sees of a message. kind is 'dm' | 'group' | 'self' | 'unknown';
 * an unknown thread ID falls back to "chat is named after the author" for DMs.
 */
export function messageFacts({ chat, threadId, message, me = [] }) {
  let kind = chatKind(threadId);
  if (kind === 'unknown' && normalize(chat) && normalize(chat) === normalize(message?.author)) kind = 'dm';
  const mentions = Array.isArray(message?.mentions) ? message.mentions.map(normalize) : [];
  return { chat: String(chat ?? ''), threadId: threadId || null, kind, text: String(message?.text ?? ''),
    mentionsMe: me.some(name => mentions.includes(normalize(name))) };
}

export function evaluate(node, facts) {
  switch (node.type) {
    case 'and': return node.of.every(child => evaluate(child, facts));
    case 'or': return node.of.some(child => evaluate(child, facts));
    // "Exactly one of": the usual XOR for two conditions, and the intuitive reading for more.
    case 'xor': return node.of.filter(child => evaluate(child, facts)).length === 1;
    case 'not': return !evaluate(node.of[0], facts);
    case 'any': return true;
    case 'dm': return facts.kind === 'dm';
    case 'group': return facts.kind === 'group';
    case 'chats': return node.chats.some(chat => chat.id && facts.threadId ? chat.id === facts.threadId : normalize(chat.name) === normalize(facts.chat));
    case 'mentionsMe': return facts.mentionsMe;
    case 'contains': return wordPattern(node.value).test(facts.text);
    case 'regex': return new RegExp(node.value, 'i').test(facts.text);
    default: return false;
  }
}

/** Enabled policies that match, and the delay to alert with (null: no alert). */
export function matchPolicies(policies, facts) {
  const matched = policies.filter(policy => policy.enabled !== false && evaluate(policy.when, facts))
    .map(({ id, name, delaySeconds }) => ({ id, name, delaySeconds }));
  return { matched, delaySeconds: matched.length ? Math.min(...matched.map(policy => policy.delaySeconds)) : null };
}
