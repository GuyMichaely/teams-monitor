import './smoke-env.mjs';
import assert from 'node:assert/strict';
import { bindNames, DEFAULT_POLICIES, matchPolicies, messageFacts, validatePolicies, withCurrentChatNames } from '../src/policies.mjs';
import { compile, completionContext, evaluate, fuzzyMatch, mentionArg, renameChats } from '../src/policy-lang.mjs';

const me = ['Guy Michaely', 'Guy'], ME = '8:orgid:guy', DANA = '8:orgid:dana', DANA_ABRAMS = '8:orgid:dana-a';
const DM = '19:a_b@unq.gbl.spaces', GROUP = '19:x@thread.v2', RELEASE = '19:release@thread.v2';
// mentions: [{ id, name }] as teams.mjs reads them; a bare string is a label without a user ID.
const facts = (chat, threadId, author, text, mentions = [], meId = ME) => messageFacts({ chat, threadId, meId, me,
  message: { author, text, mentions: mentions.map(m => typeof m === 'string' ? { id: null, name: m } : m) } });
const names = (policies, f) => matchPolicies(policies, f).matched.map(p => p.name);

// The defaults reproduce the alerts that were hardcoded before policies.
validatePolicies(DEFAULT_POLICIES);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', DM, 'Alex Smith', 'lunch?')), ['Direct messages']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', 'lunch?')), []);
// A custom-named group chat that matches the author is still not a DM; without an ID the name fallback applies.
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', GROUP, 'Alex Smith', 'lunch?')), []);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Alex Smith', null, 'Alex Smith', 'lunch?')), ['Direct messages']);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@GM can you look', [{ id: ME, name: 'GM' }])), ['Mentions of me'], 'by my user ID, whatever the label');
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Guy can you look', [{ id: '8:orgid:other-guy', name: 'Guy' }])), ['My name'], 'another Guy is not me');
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Guy can you look', ['@Guy'])), ['Mentions of me', 'My name'], 'no user ID: my exact mention names');
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Guy can you look', [{ id: ME, name: 'Guy' }], null)), ['Mentions of me', 'My name'], 'my ID not known yet: my exact mention names');
assert.deepEqual(names(DEFAULT_POLICIES, facts('Project X', GROUP, 'Alex', '@Dana can you look', [{ id: DANA, name: 'Dana' }])), []);
for (const text of ['ask guy about it', 'GUY, ping', '(guy)']) assert.deepEqual(names(DEFAULT_POLICIES, facts('P', GROUP, 'Alex', text)), ['My name'], text);
for (const text of ['hey guys', 'Guyana trip', 'the guyline']) assert.deepEqual(names(DEFAULT_POLICIES, facts('P', GROUP, 'Alex', text)), [], text);

// Each chat kind has its name; is_group is group chats only.
const kinds = { is_dm: '19:a_b@unq.gbl.spaces', is_group: GROUP, is_meeting: '19:meeting_m@thread.v2', is_channel: '19:c@thread.tacv2' };
for (const [name, id] of Object.entries(kinds)) for (const [other, otherId] of Object.entries(kinds))
  assert.equal(evaluate(compile(name).ast, facts('X', otherId, 'Alex', 'hi')), name === other, `${name} in ${other}`);
assert.deepEqual(names(DEFAULT_POLICIES, facts('Brain Break > General', '19:c@thread.tacv2', 'Alex', 'hi @Guy', [{ id: ME, name: 'Guy' }])), ['Mentions of me', 'My name'], 'channels go through the policies');

