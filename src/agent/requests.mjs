// Approvals and ask_user questions, waiting for the user on the dashboard (round 3).
//
// The monitor (where the agent runs) and the GUI (which serves the dashboard) are
// separate processes, so a request is a file: the monitor writes
// data/agent/requests/<id>.json and waits; the dashboard's answer is written next
// to it as <id>.answer.json. The agent waits synchronously; the wait is left out of
// stuck detection. An unanswered request expires (counts as denied), and a
// deliberate stop cancels it.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { REQUESTS_DIR } from './paths.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ID = /^[\w-]{8,64}$/;

function writeJson(path, value) {
  mkdirSync(REQUESTS_DIR, { recursive: true });
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, path);
}
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const requestPath = id => join(REQUESTS_DIR, `${id}.json`);
const answerPath = id => join(REQUESTS_DIR, `${id}.answer.json`);

/**
 * Ask the user and wait. request: { kind: 'approval' | 'question', ... } shown as is
 * on the dashboard. Resolves { status: 'approved' | 'denied' | 'answered' | 'expired' |
 * 'cancelled', answer?, waitedMs }. Never rejects.
 */
export async function askUser(request, { timeoutMs, signal, pollMs = 400 } = {}) {
  const id = randomUUID();
  const createdAt = Date.now();
  const record = { ...request, id, createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + timeoutMs).toISOString(), pid: process.pid };
  writeJson(requestPath(id), record);
  const finish = status => {
    rmSync(requestPath(id), { force: true });
    rmSync(answerPath(id), { force: true });
    return { id, waitedMs: Date.now() - createdAt, ...status };
  };
  try {
    for (;;) {
      if (signal?.aborted) return finish({ status: 'cancelled' });
      const answer = readJson(answerPath(id));
      if (answer) {
        if (request.kind === 'question') return finish({ status: 'answered', answer: String(answer.answer ?? '') });
        return finish({ status: answer.decision === 'approve' ? 'approved' : 'denied' });
      }
      // A stop from the dashboard deletes the request; the agent is told it was cancelled.
      if (!existsSync(requestPath(id))) return finish({ status: 'cancelled' });
      if (Date.now() - createdAt >= timeoutMs) return finish({ status: 'expired' });
      await sleep(pollMs);
    }
  } catch (error) {
    return finish({ status: 'cancelled', error: String(error?.message || error) });
  }
}

function requestFiles({ unanswered = true } = {}) {
  let names = [];
  try { names = readdirSync(REQUESTS_DIR); } catch { return []; }
  return names.filter(name => /^[\w-]+\.json$/.test(name) && !name.endsWith('.answer.json'))
    // Answered ones are gone for the dashboard; the monitor picks the answer up within a moment.
    .filter(name => !unanswered || !names.includes(name.replace(/\.json$/, '.answer.json')))
    .map(name => readJson(join(REQUESTS_DIR, name))).filter(Boolean)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** Waiting requests, oldest first (the dashboard and the phone status read these). */
export const pendingRequests = () => requestFiles();

/** The dashboard's answer: { decision: 'approve' | 'deny' } or { answer: 'text' }. */
export function answerRequest(id, value) {
  if (!ID.test(id || '')) throw new Error('invalid request id');
  const request = readJson(requestPath(id));
  if (!request) throw new Error('This request is no longer waiting (it was answered, expired or cancelled).');
  if (request.kind === 'question') {
    const answer = String(value?.answer ?? '').trim();
    if (!answer) throw new Error('Write an answer or pick an option.');
    writeJson(answerPath(id), { answer: answer.slice(0, 4000), at: new Date().toISOString() });
  } else {
    if (!['approve', 'deny'].includes(value?.decision)) throw new Error('decision must be approve or deny');
    writeJson(answerPath(id), { decision: value.decision, at: new Date().toISOString() });
  }
  return request;
}

/** A deliberate stop: every waiting request is cancelled. Returns the cancelled requests. */
export function cancelAllRequests() {
  const pending = requestFiles({ unanswered: false });
  for (const request of pending) { rmSync(requestPath(request.id), { force: true }); rmSync(answerPath(request.id), { force: true }); }
  return pending;
}
