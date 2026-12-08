// The agent's reads from Teams' local cache (IndexedDB), run inside the Teams page.
// Read-only and click-free, so they never get in the poll's way (round 2: the cache
// first, Teams' web API for older history).
//
// Messages live in replychain-manager, stores "replychains" and "replychains-2" (both
// in use, December 6, 2026), one record per reply chain keyed [conversationId,
// replyChainId] with an index on [conversationId, latestDeliveryTime]; each chain's
// messageMap holds its messages. Chats are in conversation-manager.

import { teamsPageSession, evalOnPage } from '../teams.mjs';

// ---- functions evaluated in the Teams page (they must be self-contained) ----------

export async function cacheQueryInDocument(op, args) {
  const open = name => new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.transaction.abort(); // never create a database
  });
  const done = request => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const names = (await indexedDB.databases()).map(d => d.name);
  const find = part => names.find(name => name.includes(part));
  // Only the fields the agent's format needs.
  const trim = m => ({
    id: m.id, conversationId: m.conversationId, messageType: m.messageType, content: m.content, originalArrivalTime: m.originalArrivalTime,
    creator: m.creator, imDisplayName: m.imDisplayName, clientMessageId: m.clientMessageId, version: m.version, isSentByCurrentUser: m.isSentByCurrentUser,
    deletionInfo: m.deletionInfo, properties: m.properties && { mentions: m.properties.mentions, files: m.properties.files, emotions: m.properties.emotions,
      deletetime: m.properties.deletetime, edittime: m.properties.edittime, qtdMsgs: m.properties.qtdMsgs },
  });
  const chainStores = async (db, query) => {
    const out = [];
    for (const store of db.objectStoreNames) {
      if (!store.startsWith('replychains')) continue;
      out.push(...await query(db.transaction(store).objectStore(store)));
    }
    return out;
  };
  // Messages of chains, newest version of each message wins.
  const messagesOf = chains => {
    const byId = new Map();
    for (const chain of chains) for (const m of Object.values(chain.messageMap || {})) {
      if (!m?.id) continue;
      const known = byId.get(m.id);
      if (!known || Number(m.version || 0) >= Number(known.version || 0)) byId.set(m.id, m);
    }
    return [...byId.values()];
  };
  const textOf = html => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

  if (op === 'conversations') {
    const db = await open(find(':conversation-manager:react-web-client:'));
    try {
      const all = await done(db.transaction('conversations').objectStore('conversations').getAll());
      return all.filter(c => /@(thread\.v2|unq\.gbl\.spaces)$|^48:notes$/.test(c.id || '')).map(c => ({
        id: c.id, topic: String(c.threadProperties?.topic || '').trim() || null, title: c.chatTitle?.shortTitle || null,
        threadType: c.threadProperties?.threadType || null, members: (c.members || []).map(m => m.id).filter(Boolean),
        people: (c.chatTitle?.avatarUsersInfo || []).map(u => ({ id: u.mri, name: u.displayName })).filter(p => p.id && p.name),
        lastMessageTime: Number(c.lastMessageTimeUtc) || 0, consumptionHorizon: c.properties?.consumptionhorizon || null,
        hidden: c.properties?.ishidden === 'true' || c.properties?.isHidden === true,
      }));
    } finally { db.close(); }
  }
  const db = await open(find(':replychain-manager:react-web-client:'));
  try {
    if (op === 'messages') {
      const { chat } = args, before = args.before ?? Infinity, after = args.after ?? 0, limit = args.limit ?? 30;
      const chains = await chainStores(db, store => done(store.index('latestDeliveryTimeByConversationId').getAll(IDBKeyRange.bound([chat, 0], [chat, 9e15]))));
      const messages = messagesOf(chains).filter(m => Number(m.originalArrivalTime) < before && Number(m.originalArrivalTime) > after)
        .sort((a, b) => Number(a.originalArrivalTime) - Number(b.originalArrivalTime));
      return { messages: messages.slice(-limit).map(trim), more: messages.length > limit, oldest: messages.length ? Number(messages[0].originalArrivalTime) : null };
    }
    if (op === 'message') {
      const { chat, id } = args;
      for (const store of db.objectStoreNames) {
        if (!store.startsWith('replychains')) continue;
        const chain = await done(db.transaction(store).objectStore(store).get([chat, String(id)]));
        const hit = chain?.messageMap?.[id] || Object.values(chain?.messageMap || {}).find(m => m.id === String(id));
        if (hit) return trim(hit);
      }
      // Not a chain root: search the chat's chains.
      const chains = await chainStores(db, store => done(store.index('latestDeliveryTimeByConversationId').getAll(IDBKeyRange.bound([chat, 0], [chat, 9e15]))));
      const found = messagesOf(chains).find(m => m.id === String(id));
      return found ? trim(found) : null;
    }
    if (op === 'search') {
      const words = args.words ?? [], chat = args.chat ?? null, from = args.from ?? null, since = args.since ?? 0, until = args.until ?? Infinity, limit = args.limit ?? 30;
      const chains = await chainStores(db, store => done(chat ? store.index('latestDeliveryTimeByConversationId').getAll(IDBKeyRange.bound([chat, 0], [chat, 9e15])) : store.getAll()));
      const hits = messagesOf(chains).filter(m => {
        const at = Number(m.originalArrivalTime);
        if (!(at >= since && at <= until)) return false;
        if (from && m.creator !== from) return false;
        if (!/^(RichText\/Html|Text|RichText\/Media_Card)$/.test(m.messageType || '')) return false;
        const text = (textOf(m.content) + ' ' + (m.imDisplayName || '')).toLowerCase();
        return words.every(word => text.includes(word));
      }).sort((a, b) => Number(b.originalArrivalTime) - Number(a.originalArrivalTime));
      return { messages: hits.slice(0, limit).map(trim), total: hits.length };
    }
    if (op === 'latest') {
      // The newest message per chat, for "did anything new arrive" checks.
      const { chats } = args;
      const out = {};
      for (const chat of chats) {
        const chains = await chainStores(db, store => done(store.index('latestDeliveryTimeByConversationId').getAll(IDBKeyRange.bound([chat, 0], [chat, 9e15]))));
        const newest = messagesOf(chains).sort((a, b) => Number(b.originalArrivalTime) - Number(a.originalArrivalTime))[0];
        out[chat] = newest ? { id: newest.id, clientMessageId: newest.clientMessageId || null, time: Number(newest.originalArrivalTime) } : null;
      }
      return out;
    }
    throw new Error('unknown cache query ' + op);
  } finally { db.close(); }
}

/** Run a cache query in the Teams page. */
export async function cacheQuery(op, args = {}, port) {
  const session = await teamsPageSession(port);
  try { return await evalOnPage(session, `(${cacheQueryInDocument})(${JSON.stringify(op)}, ${JSON.stringify(args)})`); }
  finally { session.close(); }
}