// The language, with JavaScript precedence: || < && < | < ^ < & < ==/!= (left to right) < !.
const f = facts('Release Team', RELEASE, 'Dana', 'deployment finished, no action needed', [{ id: DANA, name: 'Dana' }, { id: ME, name: 'Guy' }]);
const is = (text, expected, bindings) => assert.equal(evaluate(compile(text).ast, f, bindings), expected, text);
is('true && !false', true);
// Numbers are true and false too: 0 is false, any other number is true.
is('0', false); is('0.0', false); is('1', true); is('42', true); is('.5', true);
is('is_group && 0', false); is('0 || is_group', true); is('1 && !0', true);
is('is_dm || is_group && false', false, '&& binds tighter than ||');
is('(is_dm || is_group) && true', true);
is('!is_dm == is_group', true, '! binds tightest: (!is_dm) == is_group');
is('!is_group != contains("deployment")', true);
is('true != false != true', false, 'left to right: (true != false) != true');
is('true == true == false', false);
is('true ^ true ^ true', true, '^ is left-to-right parity');
is('false | true & false', false, '& binds tighter than |');
is('is_group & false == false', true, '== binds tighter than &, as in JavaScript: is_group & (false == false)');
is('is_group // a comment\n  && true', true);
// Chats match by Teams ID when bound, so a renamed group chat still matches; by name otherwise.
is('chat("Old name")', true, { chats: { 'Old name': RELEASE } });
is('chat("Release Team")', false, { chats: { 'Release Team': GROUP } });
is('chat("release team", "Other")', true);
is('contains("no action")', true);
is('contains("deploy")', false, 'whole words only');
is('contains("nothing", "finished")', true, 'any of several');
is(String.raw`regex("deploy(ed|ment)\b")`, true, 'a backslash other than \n \t \r \\ \" \' is kept for the regex');
is(String.raw`regex("needed\n")`, false, '\n is a newline, which the text does not have');
is('regex("^DEPLOYMENT")', true, 'regex ignores case');
// Mentions work as in Teams: a bound name is that person however the mention is labelled
// ("@Dana" shortened from Dana Cohen); an unbound name needs the exact label.
const dana = { people: { 'Dana Cohen': DANA } };
is('mentions(me)', true);
is('mentions("Dana Cohen")', true, dana);
is('mentions("Dana Cohen")', false, { people: { 'Dana Cohen': DANA_ABRAMS } });
is('mentions("Dana Cohen")', false);
is('mentions("dana")', true);
is('mentions("Alex")', false);
is('mentions()', true);
// Names in mentions(…) need no quotes; a name with a comma or parentheses does.
is('mentions(Dana Cohen)', true, dana);
is('mentions( Dana Cohen , Alex)', true, dana);
is('mentions(Alex) || mentions(me)', true);
assert.deepEqual(compile('mentions(me, Dana Cohen, "Snow, Sikitia R (DOR)", Bob // later\n)').people, ['Dana Cohen', 'Snow, Sikitia R (DOR)', 'Bob']);
assert.equal(mentionArg('Dana Cohen'), 'Dana Cohen');
assert.equal(mentionArg('Snow, Sikitia R (DOR)'), '"Snow, Sikitia R (DOR)"');
assert.equal(mentionArg('me'), '"me"', 'a person named "me" is not me');
const labelOnly = facts('P', GROUP, 'Alex', '@Dana Cohen hi', ['Dana Cohen']);
assert.equal(evaluate(compile('mentions("Dana Cohen")').ast, labelOnly, dana), true, 'a mention without a user ID falls back to its exact label');
assert.equal(evaluate(compile('mentions()').ast, facts('P', GROUP, 'Alex', 'hi')), false);

// Errors point at the problem.
const error = text => { try { compile(text); } catch (e) { return `${e.where}: ${e.message}`; } assert.fail(`${text} compiled`); };
assert.equal(error('is_dmm'), 'line 1, col 1: unknown name "is_dmm"; did you mean is_dm?');
assert.equal(error('contians("x")'), 'line 1, col 1: unknown function "contians"; did you mean contains?');
assert.equal(error('is_dm &&'), 'line 1, col 9: expected a condition after this');
assert.equal(error('(is_dm'), 'line 1, col 7: expected ")"');
assert.equal(error('is_dm\n  && regex("(")'), 'line 2, col 12: invalid regex: missing )');
assert.equal(error('contains("x") contains("y")'), 'line 1, col 15: expected && or || before "contains"');
assert.equal(error('contains(1)'), 'line 1, col 10: expected text in quotes');
assert.equal(error('chat(me)'), 'line 1, col 6: chat(…) takes text in quotes; "me" only works in mentions(…)');
assert.equal(error('is_dm and is_group'), 'line 1, col 7: expected && or || before "and"');
assert.equal(error('is_dm # note'), 'line 1, col 7: expected && or || before "#"');
assert.match(error('contains("open'), /missing its closing quote/);
assert.equal(error('mentions(Snow, Sikitia R (DOR))'), 'line 1, col 16: a name with parentheses or a comma needs quotes, e.g. "Snow, Sikitia R (DOR)"');
assert.equal(error('chat(Release)'), 'line 1, col 6: chat(…) takes text in quotes', 'only mentions(…) takes bare names');
assert.match(error(''), /write a condition/);
assert.match(error('"deploy"'), /goes inside a function/);

// One alert at the shortest delay among matching policies; disabled ones don't count.
const policies = validatePolicies([
  { id: 'all', name: 'Everything later', delaySeconds: 600, when: 'true' },
  { id: 'release', name: 'Release, not routine', delaySeconds: 60, when: 'chat("Release Team") && !contains("no action")', chats: { 'Release Team': RELEASE } },
  { id: 'off', name: 'Disabled', enabled: false, delaySeconds: 0, when: 'true' },
]);
assert.deepEqual(matchPolicies(policies, f), { matched: [{ id: 'all', name: 'Everything later', delaySeconds: 600 }], delaySeconds: 600 });
assert.equal(matchPolicies(policies, facts('Release Team', RELEASE, 'Dana', 'prod is down')).delaySeconds, 60);
assert.deepEqual(matchPolicies([], f), { matched: [], delaySeconds: null });

