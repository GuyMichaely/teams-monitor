// The alert policy condition language: a small boolean expression over a message,
// written like JavaScript/TypeScript, for example
//   chat("Release Team") && !contains("no action needed")
//   mentions(me, "Dana Cohen") || (is_dm && !regex("^(ok|thanks)\b"))
//
// Precedence is JavaScript's, lowest first: ||, &&, |, ^, &, == and != (left to
// right), then ! binds tightest. // starts a comment. true and false can also be
// written as numbers: 0 is false, any other number is true. In strings, \n \t \r \\ \" \'
// are escapes and any other backslash is kept as written, so regex("\bok\b") works.
//
// Browser-safe with no imports: the dashboard loads this same file
// (/policy-lang.mjs) for highlighting, completion and instant error messages.

export const FUNCTIONS = {
  contains: { signature: 'contains("word or phrase", …)', doc: 'The text contains any of these whole words or phrases, in any case' },
  regex: { signature: 'regex("pattern")', doc: 'The text matches this regular expression, in any case' },
  chat: { signature: 'chat("Chat name", …)', doc: 'The message is in one of these chats' },
  mentions: { signature: 'mentions(me, Name, …)', doc: 'The message @mentions any of these people, however Teams shortens the name; mentions() is any mention. Quote a name with a comma or parentheses' },
};
export const NAMES = {
  is_dm: 'In a one-on-one chat',
  is_group: 'In a group chat',
  is_meeting: 'In a meeting chat',
  is_channel: 'In a team channel',
  true: 'Always true (so is any number but 0)',
  false: 'Always false (so is 0)',
};
const CONSTANTS = { true: true, false: false };
const CHAT_KINDS = { is_dm: 'dm', is_group: 'group', is_meeting: 'meeting', is_channel: 'channel' };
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

