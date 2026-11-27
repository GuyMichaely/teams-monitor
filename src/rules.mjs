// Facts about chats and authors that alert policies (policies.mjs) build on.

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

// My own messages never alert, whatever the policies say. Teams doesn't mark a chat
// unread for them, but when someone else's message does, the monitor reads the
// chat's recent tail, and that can include what I wrote since the last poll.
export function isSelf(author, me = []) {
  const name = normalize(author);
  return !name || name === 'you' || me.some(value => normalize(value) === name);
}
