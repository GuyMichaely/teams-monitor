// The alert policy condition language: a small Python-flavoured boolean
// expression over a message, for example
//   chat("Release Team") and not contains("no action needed")
//   mentions(me, "Dana Cohen") or (is_dm and !regex(r"^(ok|thanks)\b"))
//
// Precedence is Python's, lowest first: or, and, not, == / != (chained as in
// Python: a != b != c means a != b and b != c), |, ^, &. The C-style ||, && and !
// are accepted too; ! binds tightest, like Python's ~. # starts a comment.
//
// Browser-safe with no imports: the dashboard loads this same file
// (/policy-lang.mjs) for highlighting, completion and instant error messages.

export const FUNCTIONS = {
  contains: { signature: 'contains("word or phrase", …)', doc: 'The text contains any of these whole words or phrases, in any case' },
  regex: { signature: 'regex("pattern")', doc: 'The text matches this regular expression, in any case' },
  chat: { signature: 'chat("Chat name", …)', doc: 'The message is in one of these chats' },
  mentions: { signature: 'mentions(me, "Name", …)', doc: 'The message @mentions any of these people, however Teams shortens the name; mentions() is any mention' },
};
export const NAMES = {
  is_dm: 'In a one-on-one chat',
  is_group: 'In a group or meeting chat',
  True: 'Always true',
  False: 'Always false',
};
const CONSTANTS = { True: true, False: false, true: true, false: false };
const KEYWORDS = new Set(['and', 'or', 'not']);
const MAX_TEXT = 4000, MAX_DEPTH = 60, MAX_VALUE = 500;

export const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/^@\s*/, '');

export class PolicySyntaxError extends Error {
  constructor(message, start, end, text) {
    super(message);
    this.start = start; this.end = Math.max(end, start);
    const before = text.slice(0, start).split('\n');
    this.line = before.length; this.col = before.at(-1).length + 1;
  }
  get where() { return `line ${this.line}, col ${this.col}`; }
}

// ---- tokens ---------------------------------------------------------------------

function readString(text, start, quoteAt, raw) {
  const quote = text[quoteAt];
  let i = quoteAt + 1, value = '';
  while (i < text.length && text[i] !== quote && text[i] !== '\n') {
    if (text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      const next = text[i + 1];
      // Python: raw strings keep the backslash; unknown escapes keep it too.
      if (raw) value += '\\' + next;
      else value += { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[next] ?? '\\' + next;
      i += 2;
    } else value += text[i++];
  }
  const closed = text[i] === quote;
  return { type: 'string', start, end: closed ? i + 1 : i, value, closed, raw, contentStart: quoteAt + 1 };
}

/** Every token, including whitespace and comments, so the dashboard can redraw the exact text. */
export function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const start = i, c = text[i];
    if (/\s/.test(c)) { while (i < text.length && /\s/.test(text[i])) i++; tokens.push({ type: 'ws', start, end: i }); continue; }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; tokens.push({ type: 'comment', start, end: i }); continue; }
    if (c === '"' || c === "'") { const token = readString(text, start, start, false); tokens.push(token); i = token.end; continue; }
    if (/[A-Za-z_]/.test(c)) {
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i++;
      const word = text.slice(start, i);
      if ((word === 'r' || word === 'R') && (text[i] === '"' || text[i] === "'")) {
        const token = readString(text, start, i, true); tokens.push(token); i = token.end; continue;
      }
      tokens.push({ type: 'name', start, end: i, text: word });
      continue;
    }
    const two = text.slice(i, i + 2);
    const op = ['||', '&&', '==', '!='].includes(two) ? two : '!|&^(),'.includes(c) ? c : null;
    if (op) { i += op.length; tokens.push({ type: 'op', start, end: i, text: op }); continue; }
    i++;
    tokens.push({ type: 'error', start, end: i, text: c });
  }
  return annotate(tokens);
}

const significant = token => token.type !== 'ws' && token.type !== 'comment';

// Marks each token with the function whose parentheses contain it (call), and
// what follows it, for highlighting, completion and renames.
function annotate(tokens) {
  const stack = [];
  let last = null;
  for (const token of tokens) {
    if (!significant(token)) { token.call = stack.at(-1) ?? null; continue; }
    if (token.type === 'op' && token.text === '(') stack.push(last?.type === 'name' && !KEYWORDS.has(last.text) ? last.text : null);
    else if (token.type === 'op' && token.text === ')') stack.pop();
    token.call = stack.at(-1) ?? null;
    if (last) last.next = token;
    last = token;
  }
  return tokens;
}

// ---- parser ---------------------------------------------------------------------

