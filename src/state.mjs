// Runtime state (which messages were already handled) and the event log the
// dashboard shows. Both live in the gitignored data/ directory.

import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "./local-paths.mjs";
import { appendYamlLog, readYamlLogTail } from './yaml-log.mjs';

export const STATE_FILE = join(DATA_DIR, "state.json");
export const EVENTS_LOG = join(DATA_DIR, "events.yaml");
const SEEN_PER_CHAT = 200;

export async function loadState() {
  try {
    const state = JSON.parse(await readFile(STATE_FILE, "utf8"));
    return state && typeof state.chats === 'object' ? state : { chats: {} };
  } catch { return { chats: {} }; }
}

export async function saveState(state) {
  await mkdir(DATA_DIR, { recursive: true });
  const temporary = `${STATE_FILE}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2));
  await rename(temporary, STATE_FILE);
}

// Teams' data-mid is stable across reads; content is the fallback identity.
export const messageKey = message => message.id ||
  createHash('sha256').update(JSON.stringify([message.time, message.author, message.text])).digest('hex').slice(0, 32);

/** Record a message as handled. Returns false if it was already seen. */
export function markSeen(state, chat, message) {
  const entry = state.chats[chat] ||= { seen: [] };
  entry.seen ||= [];
  const key = messageKey(message);
  if (entry.seen.includes(key)) return false;
  entry.seen.push(key);
  if (entry.seen.length > SEEN_PER_CHAT) entry.seen.splice(0, entry.seen.length - SEEN_PER_CHAT);
  return true;
}

/** Append one event to data/events.yaml. Never throws: logging must not stop alerting. */
export function logEvent(event) {
  try { appendYamlLog(EVENTS_LOG, { at: new Date().toISOString(), ...event }); }
  catch { /* disk problems surface as missing dashboard rows, not lost alerts */ }
}

/** Newest-first recent events. */
export function readEvents(limit = 200) {
  return readYamlLogTail(EVENTS_LOG, limit, 1_048_576).reverse();
}
