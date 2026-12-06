import "./smoke-env.mjs";
import assert from "node:assert/strict";
import { runInNewContext } from 'node:vm';
import { readOpenChatFromDocument } from "../src/teams.mjs";

class FakeElement {
  constructor(tagName, attrs = {}, text = "", children = []) {
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.text = text;
    this.children = children;
    for (const child of children) child.parent = this;
  }

  get innerText() {
    return this.text + this.children.map((child) => child.innerText).join("");
  }

  set textContent(value) {
    this.text = value;
    this.children = [];
  }

  getAttribute(name) {
    return this.attrs.get(name) ?? null;
  }

  matches(selector) {
    return selector.split(",").some((part) => {
      if (part.trim() === 'time') return this.tagName === 'TIME';
      const match = part.trim().match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      return match && this.attrs.has(match[1]) && (match[2] === undefined || this.attrs.get(match[1]) === match[2]);
    });
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matches(selector) || (selector === "time" && child.tagName === "TIME")) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  cloneNode() {
    return new FakeElement(this.tagName, Object.fromEntries(this.attrs), this.text, this.children.map((child) => child.cloneNode(true)));
  }

  get previousSibling() {
    return this.parent ? this.parent.children[this.parent.children.indexOf(this) - 1] ?? null : null;
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
}

function message({ body = [], author = "Sender", time = "2026-09-24T12:00:00Z" } = {}) {
  return new FakeElement("div", { "data-tid": "chat-pane-message" }, "", [
    new FakeElement("span", { "data-tid": "message-author-name" }, author),
    new FakeElement("time", { datetime: time }),
    new FakeElement("div", { "data-message-content": "" }, "", body),
  ]);
}

const semanticMention = new FakeElement("span", { itemtype: "http://schema.skype.com/Mention" }, "Guy Michaely");
const doc = {
  querySelectorAll: (selector) => selector === '[data-tid="chat-pane-message"]' ? [
    message({ body: [new FakeElement("p", {}, "A plain @Guy and Guy text.")] }),
    message({ body: [new FakeElement("p", {}, "Hello "), semanticMention, new FakeElement("p", {}, "!")] }),
  ] : [],
};

const latest = readOpenChatFromDocument(doc, 1);
assert.equal(latest.length, 1);
assert.deepEqual(latest[0].mentions, [{ id: null, name: "Guy Michaely" }], "without Teams' message data, only the label");
assert.equal(latest[0].author, "Sender");
assert.equal(latest[0].time, "2026-09-24T12:00:00Z");
assert.equal(latest[0].text, "Hello @Guy Michaely!");
assert.equal(semanticMention.innerText, 'Guy Michaely', 'Live Teams DOM must remain unchanged');
assert.equal(readOpenChatFromDocument(doc, 2)[0].text, 'A plain @Guy and Guy text.');
assert.deepEqual(readOpenChatFromDocument(doc, 2)[0].mentions, []);
assert.deepEqual(readOpenChatFromDocument(doc, 0), []);

const mention = (text, children = []) => new FakeElement('span', { itemtype: 'http://schema.skype.com/Mention' }, text, children);
const group = message({ body: [
  new FakeElement('span', {}, 'Everyone: '), mention('Everyone'),
  new FakeElement('span', {}, ', '), mention('@Alex'),
  new FakeElement('span', {}, ' / '), mention('', [new FakeElement('b', {}, 'Sam')]),
  new FakeElement('span', {}, ' / '), mention(' @ Pat '), mention(''),
] });
const groupDoc = { querySelectorAll: () => [group] };
const groupResult = readOpenChatFromDocument(groupDoc)[0];
assert.equal(groupResult.text, 'Everyone: @Everyone, @Alex / @Sam / @Pat');
assert.deepEqual(groupResult.mentions.map(m => m.name), ['Everyone', 'Alex', 'Sam', 'Pat']);
assert.equal(readOpenChatFromDocument(groupDoc)[0].text, groupResult.text, 'Repeated extraction must not add extra prefixes');
assert.equal(runInNewContext(`(${readOpenChatFromDocument.toString()})(document)[0].text`, { document: groupDoc }), groupResult.text, 'Serialized CDP reader retains formatting');

// Teams' own message object (React props) gives each mention's user ID: a shortened
// label is still that person, and a full name split into one entry per word is one person.
const withData = message({ author: 'Dana Cohen', body: [new FakeElement('p', {}, 'Hi '), mention('Guy'), mention('Michaely'), new FakeElement('p', {}, ' and '), mention('Marguerite')] });
withData['__reactFiber$x1'] = { memoizedProps: {}, return: { memoizedProps: { message: { fromUserId: '8:orgid:dana', mentions: [
  { itemId: '2', userId: '8:orgid:marguerite', displayName: 'Marguerite', mentionType: 'person' },
  { itemId: '0', userId: '8:orgid:guy', displayName: 'Guy', mentionType: 'person' },
  { itemId: '1', userId: '8:orgid:guy', displayName: 'Michaely', mentionType: 'person' },
] } }, return: null } };
const dataResult = readOpenChatFromDocument({ querySelectorAll: () => [withData] })[0];
assert.equal(dataResult.authorId, '8:orgid:dana');
assert.deepEqual(dataResult.mentions, [{ id: '8:orgid:guy', name: 'Guy Michaely', type: 'person' }, { id: '8:orgid:marguerite', name: 'Marguerite', type: 'person' }]);
assert.equal(dataResult.text, 'Hi @Guy@Michaely and @Marguerite');
assert.equal(readOpenChatFromDocument(groupDoc)[0].authorId, null);
// With the item IDs Teams renders, adjacent words of one person read as one mention;
// the same person mentioned again later stays a second mention.
const itemMention = (text, itemid) => new FakeElement("span", { itemtype: "http://schema.skype.com/Mention", itemid }, text);
const split = message({ body: [new FakeElement("p", {}, "Hi "), itemMention("Snow,", "0"), itemMention("Bob", "1"), itemMention("(QA)", "2"),
  new FakeElement("p", {}, " and "), itemMention("Bob", "3")] });
split["__reactFiber$x1"] = { memoizedProps: { message: { fromUserId: "8:orgid:dana", mentions: [
  { itemId: "0", userId: "8:orgid:bob", displayName: "Snow,", mentionType: "person" },
  { itemId: "1", userId: "8:orgid:bob", displayName: "Bob", mentionType: "person" },
  { itemId: "2", userId: "8:orgid:bob", displayName: "(QA)", mentionType: "person" },
  { itemId: "3", userId: "8:orgid:bob", displayName: "Bob", mentionType: "person" },
] } }, return: null };
const splitResult = readOpenChatFromDocument({ querySelectorAll: () => [split] })[0];
assert.equal(splitResult.text, "Hi @Snow, Bob (QA) and @Bob");
assert.deepEqual(splitResult.mentions, [{ id: "8:orgid:bob", name: "Snow, Bob (QA)", type: "person" }]);

const reacted = message({ body: [new FakeElement('p', {}, 'Actual message')] });
reacted.attrs.set('data-mid', '123');
const reaction = new FakeElement('div', { 'data-tid': 'diverse-reaction-summary' }, '', [
  new FakeElement('button', { 'data-tid': 'diverse-reaction-pill-button', 'aria-pressed': 'true' }, '2 Like reactions.\n2', [
    new FakeElement('img', { itemtype: 'http://schema.skype.com/Emoji', itemid: 'like', alt: '👍' }),
  ]),
]);
reaction.parent = reacted;
reacted.children.push(reaction);
const parsed = readOpenChatFromDocument({ querySelectorAll: () => [reacted] })[0];
assert.equal(parsed.id, '123');
assert.equal(parsed.text, 'Actual message', 'reaction UI must not change message body or dedupe');
assert.deepEqual(parsed.reactions, [{ key: 'like', emoji: '👍', count: 2, self: true }]);

// A file card's name and preview text stay out of the body; the file is listed on its own line.
const withFile = message({ body: [new FakeElement('p', {}, 'See attached'), new FakeElement('div', { 'data-tid': 'file-attachment-grid' }, '', [
  new FakeElement('div', { role: 'group', 'aria-label': 'report.txt' }, 'report.txtpreview text'),
])] });
assert.equal(readOpenChatFromDocument({ querySelectorAll: () => [withFile] })[0].text, 'See attached\nAttachment: report.txt');

console.log("✔ message metadata smoke passed");
