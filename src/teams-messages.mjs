// What the monitor reads from Teams' chat service (teams-api.mjs), as plain data:
// which chats have unread messages, and each message as the policies see it.
//
// A chat's record in the chat list (GET /v1/users/ME/conversations, recorded December
// 7, 2026) has its newest message (lastMessage) and how far I have read
// (properties.consumptionhorizon, "<last read message ID>;<when>;<client message ID>").
// Message IDs are arrival times in milliseconds, so "unread" is just newest > read.

import { escapeHtml, htmlToText, rawFields } from './agent/format.mjs';
import { chatKind } from './rules.mjs';

// Chats the monitor watches: one-on-one, group and meeting chats, and team channels
// (user request, December 7, 2026; policies tell them apart with is_meeting and
// is_channel). The chat list has the channels Teams follows for me: a team's channels I
// never joined have no read state or newest message there, and Teams doesn't notify for
// them either. The self-chat and Teams' own feeds (48:notifications, ...) are left out.
export const isWatchedChat = id => /^19:[^@]+@(thread\.(v2|tacv2|skype)|unq\.gbl\.spaces)$/.test(id || '');

// A channel as Teams' activity feed names it: "Team > Channel". A team's first channel
// (General) is the team's own thread, named only after the team.
export const channelName = (team, channel) => [team, channel].filter(Boolean).join(' > ');

// My activity feed: Teams' list behind the Activity bell (reactions, mentions, replies,
// calendar), a chat of its own. Reactions to my messages come from here (agent mode).
export const FEED = '48:notifications';

/**
 * The message a feed entry says got a reaction from someone else: { chatId, messageId,
 * by: { id, name } } (by: the latest to react), or null for any other entry. Recorded December 8, 2026: an entry's
 * properties.activity is { activityType: "reactionInChat", sourceThreadId,
 * sourceMessageId, ... }. Teams keeps one entry per message for all its reactions and
 * updates it in place (same ID, newer version), so the entry says which message, and
 * the message itself (reactionsOf) says who reacted with what, and when.
 */
export function feedReaction(raw) {
  let activity = raw?.properties?.activity;
  if (typeof activity === 'string') { try { activity = JSON.parse(activity); } catch { return null; } }
  if (activity?.activityType !== 'reactionInChat' || !isWatchedChat(activity.sourceThreadId) || !activity.sourceMessageId) return null;
  return { chatId: activity.sourceThreadId, messageId: String(activity.sourceMessageId),
    by: { id: activity.sourceUserId || null, name: activity.sourceUserImDisplayName || null } };
}

/** A message's reactions as [{ key, by, time }] (by: Teams user ID, time: ms); removed ones aren't listed. */
export function reactionsOf(raw) {
  return rawFields(raw).emotions.flatMap(e => e?.key && Array.isArray(e.users)
    ? e.users.filter(u => u?.mri).map(u => ({ key: e.key, by: u.mri, time: Number(u.time) || 0 })) : []);
}

// Calls, recordings and member changes: nobody wrote them.
const NOT_WRITTEN = /^(ThreadActivity|Event)\/|^RichText\/Media_Call/;

const userId = from => String(from || '').split('/').pop() || null;
const number = value => Number(String(value ?? '').split(';')[0]) || 0;

/** A chat-list record as { threadId, topic, latestId, latestTime, latestFrom, latestAuthor, readUpTo }. */
export function chatState(conversation) {
  const last = conversation.lastMessage || {}, props = conversation.threadProperties || {};
  const topic = String(props.topic || '').trim();
  return {
    threadId: conversation.id,
    // Another channel's team is only named in the team's own thread (props.spaceId), so the chat list names it.
    topic: (props.threadType === 'space' ? channelName(String(props.spaceThreadTopic || '').trim(), 'General') : topic) || null,
    latestId: number(last.id),
    latestTime: last.originalarrivaltime ? new Date(last.originalarrivaltime).toISOString() : null,
    latestFrom: userId(last.from),
    latestAuthor: last.imdisplayname || last.fromDisplayNameInToken || null,
    readUpTo: number(conversation.properties?.consumptionhorizon),
  };
}

