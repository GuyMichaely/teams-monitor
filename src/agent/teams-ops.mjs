// What the agent can do in Teams (round 2's tool list), on top of Teams' cache
// (reads) and Teams' web services (writes, older history, server search, files).
// These functions do the work and the checks; permissions, approvals and dry run
// are the tool layer's (tools.mjs).

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { chatKind, normalize } from '../rules.mjs';
import { readChatList } from '../chat-list.mjs';
import { cacheQuery } from './teams-cache.mjs';
import { composeMessage, emojiKey, imagesOf, toAgentMessage } from './format.mjs';
import { HOME_DIR } from './paths.mjs';

const kindOf = chatKind;
const KIND_LABEL = { dm: 'one-on-one chat', group: 'group chat', meeting: 'meeting chat', channel: 'team channel', self: 'your notes (self-chat)', unknown: 'chat' };
export const chatLabel = kind => KIND_LABEL[kind] || 'chat';
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|csv))/;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// What Claude takes: these types, up to 5 MB once base64-encoded.
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 3_700_000;

export class OpError extends Error {}

/**
 * ops for the agent. api: teams-api; auth: teams-auth (for my user ID); cache: the
 * cache query function (tests pass a fake); myName(): the user's Teams name if known.
 */
export function createTeamsOps({ api, auth, cache = cacheQuery, homeDir = HOME_DIR, myName = () => null }) {
  let directoryCache = null;

  /** People (user ID -> Teams name) and chats, refreshed at most once a minute. */
  async function directory(force = false) {
    if (!force && directoryCache && Date.now() - directoryCache.at < 60_000) return directoryCache;
    const [conversations, list] = [await cache('conversations'), readChatList() || {}];
    const me = auth?.me?.() || list.me || null;
    const people = new Map();
    for (const person of list.people || []) if (person.id && person.name) people.set(person.id, person.name);
    for (const chat of conversations) for (const person of chat.people) if (!people.has(person.id)) people.set(person.id, person.name);
    if (me && !people.has(me) && myName()) people.set(me, myName());
    const listed = new Map([...(list.chats || []), ...(list.otherChats || [])].map(chat => [chat.id, chat.name]));
    const chats = new Map();
    for (const c of conversations) {
      const kind = kindOf(c.id);
      const others = c.members.filter(id => id !== me);
      const name = listed.get(c.id) || c.topic || (kind === 'dm' && others[0] ? people.get(others[0]) : null) || c.title
        || others.map(id => people.get(id)).filter(Boolean).slice(0, 4).join(', ') || (kind === 'self' ? 'Notes' : c.id);
      chats.set(c.id, { id: c.id, name, kind, members: c.members, lastMessageTime: c.lastMessageTime, consumptionHorizon: c.consumptionHorizon, topic: c.topic });
    }
    directoryCache = { at: Date.now(), me, people, chats };
    return directoryCache;
  }

  const nameOf = async id => (await directory()).people.get(id) || null;

  async function chatInfo(id) {
    const dir = await directory();
    let chat = dir.chats.get(id);
    if (!chat) { await directory(true); chat = directoryCache.chats.get(id); }
    // The monitor hands the agent channel posts, but its tools don't cover channels yet (agent-design.md).
    if (!chat && kindOf(id) === 'channel') throw new OpError('Team channels can\'t be read or written with these tools yet; only their new posts reach you. Alert the user if one needs them.');
    if (!chat) throw new OpError(`Unknown chat ID ${id}. Use lookup to find chats by name.`);
    return chat;
  }

  const agentMessage = async (raw, chatId) => { const dir = await directory(); return toAgentMessage(raw, { chat: chatId, names: dir.people, me: dir.me }); };

  /** A message from Teams' cache, or Teams itself when the cache doesn't have it (yet). */
  async function rawMessage(chatId, messageId) {
    let raw = await cache('message', { chat: chatId, id: String(messageId) });
    if (!raw && api) raw = await api.message(chatId, String(messageId)).catch(() => null);
    if (!raw) throw new OpError(`Message ${messageId} isn't in chat ${chatId}.`);
    return raw;
  }

  /** A picture from a message, ready for Claude: { mediaType, data } (base64). */
  async function fetchImage(src) {
    if (!api) throw new OpError('Teams\' web services aren\'t available.');
    const { bytes, type } = await api.image(src);
    if (!IMAGE_TYPES.has(type)) throw new OpError(`The picture is ${type || 'of an unknown type'}, which can't be shown.`);
    if (bytes.length > MAX_IMAGE_BYTES) throw new OpError(`The picture is too large to show (${Math.round(bytes.length / 1024)} KB).`);
    return { mediaType: type, data: Buffer.from(bytes).toString('base64') };
  }

  // Resolve "to": a chat ID, or a list of people (an existing chat with exactly them, or a new one).
  async function resolveTarget(to, { create = false, topic = null } = {}) {
    const dir = await directory();
    if (typeof to === 'string') return { chat: await chatInfo(to) };
    const people = [...new Set((Array.isArray(to) ? to : []).map(String))].filter(id => id !== dir.me);
    if (!people.length) throw new OpError('"to" must be a chat ID or a list of user IDs.');
    for (const id of people) if (!dir.people.has(id)) throw new OpError(`Unknown user ID ${id}. Use lookup to find people.`);
    if (!dir.me) throw new OpError('Your own Teams user ID isn\'t known yet; reload the chat list on the dashboard (Setup tab).');
    const wanted = new Set([dir.me, ...people]);
    const same = [...dir.chats.values()].filter(chat => (people.length === 1 ? chat.kind === 'dm' : chat.kind === 'group')
      && chat.members.length === wanted.size && chat.members.every(id => wanted.has(id)) && (!topic || normalize(chat.topic) === normalize(topic)))
      .sort((a, b) => b.lastMessageTime - a.lastMessageTime);
    if (same[0]) return { chat: same[0] };
    const label = people.map(id => dir.people.get(id)).join(', ');
    if (!create) return { chat: null, newChat: { people, label, topic } };
    const members = [...wanted].map(id => ({ id, role: 'Admin' }));
    const properties = people.length === 1 ? { threadType: 'chat', fixedRoster: true, uniquerosterthread: true } : { threadType: 'chat', ...(topic ? { topic } : {}) };
    const id = await api.createThread(members, properties);
    directoryCache = null;
    return { chat: { id, name: topic || label, kind: people.length === 1 ? 'dm' : 'group', members: [...wanted] }, created: true };
  }

  async function replyInfo(chatId, replyTo) {
    if (!replyTo) return null;
    const message = await agentMessage(await rawMessage(chatId, replyTo), chatId);
    return { id: message.id, from: message.from.id, fromName: message.from.name, preview: message.text };
  }

  function homePath(path) {
    const full = resolve(homeDir, String(path || ''));
    const inside = relative(homeDir, full);
    if (!path || inside.startsWith('..') || isAbsolute(inside)) throw new OpError(`Attachments must be files in your home folder (got ${path}).`);
    return full;
  }

  // Upload to the user's OneDrive "Microsoft Teams Chat Files" as Teams on the web does
  // (recorded December 6, 2026), then share it with the chat's other members. Teams' own
  // share makes the organization's default link (in the test tenant "Anyone with the link
  // can edit"); ours gives just those people edit access (the role Teams asks for) and makes no link.
  async function uploadAttachments(paths, members, me) {
    const files = [];
    for (const path of paths || []) {
      const full = homePath(path);
      let size;
      try { size = statSync(full).size; } catch { throw new OpError(`No such file in your home folder: ${path}`); }
      if (size > MAX_ATTACHMENT_BYTES) throw new OpError(`${path} is over 25 MB.`);
      const name = basename(full);
      const { value: item } = await api.onedrive('PUT', `/_api/v2.0/me/drive/root:/Microsoft%20Teams%20Chat%20Files/${encodeURIComponent(name)}:/content?@name.conflictBehavior=rename&$select=id,name,webUrl,sharepointIds,parentReference`,
        { body: new Uint8Array(readFileSync(full)), headers: { 'content-type': 'application/octet-stream' } });
      const others = members.filter(id => id !== me && /^8:orgid:/.test(id)).map(id => ({ objectId: id.replace(/^8:orgid:/, '') }));
      if (others.length) await api.onedrive('POST', `/_api/v2.0/me/drive/items/${item.id}/invite`, { body: { recipients: others, roles: ['write'], requireSignIn: true, sendInvitation: false } });
      const ids = item.sharepointIds || {};
      const siteUrl = (ids.siteUrl || '').replace(/\/?$/, '/');
      const type = extname(item.name).slice(1).toLowerCase();
      files.push({ itemid: ids.listItemUniqueId, fileName: item.name, fileType: type,
        fileInfo: { itemId: item.id, fileUrl: item.webUrl, siteUrl, serverRelativeUrl: '', shareUrl: null, shareId: null },
        fileChicletState: { serviceName: 'p2p', state: 'active' }, '@type': 'http://schema.skype.com/File', version: 2, id: ids.listItemUniqueId,
        baseUrl: siteUrl, objectUrl: item.webUrl, openUrl: null, type, title: item.name, state: 'active',
        sharepointIds: { driveId: item.parentReference?.driveId, listId: ids.listId, listItemUniqueId: ids.listItemUniqueId, siteId: ids.siteId, siteUrl: ids.siteUrl, webId: ids.webId } });
    }
    return files;
  }

  return {
    directory,
    chatInfo,
    nameOf,
    agentMessage,
    rawMessage,
    fetchImage,

    async lookup(query) {
      const dir = await directory(true);
      const words = normalize(query).split(' ').filter(Boolean);
      if (!words.length) throw new OpError('Give a name to look up.');
      const matches = name => { const text = normalize(name); return words.every(word => text.includes(word)); };
      const chats = [...dir.chats.values()];
      const people = [...dir.people].filter(([id, name]) => id !== dir.me && matches(name)).slice(0, 10).map(([id, name]) => {
        const dm = chats.find(chat => chat.kind === 'dm' && chat.members.includes(id));
        const shared = chats.filter(chat => chat.kind !== 'dm' && chat.kind !== 'self' && chat.members.includes(id) && (!dir.me || chat.members.includes(dir.me)))
          .sort((a, b) => b.lastMessageTime - a.lastMessageTime).slice(0, 5).map(chat => ({ id: chat.id, name: chat.name }));
        return { id, name, dmChat: dm?.id || null, sharedChats: shared };
      });
      const foundChats = chats.filter(chat => matches(chat.name)).sort((a, b) => b.lastMessageTime - a.lastMessageTime).slice(0, 10)
        .map(chat => ({ id: chat.id, name: chat.name, kind: chat.kind, members: chat.members.length, lastActivity: chat.lastMessageTime ? new Date(chat.lastMessageTime).toISOString() : null }));
      return { people, chats: foundChats };
    },

    async readChat({ chat: chatId, before, after, limit = 30, cacheOnly = false }) {
      const chat = await chatInfo(chatId);
      const count = Math.min(Math.max(Number(limit) || 30, 1), 200);
      const beforeMs = before ? Date.parse(before) || Number(before) : undefined, afterMs = after ? Date.parse(after) || Number(after) : undefined;
      const cached = await cache('messages', { chat: chat.id, ...(beforeMs ? { before: beforeMs } : {}), ...(afterMs ? { after: afterMs } : {}), limit: count });
      let raws = cached.messages;
      // Older than the cache: Teams' web API, newest first, a page at a time.
      if (raws.length < count && !afterMs && api && !cacheOnly) {
        const have = new Set(raws.map(m => String(m.id)));
        const oldest = raws.length ? Number(raws[0].originalArrivalTime) : beforeMs ?? Infinity;
        let link = null, pages = 0;
        const older = [];
        do {
          const page = await api.messagesPage(chat.id, { pageSize: 200, link });
          link = page.older; pages++;
          for (const m of page.messages) {
            const at = Date.parse(m.originalarrivaltime) || Number(m.id);
            if (at < oldest && (!beforeMs || at < beforeMs) && !have.has(String(m.id))) older.push(m);
          }
          if (page.messages.length && (Date.parse(page.messages[page.messages.length - 1].originalarrivaltime) || 0) < oldest && older.length >= count - raws.length) break;
        } while (link && pages < 10);
        older.sort((a, b) => (Date.parse(a.originalarrivaltime) || 0) - (Date.parse(b.originalarrivaltime) || 0));
        raws = [...older.slice(-(count - raws.length)), ...raws];
      }
      const messages = [];
      for (const raw of raws) messages.push(await agentMessage(raw, chat.id));
      return { chat: { id: chat.id, name: chat.name, kind: chat.kind }, messages };
    },

    /** One message with all its details; Teams itself when the cache doesn't have it. */
    async getMessage({ chat: chatId, message: messageId }) {
      const chat = await chatInfo(chatId);
      return { chat: { id: chat.id, name: chat.name, kind: chat.kind }, message: await agentMessage(await rawMessage(chat.id, messageId), chat.id) };
    },

    /** Picture n of a message: { chat, message, n, of, mediaType, data }. */
    async viewImage({ chat: chatId, message: messageId, image = 1 }) {
      const chat = await chatInfo(chatId);
      const images = imagesOf(await rawMessage(chat.id, messageId));
      const n = Number(image) || 1;
      if (!images[n - 1]) throw new OpError(`Message ${messageId} has ${images.length ? `${images.length} picture${images.length === 1 ? '' : 's'}` : 'no pictures'}.`);
      return { chat: { id: chat.id, name: chat.name }, message: String(messageId), n, of: images.length, ...await fetchImage(images[n - 1].src) };
    },

    async searchMessages({ text = '', chat = null, from = null, since = null, until = null, limit = 20 }) {
      const words = normalize(text).split(' ').filter(Boolean);
      if (!words.length && !chat && !from) throw new OpError('Give some text to search for, or a chat or a person.');
      const count = Math.min(Math.max(Number(limit) || 20, 1), 50);
      const local = await cache('search', { words, ...(chat ? { chat } : {}), ...(from ? { from } : {}),
        ...(since ? { since: Date.parse(since) } : {}), ...(until ? { until: Date.parse(until) } : {}), limit: count });
      const found = new Map();
      for (const raw of local.messages) found.set(`${raw.conversationId}/${raw.id}`, await agentMessage(raw, raw.conversationId));
      // Teams' server search reaches what the cache doesn't hold.
      let serverError = null;
      if (words.length && api) {
        try {
          for (const hit of await api.searchMessages(text, { size: count })) {
            const s = hit.Source || {};
            const chatId = s.ClientConversationId, id = s.InternetMessageId;
            if (!chatId || !id || found.has(`${chatId}/${id}`)) continue;
            if (chat && chatId !== chat) continue;
            const fromId = s.Extensions?.SkypeSpaces_ConversationPost_Extension_FromSkypeInternalId || null;
            if (from && fromId !== from) continue;
            const time = s.DateTimeSent || null;
            if (since && Date.parse(time) < Date.parse(since)) continue;
            if (until && Date.parse(time) > Date.parse(until)) continue;
            found.set(`${chatId}/${id}`, { id, chat: chatId, time, from: { id: fromId, name: s.From?.EmailAddress?.Name || null }, text: s.Preview || '', preview: true });
          }
        } catch (error) { serverError = error.message; }
      }
      const dir = await directory();
      const results = [...found.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, count)
        .map(message => ({ ...message, chatName: dir.chats.get(message.chat)?.name || null }));
      return { results, ...(serverError ? { note: `Teams' server search failed (${serverError}); these are from the local cache only.` } : {}) };
    },

    async readAttachment({ chat: chatId, message: messageId, file }) {
      const raw = await rawMessage(chatId, messageId);
      let files = [];
      try { files = JSON.parse(raw.properties?.files || '[]'); } catch {}
      const entry = files.find(f => String(f.itemid || f.id) === String(file)) || files.find(f => (f.fileName || f.title) === file);
      if (!entry) throw new OpError(`Message ${messageId} has no attachment ${file}. Its attachments: ${files.map(f => `${f.itemid || f.id} (${f.fileName || f.title})`).join(', ') || 'none'}.`);
      const driveId = entry.sharepointIds?.driveId, itemId = entry.fileInfo?.itemId;
      let site = null;
      try { site = new URL(entry.sharepointIds?.siteUrl || entry.baseUrl).origin; } catch {}
      if (!driveId || !itemId || !/^https:\/\/[a-z0-9-]+\.sharepoint\.com$/i.test(site || '')) throw new OpError('This attachment has no OneDrive or SharePoint location Teams can read.');
      const response = await api.onedrive('GET', `${site}/_api/v2.0/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`, { raw: true });
      if (!response.ok) throw new OpError(`Could not download the file (HTTP ${response.status}).`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const name = String(entry.fileName || entry.title || 'file').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
      const dir = join(homeDir, 'attachments');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${messageId}-${name}`);
      writeFileSync(path, bytes);
      const type = response.headers.get('content-type') || '';
      const result = { name, size: bytes.length, contentType: type, path: relative(homeDir, path).replace(/\\/g, '/') };
      if ((TEXT_TYPES.test(type) || /\.(txt|md|csv|json|xml|log|ya?ml|sql|ini|cfg)$/i.test(name)) && bytes.length <= 100_000) result.text = new TextDecoder().decode(bytes);
      else result.note = 'Saved in your home folder; open it with the Read tool (it reads text, PDFs and images).';
      return result;
    },

    /** Check a message without sending. Returns what Teams would show, or the problems. */
    async preview({ to, text, replyTo = null, attachments = [], plainAt = false, message = null, topic = null }) {
      const dir = await directory();
      if (message) {
        const chat = await chatInfo(to);
        const raw = await rawMessage(chat.id, message);
        if (raw.creator !== dir.me) return { ok: false, errors: ['Only your own messages can be edited.'] };
        const composed = composeMessage(text, { people: dir.people, members: chat.members, plainAt });
        return composed.ok ? { ok: true, chat: { id: chat.id, name: chat.name }, rendered: composed.rendered, edit: message } : { ok: false, errors: composed.errors };
      }
      const target = await resolveTarget(to, { create: false, topic });
      const members = target.chat ? target.chat.members : [dir.me, ...target.newChat.people];
      let reply = null;
      if (replyTo && target.chat) reply = await replyInfo(target.chat.id, replyTo);
      else if (replyTo) return { ok: false, errors: ['A reply needs a chat ID: the message it answers is in that chat.'] };
      const composed = composeMessage(text, { people: dir.people, members, plainAt, reply });
      const errors = [...(composed.errors || [])];
      for (const path of attachments || []) { try { statSync(homePath(path)); } catch (error) { errors.push(error instanceof OpError ? error.message : `No such file in your home folder: ${path}`); } }
      if (errors.length) return { ok: false, errors };
      return { ok: true, chat: target.chat ? { id: target.chat.id, name: target.chat.name } : null,
        ...(target.newChat ? { newChat: `A new ${target.newChat.people.length === 1 ? 'one-on-one' : 'group'} chat with ${target.newChat.label}${topic ? ` named "${topic}"` : ''}` } : {}),
        rendered: composed.rendered, mentions: composed.mentions.length ? [...new Set(composed.mentions.map(m => m.mri))].map(id => ({ id, name: dir.people.get(id) })) : undefined,
        attachments: attachments?.length ? attachments : undefined };
    },

    async sendMessage({ to, text, replyTo = null, attachments = [], plainAt = false, topic = null }, { simulate = false } = {}) {
      const dir = await directory();
      const check = await this.preview({ to, text, replyTo, attachments, plainAt, topic });
      if (!check.ok) throw new OpError(check.errors.join('\n'));
      // Dry run: what a real send returns, minus what only a real send creates (message, chat and file IDs).
      if (simulate) return { time: new Date().toISOString(), chat: check.chat || { name: check.newChat }, rendered: check.rendered,
        ...(attachments?.length ? { attachments: attachments.map(path => ({ name: basename(String(path)) })) } : {}) };
      const target = await resolveTarget(to, { create: true, topic });
      const chat = target.chat;
      const reply = await replyInfo(chat.id, replyTo);
      const composed = composeMessage(text, { people: dir.people, members: chat.members, plainAt, reply });
      const files = await uploadAttachments(attachments, chat.members, dir.me);
      const properties = { mentions: JSON.stringify(composed.mentions), files: JSON.stringify(files) };
      if (reply) properties.qtdMsgs = JSON.stringify([{ messageId: reply.id, sender: reply.from, time: Number(reply.id) }]);
      const sent = await api.sendMessage(chat.id, { content: composed.html, properties, from: dir.me, displayName: dir.people.get(dir.me) || myName() || '' });
      return { id: sent.id, time: sent.id ? new Date(Number(sent.id)).toISOString() : new Date().toISOString(), chat: { id: chat.id, name: chat.name },
        rendered: composed.rendered, ...(target.created ? { newChat: true } : {}), ...(files.length ? { attachments: files.map(f => ({ id: f.itemid, name: f.fileName })) } : {}) };
    },

    async editMessage({ chat: chatId, message, text, plainAt = false }, { simulate = false } = {}) {
      const dir = await directory();
      const chat = await chatInfo(chatId);
      const raw = await rawMessage(chat.id, message);
      if (raw.creator !== dir.me) throw new OpError('Only your own messages can be edited.');
      const composed = composeMessage(text, { people: dir.people, members: chat.members, plainAt });
      if (!composed.ok) throw new OpError(composed.errors.join('\n'));
      if (!simulate) await api.editMessage(chat.id, message, { content: composed.html, properties: { mentions: JSON.stringify(composed.mentions), files: raw.properties?.files || '[]' },
        from: dir.me, displayName: dir.people.get(dir.me) || myName() || '', clientMessageId: raw.clientMessageId, composeTime: raw.originalArrivalTime ? new Date(Number(raw.originalArrivalTime)).toISOString() : undefined });
      return { id: String(message), chat: { id: chat.id, name: chat.name }, rendered: composed.rendered };
    },

    async deleteMessage({ chat: chatId, message }, { simulate = false } = {}) {
      const dir = await directory();
      const chat = await chatInfo(chatId);
      const raw = await rawMessage(chat.id, message);
      if (raw.creator !== dir.me) throw new OpError('Only your own messages can be deleted.');
      if (!simulate) await api.deleteMessage(chat.id, message);
      return { id: String(message), chat: { id: chat.id, name: chat.name }, deleted: true };
    },

    async react({ chat: chatId, message, emoji }, { simulate = false } = {}) {
      const dir = await directory();
      const chat = await chatInfo(chatId);
      const raw = await rawMessage(chat.id, message);
      let key = '';
      try { key = emoji ? emojiKey(emoji) : ''; } catch (error) { throw new OpError(error.message); }
      if (key) { if (!simulate) await api.react(chat.id, message, key); return { id: String(message), chat: { id: chat.id, name: chat.name }, reaction: key }; }
      const mine = (raw.properties?.emotions || []).filter(e => (e.users || []).some(u => u.mri === dir.me)).map(e => e.key);
      if (!simulate) for (const existing of mine) await api.react(chat.id, message, existing, true);
      return { id: String(message), chat: { id: chat.id, name: chat.name }, removed: mine };
    },

    async markRead({ chat: chatId, read = true }, { simulate = false } = {}) {
      const chat = await chatInfo(chatId);
      const latest = (await cache('latest', { chats: [chat.id] }))[chat.id];
      if (!latest) throw new OpError('This chat has no messages in Teams\' cache.');
      const now = Date.now();
      if (simulate) { /* dry run: nothing changes */ }
      else if (read) {
        await api.setConversationProperty(chat.id, 'consumptionhorizon', `${latest.id};${now};${latest.clientMessageId || latest.id}`);
        await api.setConversationProperty(chat.id, 'consumptionHorizonBookmark', `0;${now};0`);
      } else {
        await api.setConversationProperty(chat.id, 'consumptionHorizonBookmark', `${latest.id};${now};${latest.clientMessageId || latest.id}`);
      }
      return { chat: { id: chat.id, name: chat.name }, read: !!read };
    },

    async addChatMember({ chat: chatId, person }, { simulate = false } = {}) {
      const dir = await directory();
      const chat = await chatInfo(chatId);
      if (chat.kind !== 'group') throw new OpError('People can only be added to group chats.');
      if (!dir.people.has(person)) throw new OpError(`Unknown user ID ${person}. Use lookup to find people.`);
      if (chat.members.includes(person)) throw new OpError(`${dir.people.get(person)} is already in this chat.`);
      if (!simulate) { await api.addMembers(chat.id, [{ id: person, role: 'Admin' }]); directoryCache = null; }
      return { chat: { id: chat.id, name: chat.name }, added: { id: person, name: dir.people.get(person) } };
    },

    async removeChatMember({ chat: chatId, person }, { simulate = false } = {}) {
      const dir = await directory();
      const chat = await chatInfo(chatId);
      if (chat.kind !== 'group') throw new OpError('People can only be removed from group chats.');
      if (!chat.members.includes(person)) throw new OpError('That person isn\'t in this chat.');
      if (person === dir.me) throw new OpError('Removing the user from a chat means leaving it, which isn\'t available.');
      if (!simulate) { await api.removeMember(chat.id, person); directoryCache = null; }
      return { chat: { id: chat.id, name: chat.name }, removed: { id: person, name: dir.people.get(person) || person } };
    },

    async renameChat({ chat: chatId, topic }, { simulate = false } = {}) {
      const chat = await chatInfo(chatId);
      if (chat.kind !== 'group') throw new OpError('Only group chats can be renamed.');
      const name = String(topic ?? '').trim();
      if (!name || name.length > 256) throw new OpError('A chat name must be 1 to 256 characters.');
      if (!simulate) { await api.setThreadProperty(chat.id, 'topic', name); directoryCache = null; }
      return { chat: { id: chat.id, name }, renamed: true };
    },

  };
}
