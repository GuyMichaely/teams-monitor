// The agent's message format (round 2) and the checks on what it sends.
//
// Reading: Teams' HTML becomes plain text; a mention reads `<@userId|Display Name>`,
// "the Slack way". Messages are { id, chat, time, from: { id, name }, mine?, text, replyTo?,
// mentions?, reactions, attachments, edited?, deleted?, event? }. The agent reads them as
// readable lines (messageLines) and gets this full form from get_message or details: true.
//
// Sending: the agent writes `<@userId>`; Teams shows the person's name. The reading
// form is accepted only when the name is exactly that person's Teams name. Strict
// checks refuse a send on a malformed code, an unknown user ID, a wrong label, or a
// plain "@Name" that matches someone in the chat or a recipient (unless plainAt).

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export const decodeEntities = text => String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+\d*);/gi, (whole, name) => {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
  }
  return ENTITIES[name.toLowerCase()] ?? whole;
});
export const escapeHtml = text => String(text ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Teams' reaction keys and what the agent sees.
export const EMOJI = { like: '👍', heart: '❤️', laugh: '😆', surprised: '😮', sad: '😢', angry: '😠' };
const EMOJI_KEYS = Object.fromEntries(Object.entries(EMOJI).map(([key, value]) => [value.replace(/️/g, ''), key]));
/** A reaction the agent asked for, as Teams' key: "like", "👍" or any Teams emoji key. */
export function emojiKey(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (EMOJI[text.toLowerCase()]) return text.toLowerCase();
  const bare = text.replace(/️/g, '');
  if (EMOJI_KEYS[bare]) return EMOJI_KEYS[bare];
  if (/^[a-z0-9_-]{1,64}$/i.test(text)) return text.toLowerCase();
  throw new Error(`Unknown reaction "${text}". Use like, heart, laugh, surprised, sad or angry (or their emoji).`);
}

const parseJson = value => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
};
const mriOf = value => { const text = String(value || ''); const match = text.match(/(?:contacts\/)?((?:8|28):[^/?#\s]+)$/); return match ? match[1] : text || null; };
const toIso = value => {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  const date = Number.isFinite(number) && number > 1e11 ? new Date(number) : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

/** The fields we use, from a cache message (camelCase) or an API message (lowercase). */
export function rawFields(m) {
  const properties = m.properties || {};
  return {
    id: String(m.id ?? m.messageId ?? ''),
    chat: m.conversationId ?? m.conversationid ?? null,
    type: m.messageType ?? m.messagetype ?? 'RichText/Html',
    content: m.content ?? '',
    time: toIso(m.originalArrivalTime ?? m.originalarrivaltime ?? m.composetime ?? m.id),
    from: mriOf(m.creator ?? m.fromUserId ?? m.from),
    fromName: m.imDisplayName ?? m.imdisplayname ?? m.fromDisplayNameInToken ?? null,
    mentions: parseJson(properties.mentions),
    files: parseJson(properties.files),
    emotions: Array.isArray(properties.emotions) ? properties.emotions : parseJson(properties.emotions),
    deleted: !!(properties.deletetime || m.deletionInfo?.showMessageAsDeleted === true || (m.deletionInfo && !m.content)),
    edited: properties.edittime ? toIso(properties.edittime) : null,
    quoted: parseJson(properties.qtdMsgs),
    mine: m.isSentByCurrentUser === true,
  };
}

/**
 * Teams HTML to plain text. mentions are Teams' mention entries ({ itemid, mri, displayName });
 * names maps user ID -> Teams name (for full names when Teams shows a part).
 * Returns { text, replyTo, mentions: [{ id, name }] }.
 */
export function htmlToText(html, mentionEntries = [], names = new Map()) {
  // Line breaks in HTML source are just spaces; paragraphs and <br> make the lines.
  let source = String(html ?? '').replace(/\r?\n/g, ' ');
  let replyTo = null;
  const images = [];
  // A reply quotes its message in a Reply blockquote; the quote itself is left out.
  source = source.replace(/<blockquote[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[^>]*itemid="([^"]*)"[^>]*>[\s\S]*?<\/blockquote>/gi, (_, id) => { replyTo ||= id; return ''; });
  const byItem = new Map(mentionEntries.map(entry => [String(entry.itemid ?? entry.itemId ?? ''), entry]));
  const mentions = new Map();
  // Adjacent mention spans of one person (Teams writes one per word of a full name) become one.
  source = source.replace(/(<span[^>]*itemtype="http:\/\/schema\.skype\.com\/Mention"[^>]*>[\s\S]*?<\/span>)((?:\s*<span[^>]*itemtype="http:\/\/schema\.skype\.com\/Mention"[^>]*>[\s\S]*?<\/span>)*)/gi, run => {
    const spans = [...run.matchAll(/<span[^>]*itemid="([^"]*)"[^>]*>([\s\S]*?)<\/span>/gi)].map(([, item, label]) => ({ entry: byItem.get(item), label: decodeEntities(label.replace(/<[^>]+>/g, '')).trim() }));
    const parts = [];
    for (const span of spans) {
      const id = span.entry?.mri || span.entry?.userId || null;
      const last = parts[parts.length - 1];
      if (last && id && last.id === id) last.labels.push(span.label);
      else parts.push({ id, labels: [span.label] });
    }
    return parts.map(({ id, labels }) => {
      const label = labels.join(' ').replace(/^@\s*/, '').trim();
      if (!id) return '@' + label;
      const name = names.get(id) || label;
      if (!mentions.has(id)) mentions.set(id, name); // a later "@Bob" is still Snow, Bob (QA)
      return `\u0000${id}|${name}\u0001`; // placeholders survive tag stripping
    }).join(' ');
  });
  let text = source
    .replace(/<img[^>]*itemtype="http:\/\/schema\.skype\.com\/Emoji"[^>]*alt="([^"]*)"[^>]*>/gi, (_, alt) => decodeEntities(alt))
    // Pictures are numbered in the text; the agent sees new messages' pictures and fetches others (view_image).
    .replace(/<img[^>]*>/gi, tag => {
      const attr = name => decodeEntities(tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'i'))?.[1] || '');
      images.push({ src: attr('src'), width: Number(attr('width')) || null, height: Number(attr('height')) || null });
      const alt = attr('alt').trim();
      return `[image ${images.length}${alt && alt.toLowerCase() !== 'image' ? ': ' + alt : ''}]`;
    })
    .replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
      const url = decodeEntities(href), label = decodeEntities(inner.replace(/<[^>]+>/g, '')).trim();
      const bare = value => value.replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase();
      return !label || bare(label) === bare(url) ? url : `${label} (${url})`;
    })
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>\s*<(td|th)[^>]*>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|ul|ol|table)>/gi, '\n')
    .replace(/<(div|tr|h[1-6]|blockquote|pre|ul|ol|table)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  text = text.replace(/\u0000([^|\u0001]+)\|([^\u0001]*)\u0001/g, (_, id, name) => `<@${id}|${name}>`);
  return { text, replyTo, mentions: [...mentions].map(([id, name]) => ({ id, name })), images };
}

