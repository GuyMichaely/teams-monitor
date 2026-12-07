// The monitor's own Teams window (Teams on the web in Chrome, src/teams-browser.mjs) over
// the Chrome DevTools Protocol: start it when it isn't running, and run read-only code in
// its page (Teams' local cache). Nothing here clicks or types in Teams.

import { launchBrowser, openTeamsTab, teamsPort } from './teams-browser.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Open a CDP websocket to a specific target and return a small send() helper. */
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const msgId = ++id;
      // Teams' renderer sometimes stalls for a couple of seconds; 1.5s failed a poll every half hour or so.
      const timer = setTimeout(() => { pending.delete(msgId); reject(new Error('Teams CDP command timed out')); }, 5000);
      pending.set(msgId, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id: msgId, method, params })); }
      catch (error) { clearTimeout(timer); pending.delete(msgId); reject(error); }
    });
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject, timer } = pending.get(m.id);
      clearTimeout(timer);
      pending.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    }
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('Teams CDP connection timed out')); ws.close(); }, 1000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Teams CDP connection failed')); }, { once: true });
  });
  ws.addEventListener('close', () => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('Teams CDP closed')); } pending.clear(); });
  return { send, ready, close: () => ws.close() };
}

// Teams on the web; it may still redirect through its older address.
const isTeamsPage = (t) => t.type === "page" && /^https:\/\/teams\.(cloud\.microsoft|microsoft\.com)\//.test(t.url);
const isSignInPage = (t) => t.type === "page" && /^https:\/\/login\.(microsoftonline\.com|live\.com)\//.test(t.url);

/** Fetch the CDP target list, or null if the debug port isn't reachable. */
async function listTargets(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/**
 * Make sure the monitor's Teams window is open with Teams in it: start the window,
 * or open a Teams tab in it, and wait up to 2 minutes for Teams to load.
 */
export async function ensureTeams(port = teamsPort()) {
  let targets = await listTargets(port);
  if (targets?.some(isTeamsPage)) return;
  if (!targets) launchBrowser(port);
  else if (!targets.some(isSignInPage)) await openTeamsTab(port);
  // Loading passes through the sign-in page briefly; one that stays needs the user.
  const signIn = () => new Error("Teams needs you to sign in: use the monitor's Teams window (Chrome) on this PC.");
  const deadline = Date.now() + 120_000;
  let signInSince = null;
  while (Date.now() < deadline) {
    await sleep(2000);
    targets = await listTargets(port);
    if (targets?.some(isTeamsPage)) return;
    signInSince = targets?.some(isSignInPage) ? signInSince ?? Date.now() : null;
    if (signInSince && Date.now() - signInSince > 30_000) throw signIn();
  }
  throw new Error(`Teams did not open in the monitor's window (debug port ${port}) within 2 minutes.`);
}

/**
 * Find the main Teams app window (has the chat rail or an open chat), connect to
 * it, and return the session. Starts the window if it isn't reachable.
 */
export async function getChatSession(port = teamsPort()) {
  if (!(await listTargets(port))?.some(isTeamsPage)) {
    await ensureTeams(port);
  }
  // Find the main app window. After a (re)launch the UI takes a while to render
  // the rail, so poll rather than failing on the first empty check.
  const deadline = Date.now() + 5000;
  for (;;) {
    const pages = ((await listTargets(port)) || []).filter(isTeamsPage);
    for (const p of pages) {
      let c;
      try {
        c = connect(p.webSocketDebuggerUrl);
        await c.ready;
        await c.send("Runtime.enable");
        const r = await c.send("Runtime.evaluate", {
          expression: `!!(document.querySelector('[data-tid="ckeditor"]') || document.querySelector('[role="treeitem"]'))`,
          returnByValue: true,
        });
        if (r?.result?.value === true) return c;
        c.close();
      } catch {
        c?.close();
        // Page mid-reload — skip it this round.
      }
    }
    if (Date.now() > deadline) break;
    await sleep(250);
  }
  throw new Error("No Teams app window was found (no chat rail, no open chat).");
}

export async function evalOnPage(session, expression) {
  const r = await session.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || "in-page evaluation failed");
  }
  return r.result.value;
}
