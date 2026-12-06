// One transcript per work session (round 4): data/agent/sessions/<id>.jsonl, one JSON
// record per line, appended as the session runs so the dashboard can stream it live.
// Kept 30 days, like the event log.
//
// Records: start, prompt, thinking, text, tool_call, tool_result, approval, question,
// note (runner remarks such as a nudge), usage, error, end.

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { SESSIONS_DIR } from './paths.mjs';

const KEEP_MS = 30 * 86_400_000;
export const SESSION_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;
const pathOf = id => join(SESSIONS_DIR, id + '.jsonl');
const MAX_TEXT = 20_000; // a single record's long text is cut; the full result is the harness's business

function clip(value) {
  if (typeof value === 'string') return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) + `… [${value.length - MAX_TEXT} more characters]` : value;
  if (Array.isArray(value)) return value.map(clip);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clip(item)]));
  return value;
}

/** Start a transcript file. Returns { id, append(record) }. */
export function startTranscript(start = {}, now = Date.now()) {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  let at = now, id;
  while (existsSync(pathOf(id = new Date(at).toISOString().replace(/[:.]/g, '-')))) at++;
  const path = pathOf(id);
  const fd = openSync(path, 'a');
  closeSync(fd);
  const append = record => {
    try {
      const line = JSON.stringify(clip({ at: new Date().toISOString(), ...record })) + '\n';
      const handle = openSync(path, 'a');
      try { writeSync(handle, line, null, 'utf8'); } finally { closeSync(handle); }
    } catch { /* a lost transcript line must not stop the agent */ }
  };
  append({ type: 'start', ...start });
  pruneTranscripts(now);
  return { id, path, append };
}

export function pruneTranscripts(now = Date.now()) {
  let names = [];
  try { names = readdirSync(SESSIONS_DIR); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    try { if (statSync(join(SESSIONS_DIR, name)).mtimeMs < now - KEEP_MS) rmSync(join(SESSIONS_DIR, name)); } catch {}
  }
}

function readSlice(path, fromEnd, bytes) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size, length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, fromEnd ? size - length : 0);
    return { text: buffer.toString('utf8'), size };
  } finally { closeSync(fd); }
}
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

/** Sessions, newest first: { id, startedAt, reason, dryRun, ended, ok, summary, error, bytes }. */
export function listTranscripts(limit = 200) {
  let names = [];
  try { names = readdirSync(SESSIONS_DIR); } catch { return []; }
  const ids = names.map(name => name.replace(/\.jsonl$/, '')).filter(id => SESSION_ID.test(id)).sort().reverse().slice(0, limit);
  return ids.flatMap(id => {
    try {
      const path = pathOf(id);
      const head = readSlice(path, false, 8192), tail = readSlice(path, true, 8192);
      const start = parse(head.text.split('\n')[0]) || {};
      const lines = tail.text.split('\n').filter(Boolean);
      const last = parse(lines[lines.length - 1]) || {};
      const end = last.type === 'end' ? last : null;
      return [{ id, startedAt: start.at || null, reason: start.reason || null, dryRun: !!start.dryRun, set: start.set || null,
        messages: start.messages ?? null, ended: !!end, ok: end ? !!end.ok : null, summary: end?.summary || null, error: end?.error || null,
        lastAt: last.at || start.at || null, bytes: head.size }];
    } catch { return []; }
  });
}

/** Records of a transcript from a byte offset: { records, offset }. */
export function readTranscript(id, offset = 0) {
  if (!SESSION_ID.test(id || '')) throw new Error('invalid session id');
  const path = pathOf(id);
  if (!existsSync(path)) throw new Error('no such session');
  const text = readFileSync(path);
  const start = Math.min(Math.max(0, offset), text.length);
  // Only whole lines: a record still being written is picked up next time.
  const chunk = text.subarray(start).toString('utf8');
  const end = chunk.lastIndexOf('\n') + 1;
  const records = chunk.slice(0, end).split('\n').filter(Boolean).map(parse).filter(Boolean);
  return { records, offset: start + Buffer.byteLength(chunk.slice(0, end)) };
}