/** The pictures in a cache or API message, in the order the text numbers them: [{ src, width, height }]. */
export function imagesOf(raw) {
  const f = rawFields(raw);
  if (f.deleted || f.type === 'Text' || /^(ThreadActivity|Event)\//.test(f.type)) return [];
  return htmlToText(f.content, f.mentions).images;
}

// System messages: XML such as <addmember><initiator>8:…</initiator><target>8:…</target></addmember>.
function eventText(type, content, nameOf) {
  const tags = tag => [...String(content).matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi'))].map(match => decodeEntities(match[1]).trim());
  const who = id => nameOf(id) || id;
  const by = tags('initiator')[0];
  const targets = tags('target').map(who).join(', ');
  switch (type) {
    case 'ThreadActivity/AddMember': return `${by ? who(by) + ' added ' : 'Added '}${targets || 'members'} to the chat`;
    case 'ThreadActivity/DeleteMember': return `${by ? who(by) + ' removed ' : 'Removed '}${targets || 'members'} from the chat`;
    case 'ThreadActivity/MemberJoined': return `${targets || 'Someone'} joined the chat`;
    case 'ThreadActivity/MemberLeft': return `${targets || 'Someone'} left the chat`;
    case 'ThreadActivity/TopicUpdate': return `${by ? who(by) + ' renamed' : 'Renamed'} the chat to “${tags('value')[0] || ''}”`;
    case 'Event/Call': return /<ended\/>|callEnded/i.test(content) ? 'Call ended' : 'Call';
    case 'RichText/Media_CallRecording': return 'Call recording';
    case 'RichText/Media_CallTranscript': return 'Call transcript';
    default: return type.replace(/^ThreadActivity\//, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  }
}

/** A cache or API message in the agent's format (mine: true for the user's own). names: Map user ID -> Teams name. */
export function toAgentMessage(raw, { chat, names = new Map(), me = null } = {}) {
  const f = rawFields(raw);
  const nameOf = id => names.get(id) || null;
  const message = { id: f.id, chat: chat ?? f.chat, time: f.time, from: { id: f.from, name: nameOf(f.from) || f.fromName || f.from } };
  if (f.mine || (me && f.from === me)) message.mine = true;
  if (f.deleted) return { ...message, text: '', deleted: true, reactions: [], attachments: [] };
  if (/^(ThreadActivity|Event)\//.test(f.type) || /^RichText\/Media_Call/.test(f.type)) {
    return { ...message, text: eventText(f.type, f.content, nameOf), event: f.type, reactions: [], attachments: [] };
  }
  const { text, replyTo, mentions, images } = htmlToText(f.type === 'Text' ? escapeHtml(f.content).replace(/\n/g, '<br>') : f.content, f.mentions, names);
  const reactions = f.emotions.filter(e => e?.key && Array.isArray(e.users) && e.users.length)
    .map(e => ({ emoji: EMOJI[e.key] || e.key, by: e.users.map(u => nameOf(u.mri) || u.mri) }));
  const attachments = f.files.filter(file => file && (file.itemid || file.id)).map(file => ({ id: String(file.itemid || file.id), name: file.fileName || file.title || 'file' }));
  const result = { ...message, text: f.type === 'RichText/Media_Card' && !text ? '[card]' : text, reactions, attachments };
  if (replyTo || f.quoted[0]?.messageId) result.replyTo = String(replyTo || f.quoted[0].messageId);
  if (mentions.length) result.mentions = mentions;
  if (images.length) result.images = images.map((image, i) => ({ n: i + 1, ...(image.width && image.height ? { width: image.width, height: image.height } : {}) }));
  if (f.edited) result.edited = f.edited;
  return result;
}

// ---- the readable form the agent reads (user request, December 8, 2026) -------------------
// One message: "[Tue, Dec 8, 1:38 PM · #1796755138320] Emma Ozer: text", later lines of the
// text indented, then its files and reactions. "You" is the user; mentions read @Name.
// The details (user IDs, mention IDs, attachment IDs) are a get_message call away.

export const shortTime = iso => {
  const date = new Date(iso || NaN);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '?';
};
const readableMentions = text => String(text ?? '').replace(/<@([^<>|\s]+)\|([^<>]*)>/g, (_, id, name) => '@' + name);

/** A message in the agent's format as readable lines. */
export function messageLines(m) {
  const who = m.mine ? 'You' : m.from?.name || m.from?.id || 'Someone';
  const head = `[${shortTime(m.time)} · #${m.id}]`;
  if (m.deleted) return `${head} ${who}: (deleted)`;
  if (m.event) return `${head} ${m.text}`;
  const notes = [m.edited && 'edited', m.replyTo && `reply to #${m.replyTo}`, m.preview && 'search preview, may be cut short'].filter(Boolean);
  const lines = [`${head} ${who}${notes.length ? ` (${notes.join(', ')})` : ''}: ${readableMentions(m.text).replace(/\n/g, '\n  ')}`];
  if (m.attachments?.length) lines.push(`  Files: ${m.attachments.map(a => a.name).join(', ')}`);
  if (m.reactions?.length) lines.push(`  Reactions: ${m.reactions.map(r => `${r.emoji} ${r.by.join(', ')}`).join('; ')}`);
  return lines.join('\n');
}

/** A chat's header line. kindLabel: "group chat" and so on. */
export const chatHeader = (chat, kindLabel) => `Chat "${chat.name}" (${kindLabel ? kindLabel + ', ' : ''}ID ${chat.id})`;

const MENTION = /<@([^<>|\s]+)(?:\|([^<>]*))?>/g;

/**
 * Check and build an outgoing message. people: Map user ID -> Teams name. members:
 * user IDs in the chat or receiving it (for the plain-"@Name" check).
 * Returns { ok, errors, html, mentions, rendered } — rendered is the text as Teams
 * shows it, mentions spelled out.
 */
export function composeMessage(text, { people = new Map(), members = [], plainAt = false, reply = null } = {}) {
  const source = String(text ?? '');
  const errors = [];
  if (!source.trim()) errors.push('The message is empty.');
  if (source.length > 28_000) errors.push('The message is too long for Teams (over 28,000 characters).');
  // A "<@" that doesn't start a well-formed code is a typo, not text.
  const outside = source.replace(MENTION, '');
  if (/<@/.test(outside)) errors.push('Malformed mention: write <@userId> (or <@userId|Exact Name>), with the closing >.');
  const tokens = [];
  for (const match of source.matchAll(MENTION)) {
    const [, id, label] = match;
    const name = people.get(id);
    if (!name) { errors.push(`Unknown user ID in mention: ${id}. Use lookup to find the right ID.`); continue; }
    if (label !== undefined && label.trim() !== name) { errors.push(`The mention <@${id}|${label}> must be labelled exactly "${name}" (or written <@${id}>): the shown name can't be changed.`); continue; }
    tokens.push({ index: match.index, length: match[0].length, id, name });
  }
  if (!plainAt) {
    const candidates = [...new Set(members)].map(id => people.get(id)).filter(Boolean);
    const lower = outside.toLowerCase();
    for (const name of candidates) {
      const first = name.split(/\s+/)[0];
      for (const label of new Set([name, first])) {
        if (label.length < 2) continue;
        const at = lower.indexOf('@' + label.toLowerCase());
        if (at >= 0 && !/[\p{L}\p{N}]/u.test(lower[at + label.length + 1] || '')) {
          errors.push(`"@${outside.slice(at + 1, at + 1 + label.length)}" looks like a mention of ${name} but isn't one. Write <@id> to mention them, or pass plainAt: true to send the text as written.`);
          break;
        }
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  // Build the HTML: one paragraph per line, one span per mention with the full name, as
  // Teams' own client sends it (seen December 6, 2026; some messages split a name per word).
  const mentions = [];
  let html = '', rendered = '', last = 0;
  const addText = piece => { html += escapeHtml(piece); rendered += piece; };
  for (const token of tokens) {
    addText(source.slice(last, token.index));
    const itemid = String(mentions.length);
    mentions.push({ '@type': 'http://schema.skype.com/Mention', itemid, mri: token.id, mentionType: 'person', displayName: token.name });
    html += `<span itemscope="" itemtype="http://schema.skype.com/Mention" itemid="${itemid}">${escapeHtml(token.name)}</span>`;
    rendered += '@' + token.name;
    last = token.index + token.length;
  }
  addText(source.slice(last));
  html = html.split('\n').map(line => `<p>${line.replace(/^ /, '&nbsp;') || '&nbsp;'}</p>`).join('');
  if (reply) {
    const preview = escapeHtml(String(reply.preview || '').replace(/\s+/g, ' ').slice(0, 120));
    html = `<blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="${escapeHtml(reply.id)}"><strong itemprop="mri" itemid="${escapeHtml(reply.from)}">${escapeHtml(reply.fromName || '')}</strong><span itemprop="time" itemid="${escapeHtml(reply.id)}"></span><p itemprop="preview">${preview}</p></blockquote>` + html;
    rendered = `↪ Replying to ${reply.fromName || 'a message'}: “${String(reply.preview || '').replace(/\s+/g, ' ').slice(0, 80)}”\n` + rendered;
  }
  return { ok: true, errors: [], html, mentions, rendered };
}
