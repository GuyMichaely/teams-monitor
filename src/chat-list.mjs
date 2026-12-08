// The full Teams chat list, for picking chats in alert policies (data/chats.json):
//   chats       Teams' chat list (one-on-one and group chats), in Teams' order: most recent first
//   otherChats  meeting chats and channels ("Team > Channel"), newest first
//   people      [{ id, name }]: Teams user IDs for mentions("Name"), DM contacts first
//   me          my Teams user ID
//
// The monitor loads it from Teams' local cache when it starts and every
// chatListReloadMinutes (config, default 5; orchestrator.mjs). A load takes about a
// quarter of a second. Between loads, the chats each poll sees changed keep it in step
// (rememberChats). Chats keep Teams' order (most recent activity first).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './local-paths.mjs';
import { chatKind } from './rules.mjs';

export const CHATS_FILE = join(DATA_DIR, 'chats.json');

/** How often the monitor reloads the list, in minutes (config chatListReloadMinutes). */
export function chatListReloadMinutes(config) {
  const minutes = Number(config?.chatListReloadMinutes);
  return minutes > 0 ? minutes : 5;
}

export function readChatList() {
  try {
    const value = JSON.parse(readFileSync(CHATS_FILE, 'utf8'));
    return value && Array.isArray(value.chats) ? value : null;
  } catch { return null; }
}

// The self-chat never alerts, so it is left out of the picker.
const entry = ({ name, threadId }) => ({ id: threadId, name, kind: chatKind(threadId) });
const keep = chat => chat.id && chat.name && chat.kind !== 'self';
// The picker's chat list is one-on-one and group chats; meeting chats and channels are kept apart (otherChats).
const listed = chat => chat.kind === 'dm' || chat.kind === 'group';

function write(value) {
  mkdirSync(DATA_DIR, { recursive: true });
  const temporary = CHATS_FILE + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, CHATS_FILE);
}

// A one-on-one chat's ID holds both people's object IDs: 19:<a>_<b>@unq.gbl.spaces.
function dmPartner(chat, me) {
  const ids = chat.id.match(/^19:([0-9a-f-]{36})_([0-9a-f-]{36})@unq\.gbl\.spaces$/i)?.slice(1) || [];
  const mine = String(me || '').replace(/^8:orgid:/, '');
  return ids.length === 2 && ids.includes(mine) ? '8:orgid:' + ids.find(id => id !== mine) : null;
}

/** DM contacts (Teams' order), then the people Teams' cache knows; never me. */
function peopleOf(chats, cached, me) {
  const people = new Map();
  const add = (id, name) => { if (id && name && id !== me && !people.has(id)) people.set(id, { id, name }); };
  for (const chat of chats) if (chat.kind === 'dm') add(dmPartner(chat, me), chat.name);
  for (const person of cached) add(person.id, person.name);
  return [...people.values()];
}

/** Replace the list with a load of Teams' local cache: { me, chats: [{ name, threadId }] (most recent first), people }. */
export function saveChatList(cache) {
  const all = cache.chats.map(entry).filter(keep);
  const chats = all.filter(listed), otherChats = all.filter(chat => !listed(chat));
  const me = cache.me || readChatList()?.me || null;
  const people = peopleOf(chats, cache.people || [], me);
  write({ loadedAt: new Date().toISOString(), me, chats, otherChats, people });
  return { chats: chats.length, otherChats: otherChats.length, people: people.length };
}

/**
 * Keep the list in step with the chats each poll sees changed (rows: [{ name, threadId,
 * latestId }], newest first, as Teams names them): a new chat is added, a renamed one
 * takes its new name, and one with a message since the poll window's start (since, ms)
 * moves to the top, as in Teams. Writes only on a change.
 */
export function rememberChats(rows, since) {
  const list = readChatList();
  if (!list) return;
  const known = new Set([...list.chats, ...(list.otherChats || [])].map(chat => chat.id));
  const seen = rows.map(row => ({ ...entry(row), latestId: row.latestId })).filter(keep);
  const top = seen.filter(chat => !known.has(chat.id) || chat.latestId > since).map(({ latestId, ...chat }) => chat);
  const names = new Map(seen.map(chat => [chat.id, chat.name]));
  const moved = new Set(top.map(chat => chat.id));
  const rest = chats => chats.filter(chat => !moved.has(chat.id)).map(chat => names.has(chat.id) ? { ...chat, name: names.get(chat.id) } : chat);
  // Meeting chats and channels stay with the other chats, moved to their top.
  const chats = [...top.filter(listed), ...rest(list.chats)];
  const otherChats = [...top.filter(chat => !listed(chat)), ...rest(list.otherChats || [])];
  const key = value => JSON.stringify(value.map(chat => [chat.id, chat.name]));
  if (key(chats) !== key(list.chats) || key(otherChats) !== key(list.otherChats || [])) write({ ...list, chats, otherChats });
}
