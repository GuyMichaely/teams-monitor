// Runtime state (which messages were already handled) and the event log the
// dashboard shows. Both live in the gitignored data/ directory.

import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "./local-paths.mjs";
import { appendYamlLog, readYamlLogTail } from './yaml-log.mjs';

export const STATE_FILE = join(DATA_DIR, "state.json");
export const EVENTS_DIR = join(DATA_DIR, "events");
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

// The event log: one file per monitor run in data/events/, named by its start time
// (2026-11-27T23-18-04-123Z.yaml) so names sort by age. Files untouched for 30
// days are deleted; a run that floods its file past 10 MB continues in a new one.
const KEEP_MS = 30 * 86_400_000, MAX_FILE_BYTES = 10 * 1024 * 1024;
const SESSION_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;
let current = null, lastPruned = 0;

const sessionStart = id => id.replace(/T(\d\d)-(\d\d)-(\d\d)-/, "T$1:$2:$3.");
const sessionPath = id => join(EVENTS_DIR, id + ".yaml");

/** Start a new event file. The monitor calls this on each start; logEvent does if nothing has. */
export function startEventSession(now = Date.now()) {
  mkdirSync(EVENTS_DIR, { recursive: true });
  // Two starts in the same millisecond: the later one takes the next free millisecond.
  let at = now, id;
  while (existsSync(sessionPath(id = new Date(at).toISOString().replace(/[:.]/g, "-")))) at++;
  current = { id, path: sessionPath(id), size: 0 };
  writeFileSync(current.path, "", { flag: "a" }); // claim the name now
  pruneEventSessions(now);
  return id;
}

/** Delete event files not written to for 30 days. */
export function pruneEventSessions(now = Date.now()) {
  lastPruned = now;
  for (const { id } of listEventSessions()) {
    if (id === current?.id) continue;
    try { if (statSync(sessionPath(id)).mtimeMs < now - KEEP_MS) rmSync(sessionPath(id)); } catch {}
  }
}

/** Event files, newest first: { id, startedAt, lastAt, bytes }. */
export function listEventSessions() {
  let names = [];
  try { names = readdirSync(EVENTS_DIR); } catch { return []; }
  return names.map(name => name.replace(/\.yaml$/, "")).filter(id => SESSION_ID.test(id)).sort().reverse().flatMap(id => {
    try {
      const stat = statSync(sessionPath(id));
      return [{ id, startedAt: sessionStart(id), lastAt: stat.mtime.toISOString(), bytes: stat.size }];
    } catch { return []; }
  });
}

/** Append one event to the current event file. Never throws: logging must not stop alerting. */
export function logEvent(event) {
  try {
    const flooded = current && current.size > MAX_FILE_BYTES;
    if (!current || flooded) startEventSession();
    else if (Date.now() - lastPruned > 86_400_000) pruneEventSessions(); // a run can last weeks
    if (flooded) current.size += appendYamlLog(current.path, { at: new Date().toISOString(), kind: "log_continued" });
    current.size += appendYamlLog(current.path, { at: new Date().toISOString(), ...event });
  }
  catch { /* disk problems surface as missing dashboard rows, not lost alerts */ }
}

/**
 * For the GUI process: append to the newest event file (the monitor's current or last
 * run) rather than starting a file of its own.
 */
export function logEventToLatest(event) {
  try {
    const id = listEventSessions()[0]?.id;
    if (!id) return logEvent(event);
    appendYamlLog(sessionPath(id), { at: new Date().toISOString(), ...event });
  } catch { /* as logEvent: never throws */ }
}

/** Newest-first recent events of one event file; the newest file by default. */
export function readEvents(limit = 200, session = null) {
  const id = session ?? listEventSessions()[0]?.id;
  if (!id || !SESSION_ID.test(id)) return [];
  return readYamlLogTail(sessionPath(id), limit, 1_048_576).reverse();
}
