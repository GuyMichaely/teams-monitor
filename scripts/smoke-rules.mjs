import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { chatKind, isSelf } from '../src/rules.mjs';

assert.equal(chatKind('19:aaaa-1_bbbb-2@unq.gbl.spaces'), 'dm');
assert.equal(chatKind('19:abc123@thread.v2'), 'group');
assert.equal(chatKind('19:meeting_xyz@thread.v2'), 'meeting');
assert.equal(chatKind('19:abc@thread.tacv2'), 'channel');
assert.equal(chatKind('19:abc@thread.skype'), 'channel');
assert.equal(chatKind('48:notes'), 'self');
assert.equal(chatKind(null), 'unknown');

const me = ['Guy Michaely', 'Guy'];
for (const author of ['Guy Michaely', 'guy', 'You', '', '@Guy']) assert.equal(isSelf(author, me), true, author);
for (const author of ['Alex Smith', 'Guyana Bot']) assert.equal(isSelf(author, me), false, author);

console.log('Rules: chat kinds from Teams thread IDs and own-message detection passed.');
