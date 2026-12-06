// Teams' sign-in, reused for the agent's own calls to Teams' services.
//
// Teams signs each request with a bearer token per service (chat service, people,
// search, SharePoint, Graph), about a day long, with no cookies (measured December 6,
// 2026). The monitor watches Teams' own requests over the debug port and keeps the
// newest token per service; our calls send it with the headers Teams sends. The user
// allowed keeping tokens on disk and in logs (December 6, 2026), so they survive a
// restart in data/teams-tokens.json.
//
// When a needed token is missing or expired, refresh() reloads the Teams page: Teams
// signs in again and calls its services, and the watcher picks up the new tokens.
// While the user uses Teams, or the monitor opens chats, tokens stay fresh on their own.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './local-paths.mjs';
import { DEFAULT_PORT } from './teams.mjs';

export const TOKENS_FILE = join(DATA_DIR, 'teams-tokens.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Teams' own host: the desktop app and the web use teams.microsoft.com; teams.cloud.microsoft is its newer web address.
const TEAMS_HOST = /^teams\.(microsoft\.com|cloud\.microsoft)$/;
const isTeamsUrl = url => { try { return TEAMS_HOST.test(new URL(url).host); } catch { return false; } };

// Which service a request belongs to, and the base URL our calls use for it.
export function classifyRequest(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const { host, pathname, origin } = parsed;
  const chat = pathname.match(/^(\/api\/chatsvc\/[^/]+)\//);
  if (TEAMS_HOST.test(host) && chat) return { service: 'chatsvc', base: origin + chat[1] };
  const mt = pathname.match(/^(\/api\/mt\/[^/]+)\//);
  if (TEAMS_HOST.test(host) && mt) return { service: 'mt', base: origin + mt[1] };
  if (host === 'substrate.office.com') return { service: 'substrate', base: origin };
  if (host.endsWith('-my.sharepoint.com')) return { service: 'onedrive', base: origin };
  if (host.endsWith('.sharepoint.com')) return { service: 'sharepoint', base: origin };
  if (host === 'graph.microsoft.com') return { service: 'graph', base: origin };
  return null;
}

/** A JWT's claims, or null. Only claims are read; the signature is the service's business. */
export function jwtClaims(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

// Headers Teams adds besides the token; our calls send the same ones.
const KEEP_HEADER = /^(x-ms-|behavioroverride$|clientinfo$|x-client-)/i;
const SKIP_HEADER = /^(x-ms-request-id|x-ms-session-id|x-ms-correlation-id|x-ms-request-priority)$/i;

export function createTeamsAuth({ port = DEFAULT_PORT, file = TOKENS_FILE, log = () => {} } = {}) {
  let tokens = {};
  try { tokens = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { tokens = {}; }
  const attached = new Map(); // targetId -> socket
  let timer = null, stopped = true;
  const waiters = new Set();

  function persist() {
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const temporary = file + '.' + process.pid + '.tmp';
      writeFileSync(temporary, JSON.stringify(tokens, null, 2) + '\n');
      renameSync(temporary, file);
    } catch { /* the in-memory copy still works */ }
  }

  /** Record what a Teams request carried. Returns true when it was a newer token. */
  function observe(url, headers = {}) {
    const kind = classifyRequest(url);
    if (!kind) return false;
    const auth = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
    const token = /^bearer\s+(\S+)/i.exec(String(auth || ''))?.[1];
    if (!token) return false;
    const claims = jwtClaims(token);
    const exp = claims?.exp ? claims.exp * 1000 : Date.now() + 30 * 60_000;
    const current = tokens[kind.service];
    if (current && current.token === token) { current.seenAt = new Date().toISOString(); return false; }
    if (current && current.exp > exp) return false;
    const extra = Object.fromEntries(Object.entries(headers).filter(([key]) => KEEP_HEADER.test(key) && !SKIP_HEADER.test(key)));
    tokens[kind.service] = { token, exp, aud: claims?.aud || null, scp: claims?.scp || null, oid: claims?.oid || null, base: kind.base,
      headers: extra, capturedAt: new Date().toISOString(), seenAt: new Date().toISOString() };
    persist();
    for (const waiter of waiters) waiter();
    return true;
  }

  function attach(target) {
    if (attached.has(target.id)) return;
    let ws;
    try { ws = new WebSocket(target.webSocketDebuggerUrl); } catch { return; }
    attached.set(target.id, ws);
    const pending = new Map(); // session + requestId -> url
    let nextId = 0;
    const send = (method, params = {}, sessionId) => {
      try { ws.send(JSON.stringify({ id: ++nextId, method, params, ...(sessionId ? { sessionId } : {}) })); } catch {}
    };
    // Teams on the web calls its services from dedicated workers that /json/list doesn't
    // offer usefully; auto-attaching through the page reaches them (and their own workers).
    const autoAttach = sessionId => send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    ws.addEventListener('open', () => {
      send('Network.enable');
      if (target.type === 'page') autoAttach();
    });
    ws.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.method === 'Target.attachedToTarget') {
        const { sessionId } = message.params;
        send('Network.enable', {}, sessionId);
        autoAttach(sessionId);
      } else if (message.method === 'Network.requestWillBeSent') {
        const { requestId, request } = message.params;
        if (!classifyRequest(request.url)) return;
        // Requests from workers carry their headers here; ExtraInfo may never come.
        if (!observe(request.url, request.headers)) pending.set(`${message.sessionId || ''}/${requestId}`, request.url);
        if (pending.size > 500) pending.clear();
      } else if (message.method === 'Network.requestWillBeSentExtraInfo') {
        const key = `${message.sessionId || ''}/${message.params.requestId}`;
        const url = pending.get(key);
        if (url) { pending.delete(key); observe(url, message.params.headers); }
      }
    });
    const drop = () => { if (attached.get(target.id) === ws) attached.delete(target.id); };
    ws.addEventListener('close', drop);
    ws.addEventListener('error', drop);
  }

  async function scan() {
    let targets;
    try {
      const response = await fetch(`http://localhost:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      targets = await response.json();
    } catch { return; }
    const live = new Set();
    for (const target of targets) {
      if (!['page', 'worker', 'service_worker', 'shared_worker'].includes(target.type)) continue;
      if (!isTeamsUrl(target.url)) continue;
      live.add(target.id);
      attach(target);
    }
    for (const [id, ws] of attached) if (!live.has(id)) { try { ws.close(); } catch {} attached.delete(id); }
  }

  return {
    observe,
    start() {
      if (!stopped) return;
      stopped = false;
      scan();
      timer = setInterval(scan, 10_000);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const ws of attached.values()) { try { ws.close(); } catch {} }
      attached.clear();
    },
    /** The token record for a service if it is valid for at least minValidMs more. */
    get(service, minValidMs = 120_000) {
      const record = tokens[service];
      return record && record.exp - Date.now() > minValidMs ? record : null;
    },
    /** The signed-in user's Teams ID (8:orgid:<object id>), from any token's claims. */
    me() {
      const oid = Object.values(tokens).map(record => record.oid || jwtClaims(record.token)?.oid).find(Boolean);
      return oid ? `8:orgid:${oid}` : null;
    },
    /** A service refused the token (HTTP 401): forget it, so the next call refreshes. */
    invalidate(service) {
      if (tokens[service]) { tokens[service].exp = 0; persist(); }
    },
    /** Everything known, without the tokens themselves. */
    status() {
      return Object.fromEntries(Object.entries(tokens).map(([service, record]) => [service, {
        valid: record.exp > Date.now(), exp: new Date(record.exp).toISOString(), capturedAt: record.capturedAt, aud: record.aud, scp: record.scp }]));
    },
    /** Wait until a valid token for service appears, or timeoutMs passes. */
    async waitFor(service, timeoutMs, after = 0) {
      const ready = () => { const record = tokens[service]; return record && record.exp > Date.now() + 60_000 && Date.parse(record.capturedAt) >= after ? record : null; };
      if (ready()) return ready();
      return await new Promise(resolve => {
        const finish = value => { clearTimeout(timeout); waiters.delete(check); resolve(value); };
        const check = () => { const record = ready(); if (record) finish(record); };
        const timeout = setTimeout(() => finish(null), timeoutMs);
        waiters.add(check);
      });
    },
    /**
     * Reload the Teams page so Teams signs in again and calls its services. The watcher
     * re-attaches to the new page and worker. Resolves with the new token for service, or null.
     */
    async refresh(service = 'chatsvc', { timeoutMs = 90_000 } = {}) {
      const started = Date.now();
      let targets = [];
      try { targets = await (await fetch(`http://localhost:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json(); } catch {}
      const page = targets.find(target => target.type === 'page' && isTeamsUrl(target.url) && /\/v2\//.test(target.url))
        || targets.find(target => target.type === 'page' && isTeamsUrl(target.url));
      if (!page) throw new Error('Teams is not reachable on its debug port');
      log({ kind: 'teams_signin_refresh', service });
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        const fail = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('Teams page reload timed out')); }, 5000);
        ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Page.reload', params: {} })));
        ws.addEventListener('message', event => { if (JSON.parse(event.data).id === 1) { clearTimeout(fail); try { ws.close(); } catch {} resolve(); } });
        ws.addEventListener('error', () => { clearTimeout(fail); reject(new Error('Teams page connection failed')); });
      });
      // The reloaded page has new workers; attach as soon as they appear.
      const deadline = started + timeoutMs;
      const found = this.waitFor(service, timeoutMs, started);
      while (Date.now() < deadline) {
        await scan();
        const record = tokens[service];
        if (record && Date.parse(record.capturedAt) >= started) return record;
        const done = await Promise.race([found, sleep(1500).then(() => undefined)]);
        if (done) return done;
        if (done === null) break;
      }
      return this.get(service, 60_000);
    },
  };
}
