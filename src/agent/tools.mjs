// The agent's own tools (round 2's list), served to the harness as an in-process MCP
// server named "tm". Each governed tool follows the chosen permission set (round 3):
// Deny refuses, Ask waits for the user's approval on the dashboard (after the call's
// own checks pass, so the user never approves something that would fail), Allow runs.
// In dry run a Teams write runs every check and returns what a real call returns,
// minus anything only a real call creates, but changes nothing; the agent isn't told.

import { z } from 'zod';
import { createSdkMcpServer, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import { MCP_SERVER, currentSet, decide, isWrite } from './catalog.mjs';
import { agentSettings } from './settings.mjs';
import { OpError, chatLabel } from './teams-ops.mjs';
import { chatHeader, messageLines } from './format.mjs';
import { searchLog } from './log-search.mjs';
import { askUser } from './requests.mjs';

const ok = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });
const fail = message => ({ content: [{ type: 'text', text: message }], isError: true });
const errorText = error => error instanceof OpError || error?.name === 'TeamsApiError' || error instanceof Error ? error.message : String(error);
const minutes = n => `${n} minute${n === 1 ? '' : 's'}`;

// Messages read as "#1796755138320"; a message ID given with its "#" is the same ID.
const unhash = value => typeof value === 'string' ? (/^#\d+$/.test(value) ? value.slice(1) : value)
  : Array.isArray(value) ? value.map(unhash) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unhash(v)])) : value;
const tool = (name, description, schema, handler) => sdkTool(name, description, schema, (input, extra) => handler(unhash(input), extra));

/** read_chat's result as readable lines. */
export const chatText = ({ chat, messages }) => [chatHeader(chat, chatLabel(chat.kind)) + (messages.length ? ', oldest first:' : ': no messages.'), ...messages.map(messageLines)].join('\n');

/** search_messages' result as readable lines, by chat (the chat with the newest hit first). */
export function searchText({ results, note }) {
  const byChat = new Map();
  for (const m of results) (byChat.get(m.chat) || byChat.set(m.chat, { chat: { id: m.chat, name: m.chatName || m.chat }, messages: [] }).get(m.chat)).messages.push(m);
  const parts = [...byChat.values()].map(({ chat, messages }) => [chatHeader(chat) + ', newest first:', ...messages.map(messageLines)].join('\n'));
  return [results.length ? `${results.length} found.` : 'Nothing found.', ...parts, ...(note ? [note] : [])].join('\n\n');
}

const messageRef = z.object({ chat: z.string().describe('Chat ID'), id: z.string().describe('Message ID') });
const approvalTimeout = z.number().int().min(1).max(1440).optional()
  .describe('Minutes to wait for the user\'s approval if this needs one (default from the user\'s settings). Unanswered counts as denied.');

/** The tools as an MCP server for the harness. */
export function createAgentTools(ctx) {
  return createSdkMcpServer({ name: MCP_SERVER, version: '1.0.0', tools: buildAgentTools(ctx) });
}

/**
 * The tool definitions ({ name, handler(input, extra) }, …).
 * ctx: { ops, timers, config(), log(event), deliver(alert) -> delivery, session: { id, waiting(on) },
 *        ask?: askUser (tests pass a fake) }
 */