class Parser {
  constructor(text) {
    this.text = text;
    this.tokens = tokenize(text).filter(significant);
    this.i = 0; this.depth = 0;
  }
  peek() { return this.tokens[this.i]; }
  take() { return this.tokens[this.i++]; }
  fail(message, token = this.peek()) {
    const at = token ? token.start : this.text.length;
    throw new PolicySyntaxError(message, at, token ? token.end : at, this.text);
  }
  is(...values) {
    const token = this.peek();
    return !!token && (token.type === 'op' || token.type === 'name') && values.includes(token.text);
  }
  nest(parse) {
    if (++this.depth > MAX_DEPTH) this.fail('the condition is nested too deeply');
    try { return parse(); } finally { this.depth--; }
  }
  chain(type, operators, next) {
    const args = [next()];
    while (this.is(...operators)) { this.take(); args.push(next()); }
    return args.length > 1 ? { t: type, args } : args[0];
  }
  expression() { return this.chain('or', ['or', '||'], () => this.and()); }
  and() { return this.chain('and', ['and', '&&'], () => this.not()); }
  not() {
    if (!this.is('not')) return this.comparison();
    this.take();
    return { t: 'not', arg: this.nest(() => this.not()) };
  }
  comparison() {
    const args = [this.bitOr()], ops = [];
    while (this.is('==', '!=')) { ops.push(this.take().text); args.push(this.bitOr()); }
    return ops.length ? { t: 'cmp', ops, args } : args[0];
  }
  bitOr() { return this.chain('or', ['|'], () => this.bitXor()); }
  bitXor() {
    let left = this.bitAnd();
    while (this.is('^')) { this.take(); left = { t: 'xor', args: [left, this.bitAnd()] }; }
    return left;
  }
  bitAnd() { return this.chain('and', ['&'], () => this.unary()); }
  unary() {
    if (!this.is('!')) return this.primary();
    this.take();
    return { t: 'not', arg: this.nest(() => this.unary()) };
  }
  primary() {
    const token = this.peek();
    if (!token) this.fail(this.tokens.length ? 'expected a condition after this' : 'write a condition, e.g. contains("deploy")', this.tokens.at(-1) && { start: this.text.length, end: this.text.length });
    if (token.type === 'op' && token.text === '(') {
      this.take();
      const inner = this.nest(() => this.expression());
      if (!this.is(')')) this.fail('expected ")"');
      this.take();
      return inner;
    }
    if (token.type === 'string') {
      if (!token.closed) this.fail('this text is missing its closing quote');
      this.fail('text in quotes goes inside a function, e.g. contains("…")');
    }
    if (token.type === 'error') this.fail(`unexpected character "${token.text}"`);
    if (token.type === 'op') this.fail(`unexpected "${token.text}"`);
    if (KEYWORDS.has(token.text)) this.fail(`expected a condition before "${token.text}"`);
    this.take();
    if (!this.is('(')) return { t: 'name', name: token.text, start: token.start, end: token.end };
    this.take();
    const args = [];
    while (!this.is(')')) {
      const arg = this.peek();
      if (!arg) this.fail('expected ")" to close ' + token.text + '(…)');
      if (arg.type === 'string') {
        if (!arg.closed) this.fail('this text is missing its closing quote', arg);
        args.push({ t: 'str', value: arg.value, start: arg.start, end: arg.end });
      } else if (arg.type === 'name' && !KEYWORDS.has(arg.text)) args.push({ t: 'name', name: arg.text, start: arg.start, end: arg.end });
      else this.fail('expected text in quotes', arg);
      this.take();
      if (this.is(',')) this.take();
      else if (!this.is(')')) this.fail('expected "," or ")"');
    }
    const close = this.take();
    return { t: 'call', fn: token.text, args, start: token.start, end: close.end, nameEnd: token.end };
  }
}

