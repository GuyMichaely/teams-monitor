// The monitor's view of Teams, without touching Teams' window: which chats have unread
// messages and what those messages say come from Teams' own chat service
// (teams-api.mjs), signed in with the tokens the monitor's Teams window uses
// (teams-auth.mjs). Nothing is clicked, so the window works minimized, and nothing is
// marked read: chats stay unread for the user. The dashboard's chat list and people
// come from Teams' local cache (IndexedDB), also without clicks.
//
// Until December 7, 2026 the monitor clicked through Teams' chat list (Unread filter,
// opening each chat, "Mark as read"); a minimized window stopped that from working.

import { ensureTeams, teamsPageSession, evalOnPage } from './teams.mjs';
import { createTeamsAuth } from './teams-auth.mjs';
import { createTeamsApi } from './teams-api.mjs';
import { readChatList } from './chat-list.mjs';
import { chatKind } from './rules.mjs';
import { FEED, chatName, feedReaction, monitorMessage, reactionsOf, watchedChats } from './teams-messages.mjs';
import { logEvent } from './state.mjs';

/**
 * Teams for the orchestrator: auth and api (agent mode shares them), and
 *   me()               my Teams user ID
 *   changed(since)     watched chats updated since a time (ms), newest first:
 *                      [{ name, known, threadId, latestId, readUpTo, unread }]
 *                      (known: the name is Teams', not the newest author's or the ID)
 *   read(chat, after)  its messages after a message ID, oldest first (monitorMessage)
 *   feedVersion()      the newest version of my activity feed the last changed() saw (ms)
 *   reactions(after)   my messages whose reactions changed in feed entries newer than a
 *                      feed version: { version, messages: [{ chat: { id, name }, raw,
 *                      reactions: [{ key, by, time }], names: { userId: name } }] }, raw as
 *                      Teams has it now, names as the feed gives them
 *   teamsCache()       readTeamsCache(): chats, people and my ID, for the dashboard's chat list
 *   setStatus(availability, until)  set my Teams status (null: back to automatic); resolves
 *                      with what Teams then shows: { availability, until }
 *   stop()
 */
export function createTeamsIO() {
  const auth = createTeamsAuth({ log: logEvent });
  auth.start();
  const api = createTeamsApi({ auth });
  let feedVersion = 0;
  // Names as the dashboard shows them; a chat it doesn't know yet (a new one-on-one or an
  // unnamed group) is looked up in Teams' cache, which names chats as Teams does.
  async function namesFor(chats) {
    const list = readChatList();
    const names = new Map([...(list?.chats || []), ...(list?.otherChats || [])].map(chat => [chat.id, chat.name]));
    if (chats.some(chat => !names.has(chat.threadId) && (!chat.topic || chatKind(chat.threadId) === 'channel'))) {
      try { for (const chat of (await readTeamsCache()).chats) names.set(chat.threadId, chat.name); } catch { /* fall back to what we have */ }
    }
    return names;
  }
  return {
    auth, api,
    me: () => auth.me(),
    async changed(since) {
      // The window is where the sign-in comes from: reopen it if it was closed (or say it needs a sign-in).
      await ensureTeams();
      const me = auth.me();
      const conversations = await api.conversations({ since });
      // The feed is listed when an entry is added or updated (an entry is updated in place).
      const feed = conversations.find(c => c.id === FEED);
      if (feed) feedVersion = Math.max(feedVersion, Number(feed.lastUpdatedMessageVersion || feed.lastMessage?.version) || 0);
      const chats = watchedChats(conversations, me);
      if (!chats.length) return [];
      const names = await namesFor(chats);
      return chats.map(chat => {
        const name = chatName(chat, names.get(chat.threadId));
        return { name: name || chat.latestAuthor || chat.threadId, known: !!name,
          threadId: chat.threadId, latestId: chat.latestId, readUpTo: chat.readUpTo, unread: chat.unread };
      });
    },
    async read(chat, after) {
      return (await api.messagesAfter(chat.threadId, after)).map(monitorMessage).filter(Boolean);
    },
    feedVersion: () => feedVersion,
    async reactions(after) {
      if (feedVersion <= after) return { version: after, messages: [] };
      const entries = await api.feedAfter(after);
      const version = Math.max(after, ...entries.map(entry => Number(entry.version || entry.id) || 0));
      const wanted = new Map(), feedNames = {};
      for (const entry of entries) {
        const target = feedReaction(entry);
        if (!target) continue;
        wanted.set(`${target.chatId}/${target.messageId}`, target);
        if (target.by.id && target.by.name) feedNames[target.by.id] = target.by.name;
      }
      const names = wanted.size ? await namesFor([...wanted.values()].map(target => ({ threadId: target.chatId, topic: null }))) : new Map();
      const messages = [];
      for (const { chatId, messageId } of wanted.values()) {
        const raw = await api.message(chatId, messageId);
        messages.push({ chat: { id: chatId, name: names.get(chatId) || chatId }, raw, reactions: reactionsOf(raw), names: feedNames });
      }
      return { version, messages };
    },
    teamsCache: () => readTeamsCache(),
    async setStatus(availability, until) {
      await ensureTeams();
      await api.setPresence(availability, until);
      // Read back what Teams now shows; a status picked by hand is its forced availability.
      const shown = auth.me() ? await api.presence(auth.me()).catch(() => null) : null;
      return { availability: shown?.forcedAvailability?.availability || null, until: shown?.forcedAvailability?.expiry || null };
    },
    stop: () => auth.stop(),
  };
}

