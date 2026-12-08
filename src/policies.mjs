// Alert policies (config alerts.policies). Each policy has a name, a delay and a
// condition written in the policy language (policy-lang.mjs), e.g.
//   chat("Release Team") && !contains("no action needed")
// A message alerts when any enabled policy is true for it, once, after the
// shortest delay among those policies. There is no specificity ranking:
// exceptions are written with "not" instead. See AGENTS.md for the decisions.
//
// chat("Name") is matched by Teams' chat ID: saving binds each name to the chat
// with that name (policy.chats), so a renamed chat keeps matching and the
// dashboard shows its new name. mentions("Name") is matched by Teams' user ID
// (policy.people), as Teams does: "@Dana" shortened from Dana Cohen is still her.

import { chatKind, normalize } from './rules.mjs';
import { compile, evaluate, PolicySyntaxError, renameChats } from './policy-lang.mjs';

export const MAX_DELAY_SECONDS = 86_400;
const MAX_POLICIES = 100, MAX_BINDINGS = 200;

// Used until the user saves their own list: the alerts that were hardcoded before policies.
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
    const idMap = value => value === undefined || (value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length <= MAX_BINDINGS && Object.values(value).every(id => typeof id === 'string' && id));
    if (!idMap(policy.chats)) throw new Error(`${label}: chats must map chat names to Teams chat IDs`);
    if (!idMap(policy.people)) throw new Error(`${label}: people must map names to Teams user IDs`);
  });
  return policies;
}

/**
 * What a policy sees of a message. kind is 'dm' | 'group' | 'meeting' | 'channel' | 'self' | 'unknown';
 * an unknown thread ID falls back to "chat is named after the author" for DMs.
 * message.mentions is [{ id, name }] (teams.mjs). meId is my Teams user ID
 * (data/chats.json); my mention names (alerts.mentionNames) are matched by exact
 * label only for a mention without a user ID, or before my ID is known.
 */
export function messageFacts({ chat, threadId, message, me = [], meId = null }) {
  let kind = chatKind(threadId);
  if (kind === 'unknown' && normalize(chat) && normalize(chat) === normalize(message?.author)) kind = 'dm';
  const mentions = (Array.isArray(message?.mentions) ? message.mentions : [])
    .map(m => ({ id: m?.id || null, name: normalize(m?.name) })).filter(m => m.id || m.name);
  const myNames = me.map(normalize);
  return { chat: String(chat ?? ''), threadId: threadId || null, kind, text: String(message?.text ?? ''), mentions,
    mentionsMe: mentions.some(m => meId && m.id ? m.id === meId : myNames.includes(m.name)) };
}

/** Enabled policies that match, and the delay to alert with (null: no alert). */
export function matchPolicies(policies, facts) {
  const matched = policies.filter(policy => policy.enabled !== false && evaluate(compileCondition(policy.when).ast, facts, { chats: policy.chats, people: policy.people }))
    .map(({ id, name, delaySeconds }) => ({ id, name, delaySeconds }));
  return { matched, delaySeconds: matched.length ? Math.min(...matched.map(policy => policy.delaySeconds)) : null };
}

// A name that matches exactly one entry is bound to its ID; otherwise an earlier
// binding is kept while still valid, and a name with none is matched by name.
function bind(names, entries, previous = {}) {
  const bindings = {};
  for (const name of new Set(names)) {
    const found = entries.filter(entry => normalize(entry.name) === normalize(name));
    if (found.length === 1) bindings[name] = found[0].id;
    else if (previous[name] && (!found.length || found.some(entry => entry.id === previous[name]))) bindings[name] = previous[name];
  }
  return bindings;
}

/**
 * Before saving, bind each chat("Name") to a Teams chat ID (policy.chats) and each
 * mentions("Name") to a Teams user ID (policy.people), from data/chats.json.
 * An unbound chat matches by name; an unbound person only by the exact mention label.
 */
export function bindNames(policies, chatList) {
  const chats = [...(chatList?.chats || []), ...(chatList?.otherChats || [])], people = chatList?.people || [];
  return policies.map(policy => {
    const condition = compileCondition(policy.when);
    const { chats: _chats, people: _people, ...rest } = policy;
    const chatIds = bind(condition.chats, chats, policy.chats), personIds = bind(condition.people, people, policy.people);
    return { ...rest, ...(Object.keys(chatIds).length ? { chats: chatIds } : {}), ...(Object.keys(personIds).length ? { people: personIds } : {}) };
  });
}

/** Show bound chats under their current Teams names (the saved text is updated on the next save). */
export function withCurrentChatNames(policies, chatList) {
  const names = new Map([...(chatList?.chats || []), ...(chatList?.otherChats || [])].map(chat => [chat.id, chat.name]));
  return policies.map(policy => {
    const renames = new Map(Object.entries(policy.chats || {}).filter(([name, id]) => names.has(id) && names.get(id) !== name).map(([name, id]) => [name, names.get(id)]));
    if (!renames.size) return policy;
    const chats = Object.fromEntries(Object.entries(policy.chats).map(([name, id]) => [renames.get(name) ?? name, id]));
    return { ...policy, when: renameChats(policy.when, renames), chats };
  });
}
