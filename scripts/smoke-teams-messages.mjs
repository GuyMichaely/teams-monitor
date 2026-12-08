// Teams' chat service data as the monitor reads it: which chats are unread, and each
// message as the policies see it (shapes recorded on December 7, 2026).
import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { channelName, chatState, isWatchedChat, monitorMessage, chatName, unreadChats, watchedChats } from '../src/teams-messages.mjs';
import { createTeamsApi } from '../src/teams-api.mjs';

const ME = '8:orgid:me', DANA = '8:orgid:dana', BOB = '8:orgid:bob';
const contact = id => `https://teams.cloud.microsoft/api/chatsvc/amer/v1/users/ME/contacts/${id}`;
const conversation = (id, { last = 0, read = 0, from = DANA, topic } = {}) => ({
  id, threadProperties: topic ? { topic } : {},
  properties: { consumptionhorizon: `${read};${read + 5};${read}` },
  lastMessage: last ? { id: String(last), from: contact(from), imdisplayname: 'Dana Levi', originalarrivaltime: new Date(last).toISOString() } : {},
});

// ---- which chats -----------------------------------------------------------------------
for (const id of ['19:a_b@unq.gbl.spaces', '19:abc@thread.v2', '19:meeting_x@thread.v2', '19:x@thread.tacv2', '19:x@thread.skype']) assert.ok(isWatchedChat(id), id);
for (const id of ['48:notes', '48:notifications', '48:calllogs', null]) assert.ok(!isWatchedChat(id), id);

const list = [
  conversation('19:dm_me@unq.gbl.spaces', { last: 2000, read: 1000 }),                        // unread
  conversation('19:group@thread.v2', { last: 3000, read: 1000, topic: ' Release Team ' }),      // unread, newest
  conversation('19:read@thread.v2', { last: 3000, read: 3000 }),                                // read before the poll
  conversation('19:mine@thread.v2', { last: 3000, read: 1000, from: ME }),                      // my message is the newest
  conversation('19:meeting_m@thread.v2', { last: 2500, read: 0 }),                              // a meeting chat never read
  conversation('48:notifications', { last: 3000, read: 0 }),
  conversation('19:empty@thread.v2'),                                                           // no messages
];
assert.deepEqual(unreadChats(list, ME).map(chat => chat.threadId), ['19:group@thread.v2', '19:meeting_m@thread.v2', '19:dm_me@unq.gbl.spaces']);
assert.deepEqual(chatState(list[1]), { threadId: '19:group@thread.v2', topic: 'Release Team', latestId: 3000, latestTime: new Date(3000).toISOString(),
  latestFrom: DANA, latestAuthor: 'Dana Levi', readUpTo: 1000 });
assert.equal(unreadChats(list, null).length, 4, 'without my ID, my own newest message can\'t be told apart');

// A channel: a team's own thread is its General channel; another channel's team is named by the chat list.
const general = { ...conversation('19:team@thread.tacv2', { last: 4000, read: 1000 }), threadProperties: { threadType: 'space', spaceThreadTopic: 'Brain Break ' } };
const other = { ...conversation('19:qa@thread.skype', { last: 4000, read: 1000 }), threadProperties: { threadType: 'topic', topic: 'KY QA', spaceId: '19:team@thread.tacv2' } };
assert.deepEqual(unreadChats([general, other], ME).map(chat => chat.topic), ['Brain Break > General', 'KY QA']);
assert.equal(channelName('Kentucky Team', 'KY QA'), 'Kentucky Team > KY QA');

// ---- messages --------------------------------------------------------------------------
const message = (fields) => ({ id: '1796669372376', from: contact(DANA), imdisplayname: 'Dana Levi', messagetype: 'RichText/Html',
  originalarrivaltime: '2026-12-07T18:49:32.3760000Z', properties: {}, ...fields });

const plain = monitorMessage(message({ content: '<p>Hi Team, Perf is all good &amp; fast.</p><p>Second line</p>' }));
assert.deepEqual(plain, { id: '1796669372376', author: 'Dana Levi', authorId: DANA, time: '2026-12-07T18:49:32.376Z',
  text: 'Hi Team, Perf is all good & fast.\nSecond line', mentions: [] });

// A full name Teams splits per word is one mention of one person; mentioning them again
// later stays the same person, named as first shown.
const span = (item, label) => `<span itemscope="" itemtype="http://schema.skype.com/Mention" itemid="${item}">${label}</span>`;
const split = monitorMessage(message({
  content: `<p>Hi ${span(0, 'Snow,')} ${span(1, 'Bob')} ${span(2, '(QA)')} and ${span(3, 'Bob')}, also ${span(4, 'Guy')}</p>`,
  properties: { mentions: JSON.stringify([
    { '@type': 'http://schema.skype.com/Mention', itemid: '0', mri: BOB, mentionType: 'person', displayName: 'Snow,' },
    { '@type': 'http://schema.skype.com/Mention', itemid: '1', mri: BOB, mentionType: 'person', displayName: 'Bob' },
    { '@type': 'http://schema.skype.com/Mention', itemid: '2', mri: BOB, mentionType: 'person', displayName: '(QA)' },
    { '@type': 'http://schema.skype.com/Mention', itemid: '3', mri: BOB, mentionType: 'person', displayName: 'Bob' },
    { '@type': 'http://schema.skype.com/Mention', itemid: '4', mri: ME, mentionType: 'person', displayName: 'Guy' },
  ]) },
}));
assert.equal(split.text, 'Hi @Snow, Bob (QA) and @Bob, also @Guy');
assert.deepEqual(split.mentions, [{ id: BOB, name: 'Snow, Bob (QA)', type: 'person' }, { id: ME, name: 'Guy', type: 'person' }]);

