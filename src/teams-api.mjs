// Calls to Teams' own web services with Teams' sign-in (teams-auth.mjs): the same
// HTTP requests the Teams client makes, so nothing clicks or types in the user's
// window (round 2). Request shapes were recorded from Teams on December 6, 2026, or
// read from its client code where they couldn't be recorded safely (new chats,
// members, renaming).
//
//   chat service  https://teams.cloud.microsoft/api/chatsvc/<region>/v1/...
//   search        https://substrate.office.com/searchservice/api/v2/query
//   files         https://<org>-my.sharepoint.com/_api/v2.0/... (OneDrive "Microsoft Teams Chat Files")
//   presence      https://presence.teams.microsoft.com/v1/... (my status; read from Teams' client
//                 code and tried on December 7, 2026)

import { randomUUID } from 'node:crypto';

export class TeamsApiError extends Error {
  constructor(message, { status = null, body = null } = {}) { super(message); this.status = status; this.body = body; }
}

const enc = encodeURIComponent;
const TEAMS_HOST = /^https:\/\/([a-z0-9-]+\.)*teams\.(microsoft\.com|cloud\.microsoft)\//i;
// Teams' presence service. Teams on the web calls it through teams.cloud.microsoft/ups/<region>
// only when it loads, so the monitor uses its global address, with the mt token (as Teams does).
const PRESENCE = 'https://presence.teams.microsoft.com';

