import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { DEFAULT_POLICIES, evaluate, matchPolicies, messageFacts, validatePolicies } from '../src/policies.mjs';

const me = ['Guy Michaely', 'Guy'];
const DM = '19:a_b@unq.gbl.spaces', GROUP = '19:x@thread.v2', RELEASE = '19:release@thread.v2';
const facts = (chat, threadId, author, text, mentions = []) => messageFacts({ chat, threadId, message: { author, text, mentions }, me });
const names = (policies, f) => matchPolicies(policies, f).matched.map(p => p.name);

// The defaults reproduce the alerts the MVP had hardcoded.
validatePolicies(DEFAULT_POLICIES);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', DM, 'Alex Smith', 'lunch?')), ['Direct messages']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', 'lunch?')), []);
// A custom-named group chat that matches the author is still not a DM; without an ID the name fallback applies.
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', GROUP, 'Alex Smith', 'lunch?')), []);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', null, 'Alex Smith', 'lunch?')), ['Direct messages']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@GM can you look', ['Guy Michaely'])), ['Mentions of me']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Guy can you look', ['@Guy'])), ['Mentions of me', 'My name']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Dana can you look', ['Dana'])), []);
for (const text of ['ask guy about it', 'GUY, ping', '(guy)']) assert.deepEqual(names(DEFAULT_POLICIES, facts('P', GROUP, 'Alex', text)), ['My name'], text);
for (const text of ['hey guys', 'Guyana trip', 'the guyline']) assert.deepEqual(names(DEFAULT_POLICIES, facts('P', GROUP, 'Alex', text)), [], text);

// Operators.
const f = facts('Release Team', RELEASE, 'Dana', 'deployment finished, no action needed');
const t = { type: 'any' }, no = { type: 'dm' };
assert.equal(evaluate({ type: 'and', of: [t, t] }, f), true);
assert.equal(evaluate({ type: 'and', of: [t, no] }, f), false);
assert.equal(evaluate({ type: 'or', of: [no, t] }, f), true);
assert.equal(evaluate({ type: 'not', of: [no] }, f), true);
assert.equal(evaluate({ type: 'xor', of: [t, no] }, f), true);
assert.equal(evaluate({ type: 'xor', of: [t, t] }, f), false);
assert.equal(evaluate({ type: 'xor', of: [t, t, t] }, f), false, 'xor means exactly one, also for three');
assert.equal(evaluate({ type: 'group' }, f), true);
// Chats match by Teams ID, so a renamed group chat still matches; name only when the ID is missing.
assert.equal(evaluate({ type: 'chats', chats: [{ id: RELEASE, name: 'Old name' }] }, f), true);
assert.equal(evaluate({ type: 'chats', chats: [{ id: GROUP, name: 'Release Team' }] }, f), false);
assert.equal(evaluate({ type: 'chats', chats: [{ name: 'release team' }] }, f), true);
assert.equal(evaluate({ type: 'contains', value: 'no action' }, f), true);
assert.equal(evaluate({ type: 'contains', value: 'deploy' }, f), false, 'whole words only');
assert.equal(evaluate({ type: 'regex', value: 'deploy(ed|ment)' }, f), true);
assert.equal(evaluate({ type: 'regex', value: '^DEPLOYMENT' }, f), true, 'regex ignores case');

// One alert at the shortest delay among matching policies; disabled ones don't count.
const policies = validatePolicies([
  { id: 'all', name: 'Everything later', delaySeconds: 600, when: { type: 'any' } },
  { id: 'release', name: 'Release, not routine', delaySeconds: 60,
    when: { type: 'and', of: [{ type: 'chats', chats: [{ id: RELEASE, name: 'Release Team' }] }, { type: 'not', of: [{ type: 'contains', value: 'no action' }] }] } },
  { id: 'off', name: 'Disabled', enabled: false, delaySeconds: 0, when: { type: 'any' } },
]);
assert.deepEqual(matchPolicies(policies, f), { matched: [{ id: 'all', name: 'Everything later', delaySeconds: 600 }], delaySeconds: 600 });
assert.equal(matchPolicies(policies, facts('Release Team', RELEASE, 'Dana', 'prod is down')).delaySeconds, 60);
assert.deepEqual(matchPolicies([], f), { matched: [], delaySeconds: null });

// Validation names the broken part.
const bad = when => () => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 0, when }]);
assert.throws(bad({ type: 'regex', value: '(' }), /invalid regex/);
assert.throws(bad({ type: 'contains', value: ' ' }), /enter the text/);
assert.throws(bad({ type: 'chats', chats: [] }), /pick at least one chat/);
assert.throws(bad({ type: 'not', of: [t, t] }), /exactly one/);
assert.throws(bad({ type: 'and', of: [] }), /at least one/);
assert.throws(bad({ type: 'teleport' }), /unknown condition/);
assert.throws(() => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 1.5, when: t }]), /whole number/);
assert.throws(() => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 0, when: t }, { id: 'x', name: 'Y', delaySeconds: 0, when: t }]), /unique id/);
let deep = t;
for (let i = 0; i < 9; i++) deep = { type: 'not', of: [deep] };
assert.throws(bad(deep), /nested too deeply/);

console.log('Policies: defaults match the old hardcoded alerts, and/or/xor/not, chats by ID, words, regex, shortest delay, disabled policies and validation passed.');
