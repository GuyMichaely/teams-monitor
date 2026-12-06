// The agent's tools, as the permission sets and the dashboard see them (design:
// docs/agent-design.md, rounds 2 and 3).
//
// Governed tools take Allow, Ask or Deny from the chosen permission set; a tool a
// set doesn't list is denied. Always-allowed tools have no effect outside the
// system (memory, timers, the PC log, reading Teams) and never ask.

export const VALUES = ['allow', 'ask', 'deny'];

// Our own tools reach the harness as mcp__tm__<name>.
export const MCP_SERVER = 'tm';
export const mcpName = name => `mcp__${MCP_SERVER}__${name}`;
export const shortName = name => String(name).replace(/^mcp__tm__/, '');

export const TOOLS = [
  // Teams writes: governed, and simulated in dry run.
  { name: 'send_message', group: 'Teams writes', write: true, doc: 'Send a message to a chat or to people (reusing or starting a chat).' },
  { name: 'edit_message', group: 'Teams writes', write: true, doc: 'Edit one of the user\'s messages.' },
  { name: 'delete_message', group: 'Teams writes', write: true, doc: 'Delete one of the user\'s messages.' },
  { name: 'react', group: 'Teams writes', write: true, doc: 'Add or remove a reaction.' },
  { name: 'mark_read', group: 'Teams writes', write: true, doc: 'Mark a chat read or unread.' },
  { name: 'add_chat_member', group: 'Teams writes', write: true, doc: 'Add someone to a group chat.' },
  { name: 'remove_chat_member', group: 'Teams writes', write: true, doc: 'Remove someone from a group chat.' },
  { name: 'rename_chat', group: 'Teams writes', write: true, doc: 'Rename a group chat.' },
  // The phone: governed, but alerts still go out in dry run (round 3).
  { name: 'notify', group: 'Phone', doc: 'Alert the phone: an alarm or a notification.' },
  // Claude's tools with effects outside the system: governed, Deny in every starter set.
  { name: 'Bash', group: 'Extra tools', extra: true, doc: 'Run shell commands on the PC.' },
  { name: 'PowerShell', group: 'Extra tools', extra: true, doc: 'Run PowerShell commands on the PC.' },
  { name: 'WebSearch', group: 'Extra tools', extra: true, doc: 'Search the web (it can carry data out).' },
];

export const ALWAYS_ALLOWED = [
  { name: 'lookup', group: 'Teams reads', doc: 'Find people and chats by name.' },
  { name: 'read_chat', group: 'Teams reads', doc: 'Read a chat\'s messages.' },
  { name: 'search_messages', group: 'Teams reads', doc: 'Search messages in every chat.' },
  { name: 'read_attachment', group: 'Teams reads', doc: 'Read an attached file.' },
  { name: 'preview_message', group: 'Teams reads', doc: 'Check a message and show how Teams would render it, without sending.' },
  { name: 'log', group: 'PC log and timers', doc: 'Add an entry to the PC event log.' },
  { name: 'search_log', group: 'PC log and timers', doc: 'Search the agent\'s past alerts, notes, timers and sends.' },
  { name: 'schedule', group: 'PC log and timers', doc: 'Set a timer.' },
  { name: 'cancel_timer', group: 'PC log and timers', doc: 'Cancel a timer.' },
  { name: 'list_timers', group: 'PC log and timers', doc: 'List open timers.' },
  { name: 'ask_user', group: 'PC log and timers', doc: 'Ask the user a question on the dashboard and wait for the answer.' },
  { name: 'Read', group: 'Memory and files', doc: 'Read files in the agent\'s home folder.' },
  { name: 'Write', group: 'Memory and files', doc: 'Write files in the home folder (not INSTRUCTIONS.md).' },
  { name: 'Edit', group: 'Memory and files', doc: 'Edit files in the home folder (not INSTRUCTIONS.md).' },
  { name: 'Glob', group: 'Memory and files', doc: 'Find files in the home folder.' },
  { name: 'Grep', group: 'Memory and files', doc: 'Search files in the home folder.' },
  { name: 'Task', group: 'Memory and files', doc: 'Subagents; their own tool calls follow the same rules.' },
];

// Claude's built-in tools the harness exposes (round 3: restricted first version).
export const BUILTIN_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'Bash', 'PowerShell', 'WebSearch'];
export const OUR_TOOLS = [...TOOLS, ...ALWAYS_ALLOWED].map(tool => tool.name).filter(name => !BUILTIN_TOOLS.includes(name));

const governed = new Map(TOOLS.map(tool => [tool.name, tool]));
const always = new Set(ALWAYS_ALLOWED.map(tool => tool.name));
export const isGoverned = name => governed.has(shortName(name));
export const isAlwaysAllowed = name => always.has(shortName(name));
export const isWrite = name => !!governed.get(shortName(name))?.write;
export const isExtra = name => !!governed.get(shortName(name))?.extra;

// Starter sets (user, round 3): each contains the one before it. notify is allowed
// and the extra tools are denied in all three.
function starter(id, name, writes) {
  const tools = {};
  for (const tool of TOOLS) tools[tool.name] = tool.write ? writes : tool.extra ? 'deny' : 'allow';
  return { id, name, tools };
}
export const STARTER_SETS = [
  starter('read-only', 'Read only', 'deny'),
  starter('confirm', 'Confirm with user', 'ask'),
  starter('allow-all', 'Allow all', 'allow'),
];

export const setsOf = config => config?.agent?.permissionSets ?? STARTER_SETS;
export const DEFAULT_SET = 'confirm';

/** The chosen set (Confirm with user until one is chosen), or the first one if the choice no longer exists. */
export function currentSet(config) {
  const sets = setsOf(config);
  const id = config?.agent?.permissionSet ?? DEFAULT_SET;
  return sets.find(set => set.id === id) || sets[0] || { id: 'none', name: 'No set', tools: {} };
}

/** allow | ask | deny for a tool under a set. Always-allowed tools are allowed; unknown tools are denied. */
export function decide(set, name) {
  const tool = shortName(name);
  if (always.has(tool)) return 'allow';
  if (!governed.has(tool)) return 'deny';
  const value = set?.tools?.[tool];
  return VALUES.includes(value) ? value : 'deny';
}

export function validateSets(sets) {
  if (!Array.isArray(sets) || !sets.length) throw new Error('permission sets must be a non-empty list');
  if (sets.length > 50) throw new Error('too many permission sets');
  const ids = new Set();
  sets.forEach((set, index) => {
    const label = `Permission set ${index + 1}`;
    if (!set || typeof set !== 'object' || Array.isArray(set)) throw new Error(`${label} must be a mapping`);
    if (typeof set.id !== 'string' || !/^[\w-]{1,64}$/.test(set.id) || ids.has(set.id)) throw new Error(`${label} needs a unique id`);
    ids.add(set.id);
    if (typeof set.name !== 'string' || !set.name.trim() || set.name.length > 80) throw new Error(`${label} needs a name`);
    if (!set.tools || typeof set.tools !== 'object' || Array.isArray(set.tools)) throw new Error(`${label}: tools must map tool names to allow, ask or deny`);
    for (const [tool, value] of Object.entries(set.tools)) {
      if (!governed.has(tool)) throw new Error(`${label}: unknown tool ${tool}`);
      if (!VALUES.includes(value)) throw new Error(`${label}: ${tool} must be allow, ask or deny`);
    }
  });
  return sets;
}