export function createTeamsApi({ auth, timeoutMs = 30_000 }) {
  // A missing or expired token reloads Teams; callers needing it meanwhile share that one reload.
  const refreshing = new Map(); // service -> the reload waiting for its token
  async function tokenFor(service) {
    const record = auth.get(service);
    if (record) return record;
    if (!refreshing.has(service)) refreshing.set(service, auth.refresh(service).finally(() => refreshing.delete(service)));
    const fresh = (await refreshing.get(service)) && auth.get(service, 60_000);
    if (!fresh) throw new TeamsApiError(`Teams' sign-in for ${service} isn't available right now (Teams didn't sign in again after a reload).`);
    return fresh;
  }

  async function request(service, method, pathOrUrl, { body, headers = {}, raw = false, base } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const record = await tokenFor(service);
      const url = /^https:/.test(pathOrUrl) ? pathOrUrl : (base || record.base) + pathOrUrl;
      const isBytes = body instanceof Uint8Array || body instanceof ArrayBuffer;
      const response = await fetch(url, {
        method,
        headers: { ...record.headers, authorization: 'Bearer ' + record.token,
          ...(body !== undefined && !isBytes ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : isBytes || typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 && attempt === 0) { auth.invalidate(service); continue; }
      if (raw) return response;
      const text = await response.text();
      let value = null;
      try { value = text ? JSON.parse(text) : null; } catch { value = text; }
      if (!response.ok) {
        const detail = typeof value === 'object' && value ? (value.message || value.errorCode || value.error?.message || value.error?.code || JSON.stringify(value).slice(0, 200)) : String(value || '').slice(0, 200);
        throw new TeamsApiError(`Teams refused the request (HTTP ${response.status}${detail ? `: ${detail}` : ''})`, { status: response.status, body: value });
      }
      return { value, headers: response.headers, status: response.status };
    }
  }
  const chat = (method, path, options) => request('chatsvc', method, path, options);
  const conv = id => `/v1/users/ME/conversations/${enc(id)}`;

  return {
    request,

    /**
     * One page of a chat's messages, newest first, and the link to older ones. startTime
     * (an arrival time in ms) leaves out older messages; it includes a message at that time.
     */
    async messagesPage(chatId, { pageSize = 50, link = null, startTime = 1 } = {}) {
      if (link && !TEAMS_HOST.test(link)) throw new TeamsApiError('unexpected paging link');
      const { value } = link ? await request('chatsvc', 'GET', link)
        : await chat('GET', `${conv(chatId)}/messages?view=msnp24Equivalent&pageSize=${pageSize}&startTime=${Math.max(1, Math.floor(startTime))}`);
      return { messages: value?.messages || [], older: value?._metadata?.backwardLink || null };
    },

    /**
     * All of a chat's messages that arrived after a message ID (IDs are arrival times in
     * ms), oldest first. Pages come newest first, so every page back to the ID is read:
     * stopping early would drop the oldest new messages, which the caller's cursor then skips.
     */
    async messagesAfter(chatId, afterId) {
      const after = Number(afterId), messages = [];
      let link = null;
      do {
        const page = await this.messagesPage(chatId, { link, startTime: after + 1 });
        const newer = page.messages.filter(m => Number(m.id) > after);
        messages.push(...newer);
        // A page that reaches the ID (or is empty) is the last one needed.
        link = newer.length && newer.length === page.messages.length ? page.older : null;
      } while (link);
      return messages.sort((a, b) => Number(a.id) - Number(b.id));
    },

    /**
     * Feed entries (FEED in teams-messages.mjs) added or updated after a version (ms):
     * Teams updates an entry in place, and startTime picks entries by version, not ID.
     */
    async feedAfter(version) {
      const after = Number(version), entries = [];
      let link = null;
      for (let pages = 0; pages < 5; pages++) {
        const page = await this.messagesPage('48:notifications', { link, startTime: after + 1 });
        const newer = page.messages.filter(m => Number(m.version || m.id) > after);
        entries.push(...newer);
        link = newer.length && newer.length === page.messages.length ? page.older : null;
        if (!link) break;
      }
      return entries;
    },

    /** One message as Teams stores it now (current reactions and edits). */
    async message(chatId, messageId) {
      return (await chat('GET', `${conv(chatId)}/messages/${enc(messageId)}?view=msnp24Equivalent`)).value;
    },

    /**
     * A picture pasted into a message, from Teams' media service (…asm.skype.com), with the
     * chat service's sign-in (verified December 8, 2026; the mt token is refused). Only that
     * host, so the sign-in never goes to an address a message supplies.
     */
    async image(url) {
      if (!/^https:\/\/[a-z0-9-]+\.asm\.skype\.com\/v1\/objects\/[^/?#]+\/views\/[^/?#]+$/i.test(String(url))) throw new TeamsApiError('This picture isn\'t stored in Teams, so it can\'t be fetched.');
      const response = await request('chatsvc', 'GET', url, { raw: true });
      if (!response.ok) throw new TeamsApiError(`Teams refused the picture (HTTP ${response.status})`, { status: response.status });
      return { bytes: new Uint8Array(await response.arrayBuffer()), type: (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
    },

    /**
     * My chats updated since a time in ms (a new message, my read state, a rename), as
     * Teams' chat list records them: { id, lastMessage, properties.consumptionhorizon, ... }.
     * The monitor asks for the few since its last poll, not all of them (600 KB).
     */
    async conversations({ since = 1 } = {}) {
      const { value } = await chat('GET', `/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=500&startTime=${Math.max(1, Math.floor(since))}`);
      return value?.conversations || [];
    },

    /** Post a message: { content (HTML), properties, from, displayName }. Returns the new message's ID. */
    async sendMessage(chatId, { content, properties = {}, from, displayName }) {
      const now = new Date().toISOString();
      const message = {
        id: '-1', type: 'Message', conversationid: chatId, conversationLink: `blah/${chatId}`, from, fromUserId: from,
        composetime: now, originalarrivaltime: now, content, messagetype: 'RichText/Html', contenttype: 'Text',
        imdisplayname: displayName || '', clientmessageid: String(BigInt.asUintN(63, BigInt('0x' + randomUUID().replace(/-/g, '').slice(0, 16)))),
        callId: '', state: 0, version: '0', amsreferences: [],
        properties: { importance: '', subject: '', title: '', cards: '[]', links: '[]', mentions: '[]', onbehalfof: null, files: '[]', policyViolation: null, formatVariant: 'TEAMS', ...properties },
        crossPostChannels: [],
      };
      const { value } = await chat('POST', `${conv(chatId)}/messages`, { body: message });
      const id = value?.OriginalArrivalTime ? String(value.OriginalArrivalTime) : null;
      return { id, clientMessageId: message.clientmessageid };
    },

    /** Replace a message's text (Teams sends the whole message again). */
    async editMessage(chatId, messageId, { content, properties = {}, from, displayName, clientMessageId, composeTime }) {
      const now = new Date();
      const message = {
        id: String(messageId), type: 'Message', conversationid: chatId, conversationLink: `conversation/${chatId};messageid=${messageId}`,
        from: `worker/${from}`, fromUserId: from, composetime: composeTime || now.toISOString(), originalarrivaltime: composeTime || now.toISOString(),
        content, messagetype: 'RichText/Html', contenttype: 'Text', imdisplayname: displayName || '', clientmessageid: clientMessageId || '',
        state: 0, version: now.toISOString(), amsreferences: [],
        properties: { importance: '', subject: '', title: '', cards: '[]', links: '[]', mentions: '[]', onbehalfof: null, files: '[]', policyViolation: null, formatVariant: 'TEAMS', ...properties, edittime: now.getTime() },
        crossPostChannels: [],
      };
      await chat('PUT', `${conv(chatId)}/messages/${enc(messageId)}`, { body: message });
    },

    deleteMessage: (chatId, messageId) => chat('DELETE', `${conv(chatId)}/messages/${enc(messageId)}?behavior=softDelete`),

    /** Add a reaction (Teams' key, e.g. "like"), or remove it. */
    async react(chatId, messageId, key, remove = false) {
      const path = `${conv(chatId)}/messages/${enc(messageId)}/properties?name=emotions`;
      if (remove) await chat('DELETE', path, { body: JSON.stringify({ emotions: { key } }), headers: { 'content-type': 'text/plain;charset=UTF-8' } });
      else await chat('PUT', path, { body: { emotions: { key, value: Date.now() } } });
    },

    /** A per-user chat property: consumptionhorizon (read up to) and consumptionHorizonBookmark (unread marker). */
    setConversationProperty: (chatId, name, value) => chat('PUT', `${conv(chatId)}/properties?name=${enc(name)}`, { body: { [name]: value } }),

    /** Create a chat: members [{ id, role }], properties { threadType: 'chat', topic?, fixedRoster?, uniquerosterthread? }. */
    async createThread(members, properties) {
      const { value, headers } = await chat('POST', '/v1/threads', { body: { members, properties }, headers: { Prefer: 'return=representation' } });
      const location = headers.get('location') || '';
      const id = value?.threadResource?.id || value?.id || value?.threadId || decodeURIComponent(location.split('/threads/')[1] || '') || null;
      if (!id) throw new TeamsApiError('Teams created the chat but didn\'t say its ID');
      return id;
    },
    addMembers: (chatId, members) => chat('PUT', `/v1/threads/${enc(chatId)}/members`, { body: { members } }),
    removeMember: (chatId, userId) => chat('DELETE', `/v1/threads/${enc(chatId)}/members/${enc(userId)}`),
    setThreadProperty: (chatId, name, value) => chat('PUT', `/v1/threads/${enc(chatId)}/properties?name=${enc(name)}`, { body: { [name]: value } }),

    /** Teams' server-side message search (Microsoft Search). */
    async searchMessages(queryString, { size = 25 } = {}) {
      const body = {
        EntityRequests: [{ entityType: 'Message', contentSources: ['Teams'], propertySet: 'Optimized', query: { queryString, displayQueryString: queryString },
          size: Math.min(size, 50), from: 0, topResultsCount: 0,
          fields: ['Extension_SkypeSpaces_ConversationPost_Extension_FromSkypeInternalId_String', 'Extension_SkypeSpaces_ConversationPost_Extension_ThreadType_String',
            'Extension_SkypeSpaces_ConversationPost_Extension_SkypeGroupId_String', 'Extension_SkypeSpaces_ConversationPost_Extension_ParentMessageId_String',
            'Extension_SkypeSpaces_ConversationPost_Extension_FileData_String'] }],
        cvid: randomUUID(), logicalId: randomUUID(), scenario: { Name: 'powerbar', Dimensions: [{ DimensionName: 'QueryType', DimensionValue: 'Messages' }] },
        QueryAlterationOptions: { EnableSuggestion: false, EnableAlteration: false },
      };
      const { value } = await request('substrate', 'POST', '/searchservice/api/v2/query', { body });
      return (value?.EntitySets || []).flatMap(set => set.ResultSets || []).flatMap(set => set.Results || []);
    },

    // ---- my status, as Teams' status menu sets it -------------------------------------------
    /**
     * Set my availability (Available, Busy, DoNotDisturb, BeRightBack, Away or Offline) until a
     * time (ISO), or for Teams' default of 7 days; null resets it to automatic.
     */
    async setPresence(availability, until = null) {
      const body = availability ? { availability, ...(availability === 'Offline' ? { activity: 'OffWork' } : {}), ...(until ? { desiredExpirationTime: new Date(until).toISOString() } : {}) } : undefined;
      await request('mt', 'PUT', '/v1/me/forceavailability/', { base: PRESENCE, body, headers: { 'content-type': 'application/json', 'x-ms-client-user-agent': 'Teams-V2-Web' } });
    },
    /** A user's presence: { availability, activity, forcedAvailability?: { availability, expiry } }. */
    async presence(userId) {
      const { value } = await request('mt', 'POST', '/v1/presence/getpresence/', { base: PRESENCE, body: [{ mri: userId }], headers: { 'x-ms-client-user-agent': 'Teams-V2-Web' } });
      return value?.[0]?.presence || null;
    },

    // ---- files: OneDrive's own API (SharePoint v2.0), as Teams on the web calls it ----
    // Teams on the web never calls Graph; its SharePoint token (captured from the OneDrive
    // call it makes on every load) works on any of the organization's SharePoint sites.
    // A path is on the user's OneDrive host; a full URL may be any SharePoint site.
    onedrive: (method, pathOrUrl, options) => request('onedrive', method, pathOrUrl, options),
  };
}
