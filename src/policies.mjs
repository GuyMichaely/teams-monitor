// Alert policies (config alerts.policies). Each policy has a name, a delay and a
// condition written in the policy language (policy-lang.mjs), e.g.
//   chat("Release Team") and not contains("no action needed")
// A message alerts when any enabled policy is true for it, once, after the
// shortest delay among those policies. There is no specificity ranking:
// exceptions are written with "not" instead. See AGENTS.md for the decisions.
//
// chat("Name") is matched by Teams' chat ID: saving binds each name to the chat
// with that name (policy.chats), so a renamed chat keeps matching and the
// dashboard shows its new name.

import { chatKind, normalize } from './rules.mjs';
import { compile, evaluate, PolicySyntaxError, quote, renameChats } from './policy-lang.mjs';

export const MAX_DELAY_SECONDS = 86_400;
const MAX_POLICIES = 100, MAX_BINDINGS = 200;

// Used until the user saves their own list: the alerts the MVP had hardcoded.
export const DEFAULT_POLICIES = [
  { id: 'dms', name: 'Direct messages', enabled: true, delaySeconds: 0, when: 'is_dm' },
  { id: 'mentions', name: 'Mentions of me', enabled: true, delaySeconds: 0, when: 'mentions(me)' },
  { id: 'name', name: 'My name', enabled: true, delaySeconds: 0, when: 'contains("guy")' },
];

export const policiesOf = config => config?.alerts?.policies ?? DEFAULT_POLICIES;

// Config is reloaded every poll; compile each distinct condition once.
const compiled = new Map();
export function compileCondition(text) {
  let result = compiled.get(text);
  if (!result) {
    result = compile(text);
    if (compiled.size > 500) compiled.clear();
    compiled.set(text, result);
  }
  return result;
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
    if (typeof policy.when !== 'string') throw new Error(`${label} (${policy.name}): the condition must be text, e.g. contains("deploy")`);
    try { compileCondition(policy.when); }
    catch (error) { throw new Error(`${label} (${policy.name}): ${error instanceof PolicySyntaxError ? error.where + ': ' : ''}${error.message}`); }
    const chats = policy.chats;
    if (chats !== undefined && (!chats || typeof chats !== 'object' || Array.isArray(chats) || Object.keys(chats).length > MAX_BINDINGS
      || Object.values(chats).some(id => typeof id !== 'string' || !id)))
      throw new Error(`${label}: chats must map chat names to Teams chat IDs`);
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
  const mentions = Array.isArray(message?.mentions) ? message.mentions.map(normalize).filter(Boolean) : [];
  return { chat: String(chat ?? ''), threadId: threadId || null, kind, text: String(message?.text ?? ''), mentions,
    mentionsMe: me.some(name => mentions.includes(normalize(name))) };
}

/** Enabled policies that match, and the delay to alert with (null: no alert). */
export function matchPolicies(policies, facts) {
  const matched = policies.filter(policy => policy.enabled !== false && evaluate(compileCondition(policy.when).ast, facts, policy.chats || {}))
    .map(({ id, name, delaySeconds }) => ({ id, name, delaySeconds }));
  return { matched, delaySeconds: matched.length ? Math.min(...matched.map(policy => policy.delaySeconds)) : null };
}

// Before November 27, 2026 conditions were saved as trees ({ type: 'and', of: [...] }).
// Loading converts them to text; the next save stores the text.
function treeToText(node, bindings) {
  const group = child => ['and', 'or', 'xor'].includes(child.type) && child.of.length > 1 ? `(${treeToText(child, bindings)})` : treeToText(child, bindings);
  switch (node?.type) {
    case 'and': return node.of.map(group).join(' and ');
    case 'or': return node.of.map(group).join(' or ');
    case 'not': return `not ${group(node.of[0])}`;
    case 'xor': // "exactly one of"
      return node.of.length === 2 ? `${group(node.of[0])} != ${group(node.of[1])}`
        : node.of.map((_, i) => `(${node.of.map((child, j) => (i === j ? '' : 'not ') + group(child)).join(' and ')})`).join(' or ');
    case 'any': return 'True';
    case 'dm': return 'is_dm';
    case 'group': return 'is_group';
    case 'mentionsMe': return 'mentions(me)';
    case 'contains': return `contains(${quote(node.value)})`;
    case 'regex': return `regex(${quote(node.value)})`;
    case 'chats':
      for (const chat of node.chats) if (chat.id) bindings[chat.name] = chat.id;
      return `chat(${node.chats.map(chat => quote(chat.name)).join(', ')})`;
    default: return 'False';
  }
}
export function upgradeOldConditions(config) {
  for (const policy of config?.alerts?.policies || []) {
    if (!policy || typeof policy.when !== 'object' || policy.when === null) continue;
    const bindings = { ...policy.chats };
    policy.when = treeToText(policy.when, bindings);
    if (Object.keys(bindings).length) policy.chats = bindings;
  }
  return config;
}

/**
 * Bind each chat("Name") to a Teams chat ID before saving. A name that matches
 * exactly one chat in the list is bound to it; otherwise an earlier binding is
 * kept, and a name with none is matched by name (all chats with that name).
 */
export function bindChats(policies, chatList) {
  const chats = chatList?.chats || [];
  return policies.map(policy => {
    const previous = policy.chats || {}, bindings = {};
    for (const name of new Set(compileCondition(policy.when).chats)) {
      const found = chats.filter(chat => normalize(chat.name) === normalize(name));
      if (found.length === 1) bindings[name] = found[0].id;
      else if (previous[name] && (!found.length || found.some(chat => chat.id === previous[name]))) bindings[name] = previous[name];
    }
    const { chats: _, ...rest } = policy;
    return Object.keys(bindings).length ? { ...rest, chats: bindings } : rest;
  });
}

/** Show bound chats under their current Teams names (the saved text is updated on the next save). */
export function withCurrentChatNames(policies, chatList) {
  const names = new Map((chatList?.chats || []).map(chat => [chat.id, chat.name]));
  return policies.map(policy => {
    const renames = new Map(Object.entries(policy.chats || {}).filter(([name, id]) => names.has(id) && names.get(id) !== name).map(([name, id]) => [name, names.get(id)]));
    if (!renames.size) return policy;
    const chats = Object.fromEntries(Object.entries(policy.chats).map(([name, id]) => [renames.get(name) ?? name, id]));
    return { ...policy, when: renameChats(policy.when, renames), chats };
  });
}
