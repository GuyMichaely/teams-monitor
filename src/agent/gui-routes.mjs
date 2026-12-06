// The dashboard's agent API (round 4), served by the GUI process. The monitor process
// runs the agent; the two share files under data/agent/.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, saveConfig } from '../context.mjs';
import { logEventToLatest } from '../state.mjs';
import { ALWAYS_ALLOWED, STARTER_SETS, TOOLS, currentSet, setsOf, validateSets } from './catalog.mjs';
import { DEFAULTS, SETTING_KEYS, agentSettings, validateAgent } from './settings.mjs';
import { AGENT_DIR, HOME_FILES, SESSIONS_DIR, STATUS_FILE } from './paths.mjs';
import { diff, history, readHomeFile, restore, writeHomeFile } from './home.mjs';
import { listTranscripts, readTranscript, SESSION_ID } from './transcript.mjs';
import { answerRequest, pendingRequests } from './requests.mjs';
import { dismissHandover, readHandover, readTimers, requestTimerCancel } from './timers.mjs';
import { agentToken } from './runner.mjs';
import { TOKENS_FILE } from '../teams-auth.mjs';

const readJson = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };

/** The agent's status as the monitor last wrote it; stale when the monitor is gone. */
export function agentStatus(monitorRunning) {
  const status = readJson(STATUS_FILE, null);
  if (!status) return { active: false };
  // A monitor that is gone left its last state behind: it is no longer working on anything.
  if (!status.active || !monitorRunning) return { ...status, active: false, session: null, retryAt: null };
  return status;
}

/** What the Main tab, the banner and the phone need. */
export function agentSummary(config) {
  const s = agentSettings(config);
  return { mode: s.mode, permissionSet: currentSet(config).id, setName: currentSet(config).name, dryRun: s.dryRun,
    signedIn: !!agentToken(), pending: pendingRequests().length };
}

async function saveAgent(update) {
  const config = await loadConfig();
  const agent = { ...(config.agent || {}), ...update };
  for (const [key, value] of Object.entries(agent)) if (value === undefined) delete agent[key];
  validateAgent(agent);
  config.agent = agent;
  await saveConfig(config);
  return config;
}

function teamsSignin() {
  const tokens = readJson(TOKENS_FILE, {}) || {};
  return Object.fromEntries(Object.entries(tokens).map(([service, record]) => [service, { valid: record.exp > Date.now(), expires: new Date(record.exp).toISOString(), capturedAt: record.capturedAt }]));
}