// Runs inside Teams, read-only. Teams' local cache (IndexedDB) knows more than its chat
// list: hidden and meeting chats, channels, and people with their user IDs (verified
// live on November 28, 2026: 211 conversations, 8,510 messages).
export async function readTeamsCacheInDocument() {
  const open = name => new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.transaction.abort(); // never create a database
  });
  const all = (db, store) => new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const names = (await indexedDB.databases()).map(d => d.name);
  const conversationsDb = names.find(name => name.includes(':conversation-manager:react-web-client:'));
  if (!conversationsDb) throw new Error('Teams conversation cache not found');
  const chats = [], people = new Map(), mine = new Map();
  const person = (id, name, at, rank) => {
    name = String(name || '').trim();
    // Users (8:) and bots (28:) only, with a real name: some senders are chat IDs (19:),
    // and an unresolved user's name is their raw ID.
    if (!/^(8|28):/.test(id || '') || !name || /orgid:|^[0-9a-f-]{36}$/i.test(name)) return;
    const known = people.get(id);
    if (!known) people.set(id, { id, name, at, rank });
    else { if (rank < known.rank) Object.assign(known, { name, rank }); known.at = Math.max(known.at, at); }
  };
  let db = await open(conversationsDb);
  try {
    const conversations = await all(db, 'conversations');
    // Channels are named "Team > Channel" (teams-messages.mjs, channelName); a team's own thread is its General channel.
    const teams = new Map(conversations.filter(c => c.threadProperties?.threadType === 'space').map(c => [c.id, String(c.threadProperties.spaceThreadTopic || '').trim()]));
    const channelName = c => [teams.get(c.threadProperties?.threadType === 'space' ? c.id : c.threadProperties?.spaceId),
      c.threadProperties?.threadType === 'space' ? 'General' : String(c.threadProperties?.topic || '').trim()].filter(Boolean).join(' > ');
    for (const c of conversations) {
      const channel = /@thread\.(tacv2|skype)$/.test(c.id || '');
      if (!channel && !/@(thread\.v2|unq\.gbl\.spaces)$/.test(c.id || '')) continue;
      const at = Number(c.lastMessageTimeUtc) || 0;
      // A channel I never joined has no newest message: it never alerts, so it isn't offered.
      if (channel && !at) continue;
      const name = channel ? channelName(c) : String(c.threadProperties?.topic || '').trim() || c.chatTitle?.shortTitle;
      if (name) chats.push({ threadId: c.id, name, at });
      // Profile names (rank 0) beat message display names (rank 1).
      for (const user of c.chatTitle?.avatarUsersInfo || []) person(user.mri, user.displayName, at, 0);
    }
  } finally { db.close(); }
  for (const name of names.filter(name => name.includes(':replychain-manager:'))) {
    db = await open(name);
    try {
      for (const store of db.objectStoreNames) for (const chain of await all(db, store)) for (const m of Object.values(chain.messageMap || {})) {
        // Cached messages name the sender in creator (the rendered message object uses fromUserId).
        const from = m?.creator || m?.fromUserId;
        if (!from) continue;
        if (m.isSentByCurrentUser) mine.set(from, (mine.get(from) || 0) + 1);
        else person(from, m.imDisplayName || m.fromDisplayNameInToken, Number(m.originalArrivalTime) || Date.parse(m.originalArrivalTime) || 0, 1);
      }
    } finally { db.close(); }
  }
  // Before I have sent anything, Teams' database names still say who is signed in
  // ("Teams:<store>:react-web-client:<tenant>:8:orgid:<my id>:en-us"), if only one account is.
  const signedIn = [...new Set(names.flatMap(name => name.match(/:(8:orgid:[0-9a-f-]{36}):/i)?.[1] || []))];
  const me = [...mine.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || (signedIn.length === 1 ? signedIn[0] : null);
  return {
    me,
    chats: chats.sort((a, b) => b.at - a.at).map(({ threadId, name }) => ({ threadId, name })),
    people: [...people.values()].filter(p => p.id !== me).sort((a, b) => b.at - a.at).map(({ id, name }) => ({ id, name })),
  };
}

/** Teams' local cache: { me, chats: [{ name, threadId }], people: [{ id, name }] }. */
export async function readTeamsCache(port) {
  const session = await teamsPageSession(port);
  try { return await evalOnPage(session, `(${readTeamsCacheInDocument})()`); }
  finally { session.close(); }
}