/**
 * A chat's name (chatState), given the name the dashboard's list saved for it (or Teams'
 * cache has), or null when neither knows it. A named group or meeting chat goes by its
 * current topic, since it may have been renamed after the list was saved; one-on-ones,
 * unnamed groups and channels ("Team > Channel") have no usable topic, so they go by the list.
 */
export function chatName(chat, saved) {
  const current = ['group', 'meeting'].includes(chatKind(chat.threadId)) && chat.topic;
  return current || saved || chat.topic || null;
}

/**
 * Watched chats (chatState), newest first, each marked unread when its newest message is
 * unread and not mine. A chat I read before the poll (in any Teams) is not unread, so
 * it is left alone.
 */
export function watchedChats(conversations, me = null) {
  return (conversations || []).filter(c => isWatchedChat(c?.id)).map(chatState)
    .map(chat => ({ ...chat, unread: chat.latestId > chat.readUpTo && (!me || chat.latestFrom !== me) }))
    .sort((a, b) => b.latestId - a.latestId);
}
export const unreadChats = (conversations, me = null) => watchedChats(conversations, me).filter(chat => chat.unread);

// A card's visible text: its text blocks, facts and choices, not its buttons.
function cardText(content) {
  const b64 = /<Swift b64="([^"]+)"/i.exec(String(content || ''))?.[1];
  let swift = null;
  try { swift = JSON.parse(Buffer.from(b64 || '', 'base64').toString('utf8')); } catch {}
  const lines = [];
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string' && node.text.trim()) lines.push(node.text.trim());
    for (const fact of Array.isArray(node.facts) ? node.facts : []) lines.push([fact?.title, fact?.value].filter(Boolean).join(' '));
    for (const choice of Array.isArray(node.choices) ? node.choices : []) if (choice?.title) lines.push('- ' + choice.title);
    for (const [key, value] of Object.entries(node)) if (!['actions', 'selectAction', 'choices', 'facts', 'data'].includes(key) && typeof value === 'object') walk(value);
  };
  walk((swift?.attachments || []).map(attachment => attachment?.content));
  const title = /<Title>([\s\S]*?)<\/Title>/i.exec(String(content || ''))?.[1]?.trim();
  return lines.join('\n') || swift?.summary || title || '[card]';
}

/**
 * A chat-service message as the policies see it: { id, author, authorId, time, text,
 * mentions: [{ id, name, type }] }, or null for one nobody wrote (a call, a member
 * change) or a deleted one. Mentions read "@Name" in the text, a name Teams splits per
 * word reads as one; each file is a line "Attachment: <name>".
 */
export function monitorMessage(raw) {
  const f = rawFields(raw);
  if (f.deleted || NOT_WRITTEN.test(f.type)) return null;
  let text, mentions = [];
  if (f.type === 'RichText/Media_Card') text = cardText(f.content);
  else {
    const read = htmlToText(f.type === 'Text' ? escapeHtml(f.content).replace(/\n/g, '<br>') : f.content, f.mentions);
    text = read.text.replace(/<@[^<>|]+\|([^<>]*)>/g, (_, name) => '@' + name);
    const typeOf = id => f.mentions.find(entry => (entry?.mri || entry?.userId) === id)?.mentionType || null;
    mentions = read.mentions.map(m => ({ id: m.id, name: m.name, type: typeOf(m.id) }));
  }
  const files = f.files.map(file => file?.fileName || file?.title).filter(Boolean);
  return { id: f.id, author: f.fromName || f.from || '', authorId: f.from, time: f.time,
    text: [text, ...files.map(name => `Attachment: ${name}`)].filter(Boolean).join('\n'), mentions };
}