// ---- checking -------------------------------------------------------------------

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole word or phrase, any case: "guy" matches "@Guy," but not "guys".
const wordPattern = value => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegex(value.trim())}($|[^\\p{L}\\p{N}_])`, 'iu');

function closest(word, candidates) {
  const distance = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let previous = row[0]; row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const current = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1));
        previous = current;
      }
    }
    return row[b.length];
  };
  const best = candidates.map(c => [c, distance(word, c)]).sort((a, b) => a[1] - b[1])[0];
  return best && best[1] <= Math.max(2, Math.floor(word.length / 3)) ? best[0] : null;
}

/**
 * Parse and check a condition. Returns { ast, chats, people }: the chat names and
 * person names it refers to. Throws PolicySyntaxError with a position.
 */
export function compile(text) {
  if (typeof text !== 'string') throw new PolicySyntaxError('the condition must be text', 0, 0, '');
  if (text.length > MAX_TEXT) throw new PolicySyntaxError('the condition is too long', MAX_TEXT, text.length, text);
  const parser = new Parser(text);
  const ast = parser.expression();
  if (parser.peek()) {
    const token = parser.peek();
    parser.fail(token.type === 'op' && token.text === ')' ? 'this ")" has no matching "("' : `expected "and" or "or" before "${token.text ?? text.slice(token.start, token.end)}"`);
  }
  const chats = [], people = [];
  const fail = (message, node) => { throw new PolicySyntaxError(message, node.start, node.end, text); };
  const strings = (node, min) => {
    if (node.args.length < min) fail(`${node.fn}(…) needs ${min === 1 ? 'something to match' : 'an argument'} in quotes`, { start: node.start, end: node.end });
    for (const arg of node.args) {
      if (arg.t !== 'str') fail(`${node.fn}(…) takes text in quotes${arg.name === 'me' ? '; "me" only works in mentions(…)' : ''}`, arg);
      if (!arg.value.trim()) fail('this text is empty', arg);
      if (arg.value.length > MAX_VALUE) fail('this text is too long', arg);
    }
  };
  const check = node => {
    switch (node.t) {
      case 'or': case 'and': case 'xor': case 'cmp': node.args.forEach(check); return;
      case 'not': check(node.arg); return;
      case 'name':
        if (node.name in CONSTANTS) { node.t = 'const'; node.value = CONSTANTS[node.name]; return; }
        if (node.name in NAMES) return;
        if (node.name === 'me') fail('"me" only works inside mentions(…)', node);
        if (node.name in FUNCTIONS) fail(`${node.name} is a function: ${FUNCTIONS[node.name].signature}`, node);
        { const guess = closest(node.name, [...Object.keys(NAMES), ...Object.keys(FUNCTIONS)]);
          fail(`unknown name "${node.name}"${guess ? `; did you mean ${guess}?` : ''}`, node); }
        return;
      case 'call': {
        const at = { start: node.start, end: node.nameEnd };
        if (node.fn in NAMES || node.fn in CONSTANTS) fail(`${node.fn} is not a function; write it without ( )`, at);
        if (!(node.fn in FUNCTIONS)) {
          const guess = closest(node.fn, Object.keys(FUNCTIONS));
          fail(`unknown function "${node.fn}"${guess ? `; did you mean ${guess}?` : ''}`, at);
        }
        if (node.fn === 'contains') { strings(node, 1); node.patterns = node.args.map(arg => wordPattern(arg.value)); }
        if (node.fn === 'regex') {
          strings(node, 1);
          if (node.args.length !== 1) fail('regex(…) takes one pattern; combine patterns with |', node.args[1]);
          try { node.pattern = new RegExp(node.args[0].value, 'i'); } catch (error) { fail(`invalid regex: ${error.message.replace(/^Invalid regular expression: /, '')}`, node.args[0]); }
        }
        if (node.fn === 'chat') { strings(node, 1); chats.push(...node.args.map(arg => arg.value)); }
        if (node.fn === 'mentions') {
          for (const arg of node.args) {
            if (arg.t === 'name' && arg.name !== 'me') fail(`mentions(…) takes me or a name in quotes, not ${arg.name}`, arg);
            if (arg.t === 'str' && !arg.value.trim()) fail('this name is empty', arg);
            if (arg.t === 'str') people.push(arg.value);
          }
        }
      }
    }
  };
  check(ast);
  return { ast, chats, people };
}

// ---- evaluation -----------------------------------------------------------------

/**
 * facts: { chat, threadId, kind, text, mentions: [{ id, name (normalized label) }], mentionsMe }.
 * bindings: { chats, people }: names as written -> Teams chat IDs and user IDs, so a
 * renamed chat still matches and a person matches however their mention is labelled.
 */
export function evaluate(node, facts, bindings = {}) {
  const value = child => evaluate(child, facts, bindings);
  switch (node.t) {
    case 'or': return node.args.some(value);
    case 'and': return node.args.every(value);
    case 'not': return !value(node.arg);
    case 'xor': return value(node.args[0]) !== value(node.args[1]);
    case 'cmp': {
      let left = value(node.args[0]);
      for (let k = 0; k < node.ops.length; k++) {
        const right = value(node.args[k + 1]);
        if ((node.ops[k] === '==') !== (left === right)) return false;
        left = right;
      }
      return true;
    }
    case 'const': return node.value;
    case 'name': return node.name === 'is_dm' ? facts.kind === 'dm' : node.name === 'is_group' ? facts.kind === 'group' : false;
    case 'call':
      switch (node.fn) {
        case 'contains': return node.patterns.some(pattern => pattern.test(facts.text));
        case 'regex': return node.pattern.test(facts.text);
        case 'chat': return node.args.some(({ value: name }) => {
          const id = bindings.chats?.[name];
          return id && facts.threadId ? id === facts.threadId : normalize(name) === normalize(facts.chat);
        });
        case 'mentions':
          if (!node.args.length) return facts.mentions.length > 0;
          return node.args.some(arg => {
            if (arg.t === 'name') return facts.mentionsMe;
            // A bound name is that person whatever the label shows; any other name needs the exact label.
            const id = bindings.people?.[arg.value], name = normalize(arg.value);
            return facts.mentions.some(m => id && m.id ? m.id === id : m.name === name);
          });
      }
  }
  return false;
}

// ---- editing helpers (dashboard and server) --------------------------------------

export const quote = value => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/** Rewrite chat("old") arguments to new names (Map old -> new), keeping everything else. */
export function renameChats(text, renames) {
  let out = '', at = 0;
  for (const token of tokenize(text)) {
    if (token.type === 'string' && token.closed && token.call === 'chat' && renames.has(token.value)) {
      out += text.slice(at, token.start) + quote(renames.get(token.value));
      at = token.end;
    }
  }
  return out + text.slice(at);
}

/** Token classes for highlighting: kw, fn, name, ref (a chat or person), str, op, comment, bad. */
export function classify(text) {
  return tokenize(text).map(token => {
    let cls = token.type;
    if (token.type === 'name') {
      const called = token.next?.type === 'op' && token.next.text === '(';
      cls = KEYWORDS.has(token.text) ? 'kw'
        : called ? (token.text in FUNCTIONS ? 'fn' : 'bad')
        : token.text in NAMES || token.text in CONSTANTS || (token.text === 'me' && token.call === 'mentions') ? 'name' : 'bad';
    } else if (token.type === 'string') cls = !token.closed ? 'bad' : token.call === 'chat' || token.call === 'mentions' ? 'ref' : 'str';
    else if (token.type === 'error') cls = 'bad';
    return { start: token.start, end: token.end, cls };
  });
}

/**
 * What to complete at the caret:
 *   { kind: 'name', from, to, query, call }       an identifier being typed
 *   { kind: 'string', from, to, query, call }     inside "…" (call is the function)
 *   { kind: 'arg', from, to, query: '', call }    an empty argument slot of chat/mentions
 * from/to is the text a completion replaces. null when there is nothing to offer.
 */
export function completionContext(text, caret) {
  const tokens = tokenize(text);
  let before = null;
  for (const token of tokens) {
    if (token.type === 'comment' && token.start < caret && caret <= token.end) return null;
    if (token.type === 'name' && token.start < caret && caret <= token.end)
      return { kind: 'name', from: token.start, to: token.end, query: text.slice(token.start, caret), call: token.call };
    if (token.type === 'string' && caret >= token.contentStart && (caret < token.end || (!token.closed && caret <= token.end)))
      return { kind: 'string', from: token.start, to: token.end, query: text.slice(token.contentStart, caret), call: token.call };
    if (significant(token) && token.end <= caret) before = token;
  }
  if (before?.type === 'op' && (before.text === '(' || before.text === ',') && (before.call === 'chat' || before.call === 'mentions'))
    return { kind: 'arg', from: caret, to: caret, query: '', call: before.call };
  return null;
}

/**
 * Fuzzy match for the chat and people pickers: a substring scores best, then
 * letters in order, preferring word starts and runs. Returns null for no match,
 * else { score, indexes } (matched character positions, for bolding).
 */
export function fuzzyMatch(query, candidate) {
  const q = query.toLowerCase().replace(/\s+/g, ''), c = candidate.toLowerCase();
  if (!q) return { score: 0, indexes: [] };
  const at = c.indexOf(query.toLowerCase().trim());
  if (at >= 0 && query.trim()) {
    const length = query.trim().length;
    return { score: 1000 - at + (at === 0 || /[^\p{L}\p{N}]/u.test(c[at - 1]) ? 200 : 0), indexes: Array.from({ length }, (_, k) => at + k) };
  }
  let score = 0, from = 0, last = -2;
  const indexes = [];
  for (const ch of q) {
    let found = -1;
    // Prefer the next word start with this letter, else the next occurrence.
    for (let k = from; k < c.length; k++) if (c[k] === ch && (k === 0 || /[^\p{L}\p{N}]/u.test(c[k - 1]))) { found = k; break; }
    if (found < 0 || (last >= 0 && c.indexOf(ch, from) === last + 1)) found = c.indexOf(ch, from);
    if (found < 0) return null;
    const wordStart = found === 0 || /[^\p{L}\p{N}]/u.test(c[found - 1]);
    score += (found === last + 1 ? 15 : 0) + (wordStart ? 10 : 0) - Math.min(found - from, 10);
    indexes.push(found); last = found; from = found + 1;
  }
  return { score, indexes };
}
