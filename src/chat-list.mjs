// The full Teams chat list, for picking chats in alert policies (data/chats.json):
//   chats       Teams' chat list (one-on-one and group chats), in Teams' order: most recent first
//   otherChats  meeting chats and channels ("Team > Channel"), newest first
//   people      [{ id, name }]: Teams user IDs for mentions("Name"), DM contacts first
//   me          my Teams user ID
//
// Only the monitor process talks to Teams, so the dashboard asks for a reload by
// writing a request file; the monitor loads the list between polls (polling waits
// meanwhile). Deleting the request file cancels a reload in progress and keeps the
// old list. Chats keep Teams' order (most recent activity first); chats seen unread
// while polling move to the top, as they do in Teams.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './local-paths.mjs';
import { chatKind } from './rules.mjs';

export const CHATS_FILE = join(DATA_DIR, 'chats.json');
const REQUEST_FILE = join(DATA_DIR, 'chats-refresh.request');

export function readChatList() {
  try {
    const value = JSON.parse(readFileSync(CHATS_FILE, 'utf8'));
    return value && Array.isArray(value.chats) ? value : null;
  } catch { return null; }
}

// The self-chat never alerts, so it is left out of the picker.
const entry = ({ name, threadId }) => ({ id: threadId, name, kind: chatKind(threadId) });
const keep = chat => chat.id && chat.name && chat.kind !== 'self';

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

/**
 * Replace the list with a full load from Teams: rows ([{ name, threadId }], in Teams'
 * order) and Teams' local cache ({ me, chats, people }, null if it couldn't be read,
 * keeping the previous one).
 */
export function saveChatList(rows, cache = null) {
  const chats = rows.map(entry).filter(keep);
  const ids = new Set(chats.map(chat => chat.id));
  const previous = readChatList() || {};
  const me = cache?.me || previous.me || null;
  const otherChats = (cache ? cache.chats.map(entry) : previous.otherChats || []).filter(chat => keep(chat) && !ids.has(chat.id));
  const people = peopleOf(chats, cache ? cache.people : previous.people || [], me);
  write({ loadedAt: new Date().toISOString(), me, chats, otherChats, people });
  return { chats: chats.length, otherChats: otherChats.length, people: people.length };
}

/** Move chats seen unread while polling to the top, adding new ones. Writes only on a change. */
export function rememberChats(rows) {
  const list = readChatList();
  if (!list) return;
  const seen = rows.map(entry).filter(keep);
  const ids = new Set(seen.map(chat => chat.id));
  // Meeting chats and channels stay with the other chats, moved to their top.
  const listed = chat => chat.kind === 'dm' || chat.kind === 'group';
  const chats = [...seen.filter(listed), ...list.chats.filter(chat => !ids.has(chat.id))];
  const otherChats = [...seen.filter(chat => !listed(chat)), ...(list.otherChats || []).filter(chat => !ids.has(chat.id))];
  const key = value => JSON.stringify(value.map(chat => [chat.id, chat.name]));
  if (key(chats) !== key(list.chats) || key(otherChats) !== key(list.otherChats || [])) write({ ...list, chats, otherChats });
}

export function requestChatList() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(REQUEST_FILE, new Date().toISOString() + '\n');
}
export const chatListRequested = () => existsSync(REQUEST_FILE);
// Also how a reload is cancelled: the loader stops once the request is gone.
export const clearChatListRequest = () => rmSync(REQUEST_FILE, { force: true });