/** Handles /api/agent/*; returns false for other paths. */
export async function agentRoute(req, res, url, { sendJson, readJsonBody, httpError, monitorRunning }) {
  const { method } = req, path = url.pathname;
  if (!path.startsWith('/api/agent')) return false;
  const bad = message => { throw httpError(400, message); };

  if (method === 'GET' && path === '/api/agent') {
    const config = await loadConfig();
    const running = await monitorRunning();
    const usage = readJson(join(AGENT_DIR, 'usage.json'), { days: {}, limits: null });
    sendJson(res, 200, { ...agentSummary(config), settings: agentSettings(config), defaults: DEFAULTS,
      sets: setsOf(config).map(set => ({ id: set.id, name: set.name })), status: agentStatus(running), monitorRunning: running,
      requests: pendingRequests(), timers: readTimers().sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)), handover: readHandover(),
      usage: { limits: usage.limits, days: usage.days }, teamsSignin: teamsSignin() });
    return true;
  }
  if (method === 'PUT' && path === '/api/agent/mode') {
    const body = await readJsonBody(req);
    const update = {};
    if (body.mode !== undefined) { if (!['policies', 'agent'].includes(body.mode)) bad('mode must be policies or agent'); update.mode = body.mode; }
    if (body.permissionSet !== undefined) {
      if (!setsOf(await loadConfig()).some(set => set.id === body.permissionSet)) bad('no such permission set');
      update.permissionSet = body.permissionSet;
    }
    if (body.dryRun !== undefined) { if (typeof body.dryRun !== 'boolean') bad('dryRun must be true or false'); update.dryRun = body.dryRun; }
    try { const config = await saveAgent(update); sendJson(res, 200, { ok: true, ...agentSummary(config) }); }
    catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'PUT' && path === '/api/agent/settings') {
    const body = await readJsonBody(req);
    const update = {};
    for (const key of SETTING_KEYS) if (key in body) update[key] = body[key] === '' ? null : body[key];
    if (update.model === null) update.model = undefined;
    if (update.effort === null) update.effort = undefined;
    try { const config = await saveAgent(update); sendJson(res, 200, { ok: true, settings: agentSettings(config) }); }
    catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'GET' && path === '/api/agent/catalog') {
    sendJson(res, 200, { tools: TOOLS, always: ALWAYS_ALLOWED, starter: STARTER_SETS });
    return true;
  }
  if (method === 'GET' && path === '/api/agent/sets') {
    const config = await loadConfig();
    sendJson(res, 200, { sets: setsOf(config), current: currentSet(config).id, usingStarter: config.agent?.permissionSets === undefined });
    return true;
  }
  if (method === 'PUT' && path === '/api/agent/sets') {
    const { sets } = await readJsonBody(req, 262_144);
    try { validateSets(sets); } catch (error) { bad(error.message); }
    const config = await loadConfig();
    // The set in use can't be deleted (round 4).
    const inUse = currentSet(config).id;
    if (!sets.some(set => set.id === inUse)) bad(`"${currentSet(config).name}" is in use; choose another set before deleting it.`);
    try { await saveAgent({ permissionSets: sets }); } catch (error) { bad(error.message); }
    sendJson(res, 200, { ok: true, sets });
    return true;
  }
  if (path === '/api/agent/file') {
    const name = method === 'GET' ? url.searchParams.get('name') : null;
    if (method === 'GET') {
      if (!HOME_FILES.includes(name)) bad('unknown file');
      sendJson(res, 200, { name, text: readHomeFile(name) });
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, 2_000_000);
      if (!HOME_FILES.includes(body.name)) bad('unknown file');
      // Saving overwrites, even if the agent changed the file meanwhile (user, round 4).
      try { sendJson(res, 200, { ok: true, commit: writeHomeFile(body.name, body.text) }); } catch (error) { bad(error.message); }
      return true;
    }
  }
  if (method === 'GET' && path === '/api/agent/history') {
    const name = url.searchParams.get('name');
    if (!HOME_FILES.includes(name)) bad('unknown file');
    sendJson(res, 200, { versions: history(name) });
    return true;
  }
  if (method === 'GET' && path === '/api/agent/diff') {
    try { sendJson(res, 200, { diff: diff(url.searchParams.get('rev'), url.searchParams.get('name')) }); } catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'POST' && path === '/api/agent/restore') {
    const { name, rev } = await readJsonBody(req);
    try { sendJson(res, 200, { ok: true, commit: restore(rev, name) }); } catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'GET' && path === '/api/agent/sessions') {
    sendJson(res, 200, listTranscripts(Math.min(Number(url.searchParams.get('limit')) || 200, 1000)));
    return true;
  }
  if (method === 'GET' && path === '/api/agent/transcript') {
    try { sendJson(res, 200, readTranscript(url.searchParams.get('session'), Number(url.searchParams.get('offset')) || 0)); } catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'GET' && path === '/api/agent/transcript/stream') {
    // Live streaming (round 4): records as server-sent events while the session's file grows.
    // The dashboard reads it with fetch (EventSource can't send the token).
    const id = url.searchParams.get('session');
    if (!SESSION_ID.test(id || '') || !existsSync(join(SESSIONS_DIR, id + '.jsonl'))) bad('no such session');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    let offset = Number(url.searchParams.get('offset')) || 0, closed = false, lastSize = -1, idleSince = Date.now();
    const send = () => {
      if (closed) return;
      try {
        const size = statSync(join(SESSIONS_DIR, id + '.jsonl')).size;
        if (size !== lastSize) {
          lastSize = size;
          const { records, offset: next } = readTranscript(id, offset);
          if (records.length) { res.write(`data: ${JSON.stringify({ records, offset: next })}\n\n`); idleSince = Date.now(); }
          offset = next;
          if (records.some(record => record.type === 'end')) { res.write('event: end\ndata: {}\n\n'); return stop(); }
        } else if (Date.now() - idleSince > 15_000) { res.write(': keep-alive\n\n'); idleSince = Date.now(); }
      } catch { stop(); }
    };
    const timer = setInterval(send, 400);
    const stop = () => { if (closed) return; closed = true; clearInterval(timer); try { res.end(); } catch {} };
    req.on('close', stop);
    res.on('close', stop);
    send();
    return true;
  }
  if (method === 'GET' && path === '/api/agent/requests') {
    sendJson(res, 200, pendingRequests());
    return true;
  }
  if (method === 'POST' && path === '/api/agent/requests/answer') {
    const body = await readJsonBody(req);
    try { answerRequest(body.id, body); } catch (error) { bad(error.message); }
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (method === 'POST' && path === '/api/agent/timers/cancel') {
    const { id } = await readJsonBody(req);
    try { sendJson(res, 200, { ok: true, ...requestTimerCancel(id, { monitorRunning: await monitorRunning(), log: logEventToLatest }) }); } catch (error) { bad(error.message); }
    return true;
  }
  if (method === 'POST' && path === '/api/agent/handover/dismiss') {
    dismissHandover();
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}