// Validation names the policy and the position.
const bad = (when, extra = {}) => () => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 0, when, ...extra }]);
assert.throws(bad('regex("(")'), /^Error: Policy 1 \(X\): line 1, col 7: invalid regex/);
assert.throws(bad({ type: 'dm' }), /condition must be text/);
assert.throws(bad('true', { chats: { A: 5 } }), /chat names to Teams chat IDs/);
assert.throws(bad('true', { people: ['x'] }), /names to Teams user IDs/);
assert.throws(() => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 1.5, when: 'true' }]), /whole number/);
assert.throws(() => validatePolicies([{ id: 'x', name: 'X', delaySeconds: 0, when: 'true' }, { id: 'x', name: 'Y', delaySeconds: 0, when: 'true' }]), /unique id/);
assert.throws(bad('!'.repeat(100) + 'true'), /nested too deeply/);

// Saving binds chat names to IDs; renamed chats show under their new names.
const list = { chats: [{ id: RELEASE, name: 'Release Team' }, { id: 'm1', name: 'Teams meeting' }], otherChats: [{ id: 'm2', name: 'Teams meeting' }, { id: 'h1', name: 'Hidden chat' }],
  people: [{ id: DANA, name: 'Dana Cohen' }, { id: DANA_ABRAMS, name: 'Dana Abrams' }, { id: 'a1', name: 'Andrew Coe' }, { id: 'a2', name: 'Andrew Coe' }] };
const [bound] = bindNames([{ id: 'p', name: 'P', delaySeconds: 0, people: { Left: 'old-person' },
  when: 'chat("Release Team", "Teams meeting", "Gone", "Hidden chat") || mentions(me, "dana cohen", "Andrew Coe", "Newcomer", "Left")', chats: { Gone: 'old-id' } }], list);
assert.deepEqual(bound.chats, { 'Release Team': RELEASE, Gone: 'old-id', 'Hidden chat': 'h1' }, 'unique names bind, cache-only chats too; shared names stay by name; earlier bindings survive');
assert.deepEqual(bound.people, { 'dana cohen': DANA, Left: 'old-person' }, 'people bind the same way; shared and unseen names match by label');
assert.equal(evaluate(compile(bound.when).ast, facts('P', GROUP, 'Alex', '@Dana hi', [{ id: DANA, name: 'Dana' }]), bound), true);
assert.equal(evaluate(compile(bound.when).ast, facts('P', GROUP, 'Alex', '@Dana hi', [{ id: DANA_ABRAMS, name: 'Dana' }]), bound), false, 'Dana Abrams is not Dana Cohen');
assert.equal(evaluate(compile(bound.when).ast, facts('P', GROUP, 'Alex', '@Newcomer hi', [{ id: 'n', name: 'Newcomer' }]), bound), true, 'a name not seen yet matches its exact label');
const [renamed] = withCurrentChatNames([bound], { chats: [{ id: RELEASE, name: 'Releases' }] });
assert.equal(renamed.when, 'chat("Releases", "Teams meeting", "Gone", "Hidden chat") || mentions(me, "dana cohen", "Andrew Coe", "Newcomer", "Left")');
assert.deepEqual(renamed.chats, { Releases: RELEASE, Gone: 'old-id', 'Hidden chat': 'h1' });
assert.equal(renameChats('chat("A") || contains("A")', new Map([['A', 'B "x"']])), String.raw`chat("B \"x\"") || contains("A")`);

// Editor helpers: what to complete at the caret, and the fuzzy chat match.
assert.deepEqual(completionContext('chat("Rel', 9), { kind: 'string', from: 5, to: 9, query: 'Rel', call: 'chat' });
assert.deepEqual(completionContext('mentions(me, ', 13), { kind: 'arg', from: 13, to: 13, query: '', call: 'mentions' });
assert.deepEqual(completionContext('mentions(me, Dan', 16), { kind: 'string', from: 13, to: 16, query: 'Dan', call: 'mentions', bare: true });
assert.equal(completionContext('is_d', 4).kind, 'name');
assert.equal(completionContext('is_dm // chat("', 15), null, 'nothing inside comments');
assert.deepEqual(fuzzyMatch('rt', 'Release Team').indexes, [0, 8], 'word starts');
assert(fuzzyMatch('team', 'Release Team').score > fuzzyMatch('rt', 'Release Team').score, 'substrings rank first');
assert.equal(fuzzyMatch('xyz', 'Release Team'), null);

console.log('Policies: defaults, JavaScript precedence, chats by ID, mentions by Teams user ID with an exact-label fallback, errors with positions, shortest delay, validation, chat and people binding and renames, completion passed.');
