// The whole alert policy. Hardcoded on purpose: alert on DMs, real @mentions of
// me, and messages containing my name. Everything else is logged and ignored.

const NAME_PATTERN = /\bguy\b/i;

export const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/^@\s*/, '');

// Teams' own chat thread IDs (read from the rail row) say what kind of chat it is:
//   19:<user>_<user>@unq.gbl.spaces  one-on-one
//   19:<id>@thread.v2                group, channel or meeting
//   48:notes                         self-chat
export function chatKind(threadId) {
  const id = String(threadId || '');
  if (/@unq\.gbl\.spaces$/i.test(id)) return 'dm';
  if (/^48:/.test(id)) return 'self';
  if (/@thread\.(v2|tacv2|skype)$/i.test(id)) return 'group';
  return 'unknown';
}

export function isSelf(author, me = []) {
  const name = normalize(author);
  return !name || name === 'you' || me.some(value => normalize(value) === name);
}

/**
 * Why a message should alert, as a list of 'dm' | 'mention' | 'name'.
 * Empty means ignore. My own messages never alert, except in the self-chat,
 * which is the manual test harness.
 */
export function alertReasons({ chat, kind, message, me = [] }) {
  if (kind !== 'self' && isSelf(message?.author, me)) return [];
  const reasons = [];
  // Without a readable thread ID, fall back to the old "chat is named after the author" guess.
  if (kind === 'dm' || (kind === 'unknown' && normalize(chat) && normalize(chat) === normalize(message?.author))) reasons.push('dm');
  const mentions = Array.isArray(message?.mentions) ? message.mentions.map(normalize) : [];
  if (me.some(name => mentions.includes(normalize(name)))) reasons.push('mention');
  if (NAME_PATTERN.test(String(message?.text ?? ''))) reasons.push('name');
  return reasons;
}