// Plain "@Guy" text is not a mention; Text messages keep their line breaks; files are listed.
const typed = monitorMessage(message({ messagetype: 'Text', content: 'ping @Guy\n<not html>',
  properties: { files: JSON.stringify([{ itemid: 'f1', fileName: 'report.txt' }, { title: 'notes.docx' }]) } }));
assert.equal(typed.text, 'ping @Guy\n<not html>\nAttachment: report.txt\nAttachment: notes.docx');
assert.deepEqual(typed.mentions, []);

// A workflow or bot card: its text blocks, facts and choices, not its buttons.
const swift = { summary: 'New polly!', attachments: [{ content: { type: 'AdaptiveCard', body: [
  { type: 'TextBlock', text: 'Deploy finished' },
  { type: 'ColumnSet', columns: [{ items: [{ type: 'TextBlock', text: 'Release 4.2' }, { type: 'Image', url: 'x', selectAction: { title: '...', type: 'Action.Submit' } }] }] },
  { type: 'FactSet', facts: [{ title: 'Status:', value: 'Failed' }] },
  { type: 'Input.ChoiceSet', choices: [{ title: 'Retry', value: 'a' }] },
], actions: [{ type: 'Action.OpenUrl', title: 'Open run' }] } }] };
const card = monitorMessage(message({ messagetype: 'RichText/Media_Card', from: contact('28:bot'), imdisplayname: 'Workflows',
  content: `<URIObject type="SWIFT.1">New polly!<Title>New polly!</Title><Swift b64="${Buffer.from(JSON.stringify(swift)).toString('base64')}"></Swift></URIObject>` }));
assert.equal(card.text, 'Deploy finished\nRelease 4.2\nStatus: Failed\n- Retry');
assert.equal(card.authorId, '28:bot');
assert.equal(monitorMessage(message({ messagetype: 'RichText/Media_Card', content: '<URIObject><Title>Poll</Title></URIObject>' })).text, 'Poll');

// Nobody wrote these, or they are gone.
for (const type of ['ThreadActivity/AddMember', 'Event/Call', 'RichText/Media_CallRecording']) assert.equal(monitorMessage(message({ messagetype: type, content: '<addmember/>' })), null, type);
assert.equal(monitorMessage(message({ content: '', properties: { deletetime: '1796669372999' } })), null);

// ---- names -------------------------------------------------------------------------------
// A renamed group goes by its current topic, not the name the list saved; the rest go by the list.
const named = (threadId, topic) => ({ threadId, topic, latestAuthor: 'Dana Levi' });
assert.equal(chatName(named('19:g@thread.v2', 'Project Y'), 'Project X'), 'Project Y');
assert.equal(chatName(named('19:meeting_m@thread.v2', 'Standup (moved)'), 'Standup'), 'Standup (moved)');
assert.equal(chatName(named('19:g@thread.v2', null), 'Dana, Bob'), 'Dana, Bob', 'an unnamed group');
assert.equal(chatName(named('19:c@thread.tacv2', 'Random'), 'Brain Break > Random'), 'Brain Break > Random', 'a channel');
assert.equal(chatName(named('19:a_b@unq.gbl.spaces', null), undefined), null, 'a one-on-one neither the list nor the cache knows yet');
// Every watched chat a poll sees, unread or not (my own newest message, or read).
assert.deepEqual(watchedChats(list, ME).map(chat => [chat.threadId, chat.unread]).filter(([, unread]) => !unread).length, list.filter(c => isWatchedChat(c.id)).length - 3);

// ---- reading every new message -------------------------------------------------------------
// Pages come newest first (50 each); all of them back to the cursor are read, however many.
{
  const ids = Array.from({ length: 260 }, (_, i) => 1000 + i), after = 1000 + 9; // 250 new messages
  let pages = 0;
  const messagesPage = async (_, { link }) => {
    pages++;
    const end = link ? Number(link) : ids.length, start = Math.max(0, end - 50);
    return { messages: ids.slice(start, end).reverse().map(id => ({ id: String(id) })), older: start ? String(start) : null };
  };
  const api = createTeamsApi({ auth: {} });
  const read = await api.messagesAfter.call({ messagesPage }, '19:busy@thread.tacv2', after);
  assert.equal(read.length, 250, 'more than 200 new messages are all read');
  assert.deepEqual([read[0].id, read.at(-1).id], [String(after + 1), String(ids.at(-1))], 'oldest first, from just after the cursor');
  assert.equal(pages, 6, 'stops at the page that reaches the cursor, not the chat\'s start');
}
console.log('Teams messages: unread chats by read state (chats, meetings and channels; not feeds or my own), messages with split-name mentions, files, cards, skipped system messages, renamed group names and reading past 200 new messages passed.');
