// Core library: automate Microsoft Teams on the web, in the monitor's own Chrome window
// (src/teams-browser.mjs), over the Chrome DevTools Protocol. getChatSession() starts
// the window when it isn't running.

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
 * it, and return the session. Restarts Teams with the debug port if it isn't
 * reachable. readOpenChat still needs a chat to be open — readChat()
 * opens one itself.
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

/**
 * List every chat/channel row visible in the left rail, in order.
 * Returns [{ name, index }]. Names are the reliable identifier (row ids are
 * session-generated and not stable).
 */
export async function listChats(session) {
  return await evalOnPage(
    session,
    `(() => {
      const rows = [...document.querySelectorAll('[role="treeitem"]')];
      const seen = new Set();
      const out = [];
      for (const r of rows) {
        // A real chat/channel row is a leaf (no nested treeitems) with a last-message
        // timestamp. This cleanly excludes section headers (Favorites/Chats/Teams),
        // quick views (Mentions/Discover/Drafts) and actions (See more/Join communities).
        if (r.querySelector('[role="treeitem"]')) continue; // has children -> section header
        if (!r.querySelector('time')) continue; // no timestamp -> not a chat
        const name = (r.innerText || '').split('\\n')[0].replace(/\\s+/g, ' ').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push({ name, index: out.length });
      }
      return out;
    })()`
  );
}

/**
 * Toggle the rail's "Unread" quick filter to `on`, returning the previous state
 * so the caller can restore it. Uses Teams' own first-class filter rather than
 * brittle per-row unread styling.
 */
export async function setUnreadFilter(session, on) {
  return await evalOnPage(
    session,
    `(() => {
      const btn = [...document.querySelectorAll('button,[role="button"]')]
        .find(b => /^unread/i.test(b.getAttribute('aria-label') || ''));
      if (!btn) return { ok: false, reason: 'no-unread-button' };
      const wasOn = btn.getAttribute('aria-pressed') === 'true';
      if (wasOn !== ${Boolean(on)}) btn.click();
      return { ok: true, wasOn };
    })()`
  );
}

/**
 * Open a chat by its display name (clicks the matching rail row).
 * Returns true if a row was found and clicked. Matches exact name first,
 * then a case-insensitive startsWith fallback. exact:true requires one exact leaf row.
 */
// With a threadId, the row is found by Teams' chat ID: names like "Teams meeting" repeat.
export async function openChat(session, name, { exact = false, threadId = null } = {}) {
  return await evalOnPage(
    session,
    `(() => {
      const target = ${JSON.stringify(name)}.toLowerCase();
      const threadId = ${JSON.stringify(threadId)};
      const rowId = (r) => (r.getAttribute('data-fui-tree-item-value') || r.querySelector('[data-fui-tree-item-value]')?.getAttribute('data-fui-tree-item-value') || '').split('/').pop().split('|').pop();
      const rows = [...document.querySelectorAll('[role="treeitem"]')];
      const rowName = (r) => (r.innerText || '').split('\\n')[0].replace(/\\s+/g, ' ').trim();
      const matches = rows.filter(r => !r.querySelector('[role="treeitem"]') && (threadId ? rowId(r) === threadId : rowName(r).toLowerCase() === target));
      if (${exact} && matches.length !== 1) return false;
      let row = matches[0] || (${!exact} && rows.find(r => rowName(r).toLowerCase().startsWith(target)));
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      // Not the row's action toolbar (shown on hover) or its hidden focus helpers: clicking those doesn't open the chat.
      const clickable = [...row.querySelectorAll('[role="button"], a, [tabindex]')]
        .find(el => !el.hasAttribute('data-tabster-dummy') && !el.closest('[role="toolbar"]')) || row;
      clickable.click();
      return true;
    })()`
  );
}

