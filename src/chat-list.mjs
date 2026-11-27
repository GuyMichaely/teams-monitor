// The full Teams chat list, for picking chats in alert policies (data/chats.json).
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

/** Replace the list with a full load from Teams ([{ name, threadId }], in rail order). */
export function saveChatList(rows) {
  const chats = rows.map(entry).filter(keep);
  write({ loadedAt: new Date().toISOString(), chats });
  return chats.length;
}

/** Move chats seen unread while polling to the top, adding new ones. Writes only on a change. */
export function rememberChats(rows) {
  const list = readChatList();
  if (!list) return;
  const seen = rows.map(entry).filter(keep);
  const ids = new Set(seen.map(chat => chat.id));
  const chats = [...seen, ...list.chats.filter(chat => !ids.has(chat.id))];
  const key = value => JSON.stringify(value.map(chat => [chat.id, chat.name]));
  if (key(chats) !== key(list.chats)) write({ ...list, chats });
}

export function requestChatList() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(REQUEST_FILE, new Date().toISOString() + '\n');
}
export const chatListRequested = () => existsSync(REQUEST_FILE);
// Also how a reload is cancelled: the loader stops once the request is gone.
export const clearChatListRequest = () => rmSync(REQUEST_FILE, { force: true });
