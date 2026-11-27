// Phase 1 — monitor engine.
// Enumerate chats, find which are unread (via Teams' own "Unread" filter), and
// read the recent messages of a given chat. All over a single CDP session.
//
// The Unread filter is switched on and LEFT on for the whole monitor session —
// Teams isn't used for anything else while the monitor runs, so there's no
// restore-on-exit (and none on a crash either).
//
// Opening a chat can mark it read, but is not reliable for an already-open chat.
// The orchestrator explicitly acknowledges after durable capture.

import {
  getChatSession,
  listChats,
  setUnreadFilter,
  openChat,
  readOpenChat,
  evalOnPage,
} from "./teams.mjs";
import { unreadChatsOnSession, markReadOnSession } from './teams-read-state.mjs';

const settle = (ms = 600) => new Promise((r) => setTimeout(r, ms));

/**
 * Return chats that currently have unread messages, as [{ name, threadId }].
 * Ensures the rail's "Unread" filter is on (it stays on for the whole session —
 * see file header) and snapshots the filtered rail. Read-only w.r.t. message
 * content (does not open chats).
 */
export async function getUnreadChats(port) {
  const session = await getChatSession(port);
  try {
    return await unreadChatsOnSession(session);
  } finally {
    session.close();
  }
}

/** List every chat in the rail (unfiltered). */
export async function getAllChats(port) {
  const session = await getChatSession(port);
  try {
    return await listChats(session);
  } finally {
    session.close();
  }
}

// Runs inside Teams. Leaf rail rows with a timestamp are chats; the tree value's
// last segment is the chat's thread ID.
export function chatRowsFromDocument(doc) {
  return [...doc.querySelectorAll('[role="treeitem"]')]
    .filter(row => !row.querySelector('[role="treeitem"]') && row.querySelector('time'))
    .map(row => {
      const value = row.getAttribute('data-fui-tree-item-value') || '';
      return { name: (row.innerText || '').split('\n')[0].replace(/\s+/g, ' ').trim(), threadId: value.split('/').pop().split('|').pop() || null };
    });
}

// Runs inside Teams. Returns the filter's previous state, or null if it is missing.
function setChatsFilterInDocument(doc, on) {
  const button = [...doc.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || '') === 'Chats');
  if (!button) return null;
  const was = button.getAttribute('aria-pressed') === 'true';
  if (was !== on) button.click();
  return was;
}

// Runs inside Teams. The Chats view lists recent chats and loads older ones in pages.
function clickSeeMoreInDocument(doc) {
  const more = [...doc.querySelectorAll('[role="treeitem"],button')].find(b => /^see more/i.test((b.innerText || '').trim()));
  if (!more) return false;
  more.click();
  return true;
}

/**
 * Every chat, as [{ name, threadId }]. Turns the Unread filter off and Teams'
 * Chats filter on (verified live: 22 recent chats, then "See more" pages up to
 * all 66), then puts both filters back. Takes several seconds; the orchestrator
 * runs it between polls. Rows keep Teams' order (most recent first).
 * `cancelled()` is checked between steps; when it returns true the load stops
 * with an error whose `cancelled` is true, and the filters are still restored.
 */
export async function getFullChatList(port, cancelled = () => false) {
  const session = await getChatSession(port);
  let chatsFilterWas = null;
  const pause = async ms => {
    await settle(ms);
    if (cancelled()) throw Object.assign(new Error('Chat list reload cancelled'), { cancelled: true });
  };
  try {
    if (!(await setUnreadFilter(session, false)).ok) throw new Error('Teams Unread filter unavailable');
    await pause(800);
    chatsFilterWas = await evalOnPage(session, `(${setChatsFilterInDocument})(document, true)`);
    if (chatsFilterWas === null) throw new Error('Teams Chats filter unavailable');
    await pause(1200);
    const chats = new Map();
    const collect = async () => {
      const rows = await evalOnPage(session, `(${chatRowsFromDocument})(document)`);
      for (const row of rows) if (row.threadId && row.name) chats.set(row.threadId, row);
      return rows.length;
    };
    let shown = await collect();
    for (let page = 0; page < 50 && await evalOnPage(session, `(${clickSeeMoreInDocument})(document)`); page++) {
      // Wait for the next page to render rather than a fixed pause.
      for (let waited = 0; waited < 8000; waited += 300) {
        await pause(300);
        const now = await collect();
        if (now !== shown) { shown = now; break; }
      }
    }
    return [...chats.values()];
  } finally {
    try { if (chatsFilterWas === false) await evalOnPage(session, `(${setChatsFilterInDocument})(document, false)`); } catch { /* best effort */ }
    try { await setUnreadFilter(session, true); } catch { /* the next poll reapplies it */ }
    session.close();
  }
}

/**
 * Open `name` and read its recent messages. Returns { chat, messages }.
 * Opening may mark read, but does not guarantee it. markChatRead verifies it.
 */
export async function readChat(name, limit = 20, port, threadId = null) {
  const session = await getChatSession(port);
  let restoreFilter = null;
  try {
    let opened = await openChat(session, name, { exact: true, threadId });
    if (!opened) {
      // A reaction-only revisit may target a chat that no longer appears as unread.
      const r = await setUnreadFilter(session, false);
      if (r.ok) restoreFilter = r.wasOn;
      await settle(500);
      opened = await openChat(session, name, { exact: true, threadId });
      if (!opened) {
        await setUnreadFilter(session, true);
        await settle(500);
        opened = await openChat(session, name, { exact: true, threadId });
      }
    }
    if (!opened) throw new Error(`Chat not found in rail: "${name}"`);
    // Wait until the message pane reflects the newly opened chat.
    let confirmed = false;
    for (let i = 0; i < 10; i++) {
      const ready = await evalOnPage(
        session,
        `!!document.querySelector('[data-tid="message-pane-list-viewport"]') && (document.querySelector('[data-tid="chat-title"]')?.innerText || '').replace(/\\s+/g,' ').trim().toLowerCase() === ${JSON.stringify(name.replace(/\s+/g, ' ').trim().toLowerCase())}`
      );
      if (ready) { confirmed = true; break; }
      await settle(300);
    }
    if (!confirmed) throw new Error('Exact chat header could not be verified');
    // A chat can reopen at its saved scroll position, above the newest messages.
    const moved = await evalOnPage(session, `(() => {
      const pane = document.querySelector('[data-tid="message-pane-list-viewport"]');
      if (pane.scrollHeight - pane.clientHeight - pane.scrollTop < 4) return false;
      pane.scrollTop = pane.scrollHeight; return true;
    })()`);
    if (moved) await settle(300);
    const messages = await readOpenChat(session, limit);
    return { chat: name, messages };
  } finally {
    // Restore the rail filter if we changed it, so we don't leave the user's UI filtered.
    if (restoreFilter !== null) {
      try { await setUnreadFilter(session, restoreFilter); } catch { /* ignore */ }
    }
    session.close();
  }
}

/** Acknowledge only the unchanged, durably captured tail of the exact open chat. */
export async function markChatRead(name, receipt, port, guard, threadId = null) {
  const session = await getChatSession(port);
  try { return await markReadOnSession(session, name, receipt, guard, threadId); }
  finally { session.close(); }
}