/** Read message metadata from the page's DOM (also serialized into the CDP page). */
export function readOpenChatFromDocument(doc, limit = 15) {
  const nodes = [...doc.querySelectorAll('[data-tid="chat-pane-message"]')];
  const count = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 15;
  return (count ? nodes.slice(-count) : []).map((n) => {
    const author = n.querySelector('[data-tid="message-author-name"]')?.innerText?.trim() || null;
    const time = n.querySelector('time')?.getAttribute('datetime') || null;
    const id = n.getAttribute('data-mid') || null;
    const reactions = [...n.querySelectorAll('[data-tid="diverse-reaction-pill-button"]')].flatMap(el => {
      const emoji = el.querySelector('[itemtype="http://schema.skype.com/Emoji"]');
      const label = (el.innerText || '').trim();
      const count = Number(label.match(/^(\d+)\s/)?.[1]);
      const key = emoji?.getAttribute('itemid');
      if (!key || !Number.isInteger(count) || count < 1) return [];
      return [{ key, emoji: emoji.getAttribute('alt') || key, count, self: el.getAttribute('aria-pressed') === 'true' }];
    });
    // Teams' own message object (React props on the element) knows who each mention
    // points to; the label shown may be shortened ("Dana" for Dana Cohen).
    const fiberKey = Object.keys(n).find((key) => key.startsWith('__reactFiber'));
    let data = null;
    for (let fiber = fiberKey && n[fiberKey], hops = 0; fiber && hops < 25 && !data; fiber = fiber.return, hops++) {
      if (fiber.memoizedProps?.message?.fromUserId) data = fiber.memoizedProps.message;
    }
    // Teams uses this schema.org-style marker for a real mention. Plain text,
    // including names prefixed with @, is deliberately not interpreted as one.
    const labels = [...n.querySelectorAll('[itemtype="http://schema.skype.com/Mention"]')]
      .map((el) => (el.innerText || '').trim().replace(/^@\s*/, ''))
      .filter(Boolean);
    let mentions = labels.map((name) => ({ id: null, name }));
    if (Array.isArray(data?.mentions) && data.mentions.length) {
      // Teams sometimes splits one full-name mention into an entry per word: one person.
      const people = new Map();
      for (const m of [...data.mentions].sort((a, b) => Number(a?.itemId) - Number(b?.itemId))) {
        const name = String(m?.displayName ?? '').trim().replace(/^@\s*/, '');
        if (!m?.userId || !name) continue;
        const known = people.get(m.userId);
        if (known) known.name += ' ' + name;
        else people.set(m.userId, { id: m.userId, name, type: m.mentionType || null });
      }
      if (people.size) mentions = [...people.values()];
    }
    const clone = n.cloneNode(true);
    clone.querySelectorAll('[data-tid="message-author-name"], time, [data-tid="diverse-reaction-summary"]').forEach((el) => el.remove());
    // Where the page gives each mention its item ID, adjacent mentions of one person are
    // one name split per word ("Snow," "Bob" "R" "(QA)"); a later mention of them is another.
    const itemData = new Map((Array.isArray(data?.mentions) ? data.mentions : []).map((m) => [String(m?.itemId), m]));
    const runs = [];
    for (const el of clone.querySelectorAll('[itemtype="http://schema.skype.com/Mention"]')) {
      const item = itemData.get(String(el.getAttribute('itemid')));
      const user = item?.userId || null;
      const word = String(item?.displayName ?? el.innerText ?? '').trim().replace(/^@\s*/, '');
      const gap = el.previousSibling;
      const spaceOnly = !!gap && gap.nodeType === 3 && !gap.textContent.trim();
      const last = runs[runs.length - 1];
      if (user && last?.user === user && (spaceOnly ? gap.previousSibling : gap) === last.els[last.els.length - 1]) {
        last.els.push(el); last.words.push(word);
        if (spaceOnly) last.gaps.push(gap);
        continue;
      }
      runs.push({ user, els: [el], words: [word], gaps: [] });
    }
    const runName = new Map();
    for (const run of runs) if (run.user && !runName.has(run.user)) runName.set(run.user, run.words.filter(Boolean).join(' '));
    if (runName.size) mentions = mentions.map((m) => (m.id && runName.has(m.id) ? { ...m, name: runName.get(m.id) } : m));
    // Preserve mention semantics in plain-text history without touching Teams' DOM.
    for (const run of runs) {
      const name = run.user ? run.words.filter(Boolean).join(' ') : (run.els[0].innerText || '').trim().replace(/^@\s*/, '');
      run.els.forEach((el, index) => { el.textContent = index === 0 && name ? '@' + name : ''; });
      run.gaps.forEach((gap) => gap.remove());
    }
    // A file card's text is its name and preview; list the names on their own lines instead.
    const files = [];
    for (const grid of clone.querySelectorAll('[data-tid="file-attachment-grid"]')) {
      for (const card of grid.querySelectorAll('[role="group"]')) { const name = (card.getAttribute('aria-label') || '').trim(); if (name) files.push(name); }
      grid.remove();
    }
    const text = [(clone.innerText || '').trim(), ...files.map((name) => `Attachment: ${name}`)].filter(Boolean).join('\n');
    // Teams on the web shows the author and time outside the message element; its
    // message object has both.
    return { id, author: author || (typeof data?.imDisplayName === 'string' && data.imDisplayName.trim()) || null,
      authorId: data?.fromUserId || null, time: time || (typeof data?.originalArrivalTime === 'string' && data.originalArrivalTime) || null,
      text, mentions, reactions };
  });
}

/**
 * Read the most recent messages from the currently-open chat.
 * Returns [{ author, authorId, time (ISO), text, mentions }]. mentions is
 * [{ id, name, type }]: Teams' user ID for each mentioned person (null when Teams'
 * message data is unavailable) and the label shown; text prefixes mentions with @.
 * Plain body text is not inferred as mention metadata.
 */
export async function readOpenChat(session, limit = 15) {
  const reader = readOpenChatFromDocument.toString();
  return await evalOnPage(session, `(${reader})(document, ${JSON.stringify(limit)})`);
}

export async function readMessages(limit = 15, port = teamsPort()) {
  const session = await getChatSession(port);
  try {
    return await readOpenChat(session, limit);
  } finally {
    session.close();
  }
}
