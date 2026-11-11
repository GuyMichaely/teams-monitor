import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { alertReasons, chatKind } from '../src/rules.mjs';

const me = ['Guy Michaely', 'Guy'];
const msg = (author, text, mentions = []) => ({ author, text, mentions });
const reasons = (chat, kind, message) => alertReasons({ chat, kind, message, me });

assert.equal(chatKind('19:aaaa-1_bbbb-2@unq.gbl.spaces'), 'dm');
assert.equal(chatKind('19:abc123@thread.v2'), 'group');
assert.equal(chatKind('19:meeting_xyz@thread.v2'), 'group');
assert.equal(chatKind('48:notes'), 'self');
assert.equal(chatKind(null), 'unknown');

// DMs alert on anything; group chats only on mentions or the name.
assert.deepEqual(reasons('Alex Smith', 'dm', msg('Alex Smith', 'lunch?')), ['dm']);
assert.deepEqual(reasons('Project X', 'group', msg('Alex Smith', 'lunch?')), []);
// A custom-named group chat that matches the author is still not a DM.
assert.deepEqual(reasons('Alex Smith', 'group', msg('Alex Smith', 'lunch?')), []);
// Without a thread ID, fall back to "chat named after the author".
assert.deepEqual(reasons('Alex Smith', 'unknown', msg('Alex Smith', 'lunch?')), ['dm']);

// Real Teams mention markers, by full or short name.
assert.deepEqual(reasons('Project X', 'group', msg('Alex', '@Guy Michaely can you look', ['Guy Michaely'])), ['mention', 'name']);
// A mention marker alone (e.g. a nickname the text does not contain) still counts.
assert.deepEqual(reasons('Project X', 'group', msg('Alex', '@GM can you look', ['Guy Michaely'])), ['mention']);
assert.deepEqual(reasons('Project X', 'group', msg('Alex', '@Guy can you look', ['@Guy'])), ['mention', 'name']);
assert.deepEqual(reasons('Project X', 'group', msg('Alex', '@Dana can you look', ['Dana'])), []);

// The name as a word, any case; not inside other words.
assert.deepEqual(reasons('Project X', 'group', msg('Alex', 'ask guy about it')), ['name']);
assert.deepEqual(reasons('Project X', 'group', msg('Alex', 'GUY, ping')), ['name']);
for (const text of ['hey guys', 'Guyana trip', 'the guyline', 'nothing here']) assert.deepEqual(reasons('Project X', 'group', msg('Alex', text)), [], text);

// My own messages never alert, except in the self-chat test harness.
assert.deepEqual(reasons('Alex Smith', 'dm', msg('Guy Michaely', 'guy here')), []);
assert.deepEqual(reasons('Alex Smith', 'dm', msg('You', 'guy here')), []);
assert.deepEqual(reasons('Guy Michaely (You)', 'self', msg('Guy Michaely', 'test guy')), ['name']);
assert.deepEqual(reasons('Guy Michaely (You)', 'self', msg('Guy Michaely', 'plain note')), []);

console.log('Rules: DM by chat ID with name fallback, mentions, word-boundary name match and self exclusion passed.');