function readString(text, start) {
  const quote = text[start];
  let i = start + 1, value = '';
  while (i < text.length && text[i] !== quote && text[i] !== '\n') {
    if (text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      const next = text[i + 1];
      // Unlike JavaScript, an unknown escape keeps its backslash, so regex escapes like \b and \d work.
      value += { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[next] ?? '\\' + next;
      i += 2;
    } else value += text[i++];
  }
  const closed = text[i] === quote;
  return { type: 'string', start, end: closed ? i + 1 : i, value, closed, contentStart: start + 1 };
}

/** Every token, including whitespace and comments, so the dashboard can redraw the exact text. */
export function tokenize(text) {
  const tokens = [];
  // Which calls' parentheses we are in, and the last token that isn't whitespace or a comment.
  const calls = [];
  let i = 0, last = null;
  const push = token => {
    tokens.push(token);
    if (token.type === 'ws' || token.type === 'comment') return;
    if (token.type === 'op' && token.text === '(') calls.push(last?.type === 'name' ? last.text : null);
    if (token.type === 'op' && token.text === ')') calls.pop();
    last = token;
  };
  while (i < text.length) {
    const start = i, c = text[i];
    if (/\s/.test(c)) { while (i < text.length && /\s/.test(text[i])) i++; push({ type: 'ws', start, end: i }); continue; }
    if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; push({ type: 'comment', start, end: i }); continue; }
    // mentions(…) takes names without quotes: an argument runs to the next "," or ")".
    // A name containing one of those (or a quote at its start) needs quotes.
    if (calls.at(-1) === 'mentions' && last?.type === 'op' && (last.text === '(' || last.text === ',') && !'"\'),'.includes(c)) {
      while (i < text.length && !',()\n'.includes(text[i]) && !text.startsWith('//', i)) i++;
      while (i > start && /\s/.test(text[i - 1])) i--;
      const value = text.slice(start, i);
      push(value === 'me' ? { type: 'name', start, end: i, text: value } : { type: 'string', start, end: i, value, closed: true, bare: true, contentStart: start });
      continue;
    }
    if (c === '"' || c === "'") { const token = readString(text, start); push(token); i = token.end; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      while (i < text.length && /[0-9]/.test(text[i])) i++;
      if (text[i] === '.') { i++; while (i < text.length && /[0-9]/.test(text[i])) i++; }
      push({ type: 'number', start, end: i, text: text.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i++;
      push({ type: 'name', start, end: i, text: text.slice(start, i) });
      continue;
    }
    const two = text.slice(i, i + 2);
    const op = ['||', '&&', '==', '!='].includes(two) ? two : '!|&^(),'.includes(c) ? c : null;
    if (op) { i += op.length; push({ type: 'op', start, end: i, text: op }); continue; }
    i++;
    push({ type: 'error', start, end: i, text: c });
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
    if (token.type === 'op' && token.text === '(') stack.push(last?.type === 'name' ? last.text : null);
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
    return !!token && token.type === 'op' && values.includes(token.text);
  }
  nest(parse) {
    if (++this.depth > MAX_DEPTH) this.fail('the condition is nested too deeply');
    try { return parse(); } finally { this.depth--; }
  }
  chain(type, operator, next) {
    const args = [next()];
    while (this.is(operator)) { this.take(); args.push(next()); }
    return args.length > 1 ? { t: type, args } : args[0];
  }
  // Left to right: a != b != c is (a != b) != c, as in JavaScript.
  binary(operators, next) {
    let left = next();
    while (this.is(...operators)) left = { t: this.take().text === '==' ? 'eq' : 'xor', args: [left, next()] };
    return left;
  }
  // JavaScript's precedence, lowest first.
  expression() { return this.chain('or', '||', () => this.and()); }
  and() { return this.chain('and', '&&', () => this.bitOr()); }
  bitOr() { return this.chain('or', '|', () => this.bitXor()); }
  bitXor() { return this.binary(['^'], () => this.bitAnd()); }
  bitAnd() { return this.chain('and', '&', () => this.equality()); }
  equality() { return this.binary(['==', '!='], () => this.unary()); }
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
    if (token.type === 'number') { this.take(); return { t: 'const', value: Number(token.text) !== 0 }; }
    if (token.type === 'op') this.fail(`unexpected "${token.text}"`);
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
        if (arg.bare && this.tokens[this.i + 1]?.text === '(') this.fail('a name with parentheses or a comma needs quotes, e.g. "Snow, Sikitia R (DOR)"', arg);
      } else if (arg.type === 'name') args.push({ t: 'name', name: arg.text, start: arg.start, end: arg.end });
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
    parser.fail(token.type === 'op' && token.text === ')' ? 'this ")" has no matching "("'
      : `expected && or || before "${token.text ?? text.slice(token.start, token.end)}"`);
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
      case 'or': case 'and': case 'xor': case 'eq': node.args.forEach(check); return;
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
    case 'eq': return value(node.args[0]) === value(node.args[1]);
    case 'const': return node.value;
    case 'name': return node.name in CHAT_KINDS && facts.kind === CHAT_KINDS[node.name];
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

/** A name for mentions(…): bare when it reads back the same, quoted otherwise. */
export function mentionArg(name) {
  const value = String(name);
  const bare = value === value.trim() && value && value !== 'me' && !/[,()\n]|\/\/|^["']/.test(value);
  return bare ? value : quote(value);
}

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

/** Token classes for highlighting: fn, name, ref (a chat or person), str, op, comment, bad. */
export function classify(text) {
  return tokenize(text).map(token => {
    let cls = token.type;
    if (token.type === 'name') {
      const called = token.next?.type === 'op' && token.next.text === '(';
      cls = called ? (token.text in FUNCTIONS ? 'fn' : 'bad')
        : token.text in NAMES || token.text in CONSTANTS || (token.text === 'me' && token.call === 'mentions') ? 'name' : 'bad';
    } else if (token.type === 'string') cls = !token.closed ? 'bad' : token.call === 'chat' || token.call === 'mentions' ? 'ref' : 'str';
    else if (token.type === 'error') cls = 'bad';
    else if (token.type === 'number') cls = 'name'; // shown like true and false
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
    if (token.type === 'string' && caret >= token.contentStart && (caret < token.end || ((!token.closed || token.bare) && caret <= token.end)))
      return { kind: 'string', from: token.start, to: token.end, query: text.slice(token.contentStart, caret), call: token.call, ...(token.bare && { bare: true }) };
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