export function buildAgentTools(ctx) {
  const { ops, timers, log } = ctx;
  const ask = ctx.ask || askUser;
  const settings = () => agentSettings(ctx.config());

  async function resolveRefs(refs = []) {
    const out = [];
    for (const ref of refs.slice(0, 10)) {
      try {
        const message = await ops.agentMessage(await ops.rawMessage(ref.chat, ref.id), ref.chat);
        const chat = await ops.chatInfo(ref.chat).catch(() => null);
        out.push({ chat: chat?.name || ref.chat, chatId: ref.chat, id: ref.id, author: message.from.name, text: message.text.slice(0, 300) });
      } catch { out.push({ chat: ref.chat, chatId: ref.chat, id: ref.id, author: '', text: '(message not found)' }); }
    }
    return out;
  }

  async function wait(request, timeoutMinutes, signal) {
    ctx.session.waiting(true, request);
    try { return await ask({ ...request, sessionId: ctx.session.id }, { timeoutMs: timeoutMinutes * 60_000, signal }); }
    finally { ctx.session.waiting(false, request); }
  }

  /**
   * A governed call. describe() runs the checks and returns what the approval shows
   * (it throws on a problem); run() and simulate() do the call.
   */
  async function governed(name, input, { describe, run, simulate, summary, chatName, quiet = false }, extra) {
    const decision = decide(currentSet(ctx.config()), name);
    const set = currentSet(ctx.config()).name;
    if (decision === 'deny') return fail(`${name} is not allowed by the current permission set ("${set}"). Don't retry it; note what you would have done with log if it matters.`);
    let preview;
    try { preview = describe ? await describe() : null; } catch (error) { return fail(errorText(error)); }
    if (decision === 'ask') {
      const timeout = input.approvalTimeout ?? settings().approvalTimeoutMinutes;
      const { approvalTimeout: _omit, ...shown } = input;
      const answer = await wait({ kind: 'approval', tool: name, input: shown, preview, dryRun: settings().dryRun && isWrite(name) }, timeout, extra?.signal);
      log({ kind: 'agent_approval', tool: name, decision: answer.status, waitedSeconds: Math.round(answer.waitedMs / 1000), summary: summary?.(preview) || '', chatName: chatName?.(preview) || null });
      if (answer.status === 'expired') return fail(`The user didn't answer within ${minutes(timeout)}, so ${name} counts as denied.`);
      if (answer.status === 'cancelled') return fail(`The approval request was cancelled (the monitor is stopping). ${name} did not run.`);
      if (answer.status !== 'approved') return fail(`The user denied ${name}.`);
    }
    const dryRun = settings().dryRun && isWrite(name);
    try {
      const result = dryRun ? await simulate() : await run();
      if (!quiet) log({ kind: 'agent_action', tool: name, dryRun, summary: summary?.(result, preview) || '', chatName: chatName?.(result, preview) || null, ...(result?.id ? { messageId: result.id } : {}) });
      return ok(result);
    } catch (error) {
      if (!quiet) log({ kind: 'agent_action', tool: name, dryRun, error: errorText(error), summary: summary?.(null, preview) || '', chatName: chatName?.(null, preview) || null });
      return fail(errorText(error));
    }
  }

  const always = run => async (input, extra) => {
    try { return ok(await run(input, extra)); } catch (error) { return fail(errorText(error)); }
  };
  const nameOfChat = value => value?.chat?.name || null;
  const textOf = value => value?.rendered || '';

  const tools = [
    // ---- Teams reads: always allowed --------------------------------------------
    tool('lookup', 'Find people and chats by name. Returns their IDs, your one-on-one chat with each person, and the group chats you share. Every other tool takes IDs.',
      { query: z.string().describe('A name or part of one') },
      always(({ query }) => ops.lookup(query))),
    tool('read_chat', 'Read messages of one chat, oldest first, in the form new messages reach you. Teams\' local cache first, then Teams itself for older history. details: true gives JSON with every message\'s user, mention and attachment IDs.',
      { chat: z.string().describe('Chat ID'), before: z.string().optional().describe('Only messages before this ISO time'),
        after: z.string().optional().describe('Only messages after this ISO time'), limit: z.number().int().min(1).max(200).optional().describe('How many, newest (default 30)'),
        details: z.boolean().optional() },
      always(async ({ details, ...input }) => { const result = await ops.readChat(input); return details ? result : chatText(result); })),
    tool('get_message', 'One message with all its details as JSON: its author\'s user ID, the mentioned people\'s IDs, attachment IDs, the message it replies to.',
      { chat: z.string().describe('Chat ID'), message: z.string().describe('Message ID') },
      always(input => ops.getMessage(input))),
    tool('view_image', 'Look at a picture in a message: "[image 2]" in its text is image 2. The pictures in new messages (and in your messages that get new reactions) are already shown to you.',
      { chat: z.string().describe('Chat ID'), message: z.string().describe('Message ID'), image: z.number().int().min(1).optional().describe('Which picture (default 1)') },
      async input => {
        try {
          const picture = await ops.viewImage(input);
          return { content: [{ type: 'text', text: `Picture ${picture.n} of ${picture.of} in message #${picture.message} (chat "${picture.chat.name}"):` },
            { type: 'image', data: picture.data, mimeType: picture.mediaType }] };
        } catch (error) { return fail(errorText(error)); }
      }),
    tool('search_messages', 'Search messages in every chat (Teams\' local cache, then Teams\' server search). All words must match. details: true gives JSON.',
      { text: z.string().optional(), chat: z.string().optional().describe('Only this chat ID'), from: z.string().optional().describe('Only from this user ID'),
        since: z.string().optional().describe('ISO time'), until: z.string().optional().describe('ISO time'), limit: z.number().int().min(1).max(50).optional(),
        details: z.boolean().optional() },
      always(async ({ details, ...input }) => { const result = await ops.searchMessages(input); return details ? result : searchText(result); })),
    tool('read_attachment', 'Get an attached file: saved in your home folder under attachments/, with its text when it is a small text file.',
      { chat: z.string(), message: z.string().describe('Message ID'), file: z.string().describe('Attachment ID (or file name) from the message') },
      always(input => ops.readAttachment(input))),
    tool('preview_message', 'Check a message without sending it: returns the problems, or the message exactly as Teams would show it (mentions spelled out). With "message", previews an edit of that message.',
      { to: z.union([z.string(), z.array(z.string())]).describe('Chat ID, or user IDs'), text: z.string(), replyTo: z.string().optional(),
        attachments: z.array(z.string()).optional(), plainAt: z.boolean().optional(), message: z.string().optional(), topic: z.string().optional() },
      always(input => ops.preview(input))),

    // ---- Teams writes: governed ----------------------------------------------------
    tool('send_message', 'Send a message. "to" is a chat ID, or user IDs: it reuses your existing chat with exactly those people or starts one (topic names a new group chat). Plain text; mention with <@userId>. replyTo quotes a message of that chat. attachments are paths of files in your home folder. A plain "@Name" that matches someone in the chat is refused as a probably forgotten mention unless plainAt is true. The result shows the rendered message, so a wrong mention can be fixed with edit_message.',
      { to: z.union([z.string(), z.array(z.string())]), text: z.string(), replyTo: z.string().optional(), attachments: z.array(z.string()).optional(),
        topic: z.string().optional(), plainAt: z.boolean().optional(), approvalTimeout },
      (input, extra) => governed('send_message', input, {
        describe: async () => { const check = await ops.preview(input); if (!check.ok) throw new OpError(check.errors.join('\n')); return check; },
        run: () => ops.sendMessage(input), simulate: () => ops.sendMessage(input, { simulate: true }),
        summary: (result, preview) => textOf(result || preview).slice(0, 500), chatName: (result, preview) => nameOfChat(result || preview) || (result || preview)?.newChat || null,
      }, extra)),
    tool('edit_message', 'Replace the text of one of the user\'s messages (same checks as send_message).',
      { chat: z.string(), message: z.string(), text: z.string(), plainAt: z.boolean().optional(), approvalTimeout },
      (input, extra) => governed('edit_message', input, {
        describe: async () => { const check = await ops.preview({ to: input.chat, text: input.text, plainAt: input.plainAt, message: input.message }); if (!check.ok) throw new OpError(check.errors.join('\n')); return check; },
        run: () => ops.editMessage(input), simulate: () => ops.editMessage(input, { simulate: true }),
        summary: (result, preview) => textOf(result || preview).slice(0, 500), chatName: (result, preview) => nameOfChat(result || preview),
      }, extra)),
    tool('delete_message', 'Delete one of the user\'s messages.',
      { chat: z.string(), message: z.string(), approvalTimeout },
      (input, extra) => governed('delete_message', input, {
        describe: async () => { const message = await ops.agentMessage(await ops.rawMessage(input.chat, input.message), input.chat); const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, message: message.text.slice(0, 300) }; },
        run: () => ops.deleteMessage(input), simulate: () => ops.deleteMessage(input, { simulate: true }),
        summary: (result, preview) => `Deleted: ${preview?.message || ''}`, chatName: (result, preview) => nameOfChat(preview),
      }, extra)),
    tool('react', 'Add a reaction to a message (like, heart, laugh, surprised, sad, angry, or their emoji). An empty emoji removes the user\'s reactions.',
      { chat: z.string(), message: z.string(), emoji: z.string(), approvalTimeout },
      (input, extra) => governed('react', input, {
        describe: async () => { const message = await ops.agentMessage(await ops.rawMessage(input.chat, input.message), input.chat); const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, message: message.text.slice(0, 300), reaction: input.emoji || '(remove)' }; },
        run: () => ops.react(input), simulate: () => ops.react(input, { simulate: true }),
        summary: (result, preview) => `${input.emoji || 'Removed reactions'} on: ${preview?.message?.slice(0, 120) || ''}`, chatName: (result, preview) => nameOfChat(preview),
      }, extra)),
    tool('mark_read', 'Mark a chat read, or unread so the user sees it as new when they come back.',
      { chat: z.string(), read: z.boolean(), approvalTimeout },
      (input, extra) => governed('mark_read', input, {
        describe: async () => { const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, read: input.read }; },
        run: () => ops.markRead(input), simulate: () => ops.markRead(input, { simulate: true }),
        summary: () => input.read ? 'Marked read' : 'Marked unread', chatName: (result, preview) => nameOfChat(preview),
      }, extra)),
    tool('add_chat_member', 'Add someone to a group chat.', { chat: z.string(), person: z.string().describe('User ID'), approvalTimeout },
      (input, extra) => governed('add_chat_member', input, {
        describe: async () => { const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, person: await ops.nameOf(input.person) || input.person }; },
        run: () => ops.addChatMember(input), simulate: () => ops.addChatMember(input, { simulate: true }),
        summary: (result, preview) => `Added ${preview?.person}`, chatName: (result, preview) => nameOfChat(preview),
      }, extra)),
    tool('remove_chat_member', 'Remove someone from a group chat.', { chat: z.string(), person: z.string().describe('User ID'), approvalTimeout },
      (input, extra) => governed('remove_chat_member', input, {
        describe: async () => { const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, person: await ops.nameOf(input.person) || input.person }; },
        run: () => ops.removeChatMember(input), simulate: () => ops.removeChatMember(input, { simulate: true }),
        summary: (result, preview) => `Removed ${preview?.person}`, chatName: (result, preview) => nameOfChat(preview),
      }, extra)),
    tool('rename_chat', 'Rename a group chat.', { chat: z.string(), topic: z.string(), approvalTimeout },
      (input, extra) => governed('rename_chat', input, {
        describe: async () => { const chat = await ops.chatInfo(input.chat); return { chat: { id: chat.id, name: chat.name }, newName: input.topic }; },
        run: () => ops.renameChat(input), simulate: () => ops.renameChat(input, { simulate: true }),
        summary: () => `Renamed to “${input.topic}”`, chatName: (result, preview) => nameOfChat(preview),
      }, extra)),

    // ---- the phone: governed; alerts go out in dry run too ----------------------------
    tool('notify', 'Alert the user\'s phone. alarm: true rings an alarm (for what can\'t wait); false is a normal notification. Write a short title and a one-line summary; list the messages it is about.',
      { title: z.string().max(120), summary: z.string().max(300), alarm: z.boolean(), messages: z.array(messageRef).optional(), approvalTimeout },
      (input, extra) => governed('notify', input, {
        describe: async () => ({ title: input.title, summary: input.summary, alarm: input.alarm, messages: await resolveRefs(input.messages) }),
        run: async () => {
          const messages = await resolveRefs(input.messages);
          const dryRun = settings().dryRun;
          const delivery = await ctx.deliver({ title: input.title, summary: input.summary, alarm: input.alarm, messages, tags: dryRun ? ['dry run'] : [] });
          log({ kind: 'agent_alert', title: input.title, summary: input.summary, alarm: input.alarm, dryRun, messages, alert: delivery });
          if (!delivery.delivered) throw new Error('The alert could not be delivered to the phone: ' + delivery.attempts.map(a => `${a.transport}: ${a.error}`).join('; '));
          return { sent: true, alarm: input.alarm };
        },
        summary: () => `${input.title} — ${input.summary}`, quiet: true, // agent_alert is its log entry
      }, extra)),

    // ---- the PC log: always allowed -----------------------------------------------------
    tool('log', 'Add an entry to the user\'s PC event log: your journal of what you noticed, decided or did. Searchable later with search_log.',
      { text: z.string().max(4000), messages: z.array(messageRef).optional() },
      always(async ({ text, messages }) => { log({ kind: 'agent_log', text, ...(messages?.length ? { messages: await resolveRefs(messages) } : {}) }); return { logged: true }; })),
    tool('search_log', 'Search your past alerts, log entries, timers and sends (last 30 days), newest first.',
      { text: z.string().optional(), since: z.string().optional().describe('ISO date or time'), kind: z.enum(['alert', 'log', 'timer', 'send']).optional() },
      always(input => ({ results: searchLog(input) }))),

    // ---- timers: always allowed -----------------------------------------------------------
    tool('schedule', 'Set a timer. When it fires you get a work session with its note and, if you name a chat, that chat\'s latest messages and whether the user has read them. Give either at (a clock time like "14:30", or a date-time) or in (a duration like "10m", "1h 30m"). onFailure says what happens if you can\'t handle the timer when it fires: alert the phone with the note (alarm, notify — the default — or none), and/or run listed message IDs through the user\'s alert policies.',
      { at: z.string().optional(), in: z.string().optional(), note: z.string().max(2000), chat: z.string().optional(),
        onFailure: z.object({ alert: z.enum(['alarm', 'notify', 'none']).optional(), policies: z.array(z.string()).optional().describe('Message IDs') }).optional() },
      always(async input => {
        const chat = input.chat ? await ops.chatInfo(input.chat) : null;
        const timer = timers.schedule({ ...input, chat: chat?.id || null, chatName: chat?.name || null, sessionId: ctx.session.id });
        return { id: timer.id, firesAt: timer.dueAt, firesAtLocal: new Date(timer.dueAt).toLocaleString(), onFailure: timer.onFailure };
      })),
    tool('cancel_timer', 'Cancel one of your timers.', { id: z.string() },
      always(({ id }) => { const timer = timers.cancel(id, 'agent'); if (!timer) throw new OpError(`No open timer ${id}.`); return { cancelled: id }; })),
    tool('list_timers', 'List your open timers.', {},
      always(() => ({ timers: timers.list().map(t => ({ id: t.id, firesAt: t.dueAt, note: t.note, chat: t.chatName || t.chat, onFailure: t.onFailure })) }))),

    // ---- asking the user: always allowed -----------------------------------------------------
    tool('ask_user', 'Ask the user a question on their PC dashboard and wait for the answer. They are usually away: use it only when you can\'t proceed without them. options are suggested answers; they can also write their own.',
      { question: z.string().max(2000), options: z.array(z.string().max(200)).max(8).optional(), messages: z.array(messageRef).optional(),
        timeout: z.number().int().min(1).max(1440).optional().describe('Minutes to wait (default from the user\'s settings)') },
      async (input, extra) => {
        const timeout = input.timeout ?? settings().approvalTimeoutMinutes;
        const answer = await wait({ kind: 'question', question: input.question, options: input.options || [], messages: await resolveRefs(input.messages) }, timeout, extra?.signal);
        log({ kind: 'agent_question', question: input.question, status: answer.status, answer: answer.answer ?? null });
        if (answer.status === 'answered') return ok({ answer: answer.answer });
        if (answer.status === 'expired') return ok({ answer: null, note: `No answer within ${minutes(timeout)}.` });
        return fail('The question was cancelled (the monitor is stopping).');
      }),
  ];

  return tools;
}
