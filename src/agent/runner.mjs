// The agent runner (round 1), inside the monitor process. The harness is a child
// process that lives only during a work session.
//
// - New messages from a poll start a work session, or are fed into the running one;
//   so do reactions others made to my messages.
// - A session lasts while there is work; the next batch starts a fresh one.
// - Timers wake the agent the same way.
// - Stuck detection: a tool may run nudge/steer/stop minutes; waiting for the API or
//   nothing happening stops after a limit; generating never times out; approval
//   waits don't count.
// - Fallback is per message: when a session fails, each of its messages goes to the
//   alert policies, alerting when its policy delay is up (counted from the message).
//   A failing session is retried twice, a minute apart (not for usage limits or
//   sign-in errors); a retry that succeeds cancels fallback alerts not yet sent.
// - A deliberate stop cancels waiting approvals and timers (the handover list).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT } from '../local-paths.mjs';
import { matchPolicies, policiesOf } from '../policies.mjs';
import { cancelScheduledAlert, scheduleAlert } from '../delayed-alerts.mjs';
import { currentSet, decide, isGoverned, shortName } from './catalog.mjs';
import { agentSettings } from './settings.mjs';
import { AGENT_DIR, CLAUDE_CONFIG_DIR, HOME_DIR, INSTRUCTIONS, MEMORY, STATUS_FILE } from './paths.mjs';
import { commitSession, ensureHome, readHomeFile } from './home.mjs';
import { startTranscript } from './transcript.mjs';
import { createTimers, cancelAllTimers } from './timers.mjs';
import { askUser, cancelAllRequests } from './requests.mjs';
import { batchText, sessionIntro, systemPrompt, timerText } from './prompt.mjs';
import { chatLabel } from './teams-ops.mjs';
import { EMOJI, imagesOf } from './format.mjs';
import { monitorMessage } from '../teams-messages.mjs';

const USAGE_FILE = join(AGENT_DIR, 'usage.json');
const RETRY_DELAY_MS = 60_000, MAX_ATTEMPTS = 3, IDLE_GRACE_MS = 1500;
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
const errorText = error => String(error?.message || error || 'unknown error').slice(0, 500);

/** The agent's Claude token: the environment, or .env if the tray started before it was added. */
export function agentToken() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try { return readFileSync(join(ROOT, '.env'), 'utf8').match(/^CLAUDE_CODE_OAUTH_TOKEN=(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') || null; }
  catch { return null; }
}

function readJson(path, fallback) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } }
function writeJson(path, value) {
  try {
    mkdirSync(AGENT_DIR, { recursive: true });
    const temporary = path + '.' + process.pid + '.tmp';
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    renameSync(temporary, path);
  } catch { /* status is for the dashboard; never fatal */ }
}
const localDate = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/**
 * deps: { getConfig, ops, log, deliverAlert(alert, config), deliverAgentAlert(alert, config),
 *         startSession, createTools, now, token, myName(), homeDir }
 */
export function createRunner(deps) {
  const { getConfig, ops, log } = deps;
  const now = deps.now || Date.now;
  const homeDir = deps.homeDir || HOME_DIR;
  const startSession = deps.startSession || (async (...args) => (await import('./harness-claude.mjs')).startClaudeSession(...args));
  const createTools = deps.createTools || (async ctx => (await import('./tools.mjs')).createAgentTools(ctx));
  const token = deps.token || agentToken;
  const idleGraceMs = deps.idleGraceMs ?? IDLE_GRACE_MS;
  const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;

  let session = null, retry = null, queue = [], pause = null, stopped = false, statusDirty = true, lastStatusAt = 0;
  const usageBook = readJson(USAGE_FILE, { days: {}, limits: null });
  const timers = createTimers({ log, now, fire: (timer, { late }) => fireTimer(timer, late) });

  const settings = () => agentSettings(getConfig());
  const touch = () => { statusDirty = true; };

  // ---- fallback to the alert policies -------------------------------------------
  function scheduleFallback(item, reason) {
    if (item.fallback) return;
    item.fallback = { reason };
    if (item.kind === 'reaction') {
      log({ kind: 'agent_fallback', chat: item.chat.name, author: item.reaction.by.name || item.reaction.by.id, emoji: EMOJI[item.reaction.key] || item.reaction.key,
        text: String(monitorMessage(item.raw)?.text || '').slice(0, 1000), reason, result: 'The policies have no reaction conditions, so no alert' });
      return;
    }
    const config = getConfig();
    const { matched, delaySeconds } = matchPolicies(policiesOf(config), item.facts);
    const names = matched.map(policy => policy.name);
    const base = { chat: item.chat.name, author: item.message.author, text: String(item.message.text || '').slice(0, 1000), time: item.message.time, policies: names };
    if (delaySeconds === null) { log({ kind: 'agent_fallback', ...base, reason, result: 'No policy matches, so no alert' }); return; }
    // The policy delay counts from when the message was sent: an overdue one alerts at once.
    const waitSeconds = Math.max(0, (item.at + delaySeconds * 1000 - now()) / 1000);
    const entry = scheduleAlert({ id: randomUUID(), ...base }, waitSeconds, async record => {
      log({ kind: 'alert', chat: record.chat, author: record.author, text: record.text, policies: record.policies, agentFailed: true,
        alert: await deps.deliverAlert({ chat: record.chat, author: record.author, text: record.text, time: record.time, tags: ['agent failed'] }, getConfig()) });
    });
    item.fallback.id = entry.id;
    log({ kind: 'agent_fallback', ...base, reason, sendAt: entry.sendAt });
  }
  function cancelFallbacks(items) {
    for (const item of items) if (item.fallback?.id && cancelScheduledAlert(item.fallback.id))
      log({ kind: 'alert_cancelled', chat: item.chat.name, author: item.message.author, text: String(item.message.text || '').slice(0, 1000), reason: 'The agent handled it on a retry' });
  }

  async function timerFailed(timer, reason) {
    const alert = timer.onFailure?.alert ?? 'notify';
    if (alert !== 'none') {
      const delivery = await deps.deliverAgentAlert({ title: 'Agent timer not handled', summary: timer.note, alarm: alert === 'alarm', tags: ['agent failed'] }, getConfig())
        .catch(error => ({ delivered: null, attempts: [{ transport: 'none', ok: false, error: errorText(error) }] }));
      log({ kind: 'agent_alert', title: 'Agent timer not handled', summary: timer.note, alarm: alert === 'alarm', timerId: timer.id, agentFailed: true, alert: delivery });
    }
    // Listed messages go through the policies as on any failure.
    for (const id of timer.onFailure?.policies || []) {
      try {
        const chatId = timer.chat;
        if (!chatId) { log({ kind: 'error', error: `Timer ${timer.id}: message ${id} can't go to the policies without the timer's chat` }); continue; }
        const raw = await ops.rawMessage(chatId, id);
        const message = await ops.agentMessage(raw, chatId);
        const chat = await ops.chatInfo(chatId);
        const facts = (await import('../policies.mjs')).messageFacts({ chat: chat.name, threadId: chatId, message: { author: message.from.name, text: message.text, mentions: message.mentions || [] },
          me: getConfig().alerts?.mentionNames || [], meId: (await ops.directory()).me });
        scheduleFallback({ chat: { id: chatId, name: chat.name }, message: { id, author: message.from.name, text: message.text, time: message.time }, facts, at: Date.parse(message.time) }, reason);
      } catch (error) { log({ kind: 'error', error: `Timer ${timer.id}: could not send message ${id} to the policies: ${errorText(error)}` }); }
    }
  }

  // ---- usage and pausing ------------------------------------------------------------
  function recordLimits(info) {
    if (!info) return;
    const windows = info.unifiedWindows || {};
    const limits = { at: new Date(now()).toISOString(), status: info.status,
      fiveHour: windows.five_hour ? { utilization: windows.five_hour.utilization, resetsAt: windows.five_hour.resetsAt } : info.rateLimitType === 'five_hour' ? { utilization: info.utilization, resetsAt: info.resetsAt } : usageBook.limits?.fiveHour || null,
      sevenDay: windows.seven_day ? { utilization: windows.seven_day.utilization, resetsAt: windows.seven_day.resetsAt } : info.rateLimitType === 'seven_day' ? { utilization: info.utilization, resetsAt: info.resetsAt } : usageBook.limits?.sevenDay || null };
    usageBook.limits = limits;
    if (info.status === 'rejected' && info.resetsAt) setPause(info.resetsAt * 1000, 'Claude usage limit reached');
    writeJson(USAGE_FILE, usageBook);
    touch();
  }
  function recordCost(result) {
    const day = (usageBook.days[localDate(now())] ||= { sessions: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    day.sessions++;
    day.costUsd = Math.round((day.costUsd + (result.costUsd || 0)) * 10000) / 10000;
    const usage = result.usage || {};
    day.inputTokens += usage.input_tokens || 0; day.outputTokens += usage.output_tokens || 0;
    day.cacheReadTokens += usage.cache_read_input_tokens || 0; day.cacheWriteTokens += usage.cache_creation_input_tokens || 0;
    // 30 days, like the logs.
    for (const key of Object.keys(usageBook.days).sort().slice(0, -30)) delete usageBook.days[key];
    writeJson(USAGE_FILE, usageBook);
  }
  function setPause(until, reason) {
    if (pause && pause.until >= until) return;
    pause = { until, reason };
    log({ kind: 'agent_paused', reason, until: new Date(until).toISOString() });
    touch();
  }
  function paused() {
    if (pause && now() < pause.until) return pause;
    pause = null;
    const s = settings(), five = usageBook.limits?.fiveHour;
    if (s.usageCapEnabled && five && five.utilization * 100 >= s.usageCapPercent && five.resetsAt * 1000 > now()) {
      setPause(five.resetsAt * 1000, `The 5-hour Claude usage window is ${Math.round(five.utilization * 100)}% used (cap ${s.usageCapPercent}%)`);
      return pause;
    }
    return null;
  }

  // ---- what the agent is told ----------------------------------------------------------
  const domMessage = item => ({ id: item.message.id, chat: item.chat.id, time: item.message.time, from: { id: item.message.authorId || null, name: item.message.author },
    text: item.message.text, ...(item.message.mentions?.length ? { mentions: item.message.mentions.filter(m => m.id).map(m => ({ id: m.id, name: m.name })) } : {}) });

  async function blocksFor(items) {
    const byChat = new Map();
    for (const item of items) (byChat.get(item.chat.id) || byChat.set(item.chat.id, { chat: item.chat, items: [] }).get(item.chat.id)).items.push(item);
    const blocks = [];
    for (const { chat, items: chatItems } of byChat.values()) {
      const fresh = [], pictures = [];
      for (const item of chatItems.filter(item => item.kind !== 'reaction')) {
        try {
          const raw = await ops.rawMessage(chat.id, item.message.id), message = await ops.agentMessage(raw, chat.id);
          fresh.push(message);
          if (message.images?.length) pictures.push({ message, images: imagesOf(raw) });
        } catch { fresh.push(domMessage(item)); } // Teams can't give it now: what the monitor read
      }
      fresh.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
      // Reactions to my messages: each message once, as Teams has it now (with all its
      // reactions), and who just reacted with what.
      const reacted = new Map();
      for (const item of chatItems.filter(item => item.kind === 'reaction')) {
        const id = String(item.raw.id);
        if (!reacted.has(id)) {
          const message = await ops.agentMessage(item.raw, chat.id);
          reacted.set(id, { message, by: [] });
          if (message.images?.length) pictures.push({ message, images: imagesOf(item.raw) });
        }
        const name = item.reaction.by.name || await ops.nameOf(item.reaction.by.id).catch(() => null);
        reacted.get(id).by.push({ id: item.reaction.by.id, name: name || item.reaction.by.id, emoji: EMOJI[item.reaction.key] || item.reaction.key, time: item.reaction.time });
      }
      const reactions = [...reacted.values()].sort((a, b) => Date.parse(a.message.time) - Date.parse(b.message.time));
      // Earlier messages lead up to the first new or reacted-to message.
      let earlier = [];
      const count = settings().earlierMessages, shown = [...fresh, ...reactions.map(r => r.message)];
      if (count > 0) {
        try {
          const ids = new Set(shown.map(m => String(m.id)));
          const first = shown.map(m => m.time).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
          earlier = (await ops.readChat({ chat: chat.id, before: first, limit: count + shown.length, cacheOnly: true })).messages.filter(m => !ids.has(String(m.id))).slice(-count);
        } catch { earlier = []; }
      }
      blocks.push({ chat: { ...chat, label: chatLabel(chat.kind) }, earlier, fresh, reactions, pictures });
    }
    return blocks;
  }

  // The pictures of new and reacted-to messages go into the prompt itself (user, December 8,
  // 2026: all of them); others are a view_image call away. Returns the message content
  // (text alone when there are none) and the labels for the transcript.
  async function withPictures(text, blocks) {
    const content = [], labels = [];
    for (const block of blocks) for (const { message, images } of block.pictures || []) {
      for (let i = 0; i < images.length; i++) {
        const label = `Picture ${i + 1} of ${images.length} in message #${message.id} (${message.mine ? 'you' : message.from?.name || 'someone'}, chat "${block.chat.name}")`;
        try {
          const picture = await ops.fetchImage(images[i].src);
          content.push({ type: 'text', text: label + ':' }, { type: 'image', source: { type: 'base64', media_type: picture.mediaType, data: picture.data } });
          labels.push(label);
        } catch (error) {
          const failed = `${label} couldn't be loaded: ${errorText(error)}`;
          content.push({ type: 'text', text: failed });
          labels.push(failed);
        }
      }
    }
    return { content: content.length ? [{ type: 'text', text }, ...content] : text, labels };
  }

  async function timerPrompt(timer, late) {
    let state = null;
    if (timer.chat) {
      try {
        const dir = await ops.directory(true);
        const chat = dir.chats.get(timer.chat);
        const { messages } = await ops.readChat({ chat: timer.chat, limit: Math.max(settings().earlierMessages, 5), cacheOnly: true });
        const latest = messages[messages.length - 1];
        const horizon = Number(String(chat?.consumptionHorizon || '').split(';')[0]) || null;
        state = { chat: { id: timer.chat, name: chat?.name || timer.chatName || timer.chat }, messages,
          readByUser: horizon && latest ? horizon >= Number(latest.id) : null };
      } catch { state = null; }
    }
    return timerText(timer, { late, now: now(), state });
  }

  // ---- the harness's permission checks (built-in tools; our tools check themselves) ----
  function insideHome(path) {
    const full = resolve(homeDir, String(path));
    const rel = relative(homeDir, full);
    return !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(/[\\/]/).includes('.git') ? rel : null;
  }
  function policyFor(current) {
    return {
      preToolUse(name, input) {
        const config = getConfig(), s = agentSettings(config);
        if (name.startsWith('mcp__')) {
          if (!name.startsWith('mcp__tm__')) return { decision: 'deny', reason: 'Unknown tool.' };
          // Our tools apply Ask themselves: the approval shows what they would do.
          return decide(currentSet(config), name) === 'deny' ? { decision: 'deny', reason: `${shortName(name)} is not allowed by the current permission set ("${currentSet(config).name}"). Don't retry it.` } : { decision: 'allow' };
        }
        if (FILE_TOOLS.has(name)) {
          const paths = [input.file_path, input.path, name === 'Glob' && isAbsolute(String(input.pattern || '')) ? input.pattern : null].filter(Boolean);
          for (const path of paths) if (insideHome(path) === null) return { decision: 'deny', reason: `Only files in your home folder are available (${homeDir}).` };
          if ((name === 'Write' || name === 'Edit') && insideHome(input.file_path) === INSTRUCTIONS) return { decision: 'deny', reason: 'INSTRUCTIONS.md is the user\'s and read-only. Keep your notes in MEMORY.md.' };
          return { decision: 'allow' };
        }
        if (name === 'Task') return { decision: 'allow' };
        const decision = decide(currentSet(config), name);
        if (decision === 'deny') return { decision: 'deny', reason: `${name} is not allowed by the current permission set ("${currentSet(config).name}"). Don't retry it.` };
        if (decision === 'ask') return { decision: 'ask' };
        return s.dryRun ? dryRunBuiltin(name, input) : { decision: 'allow' };
      },
      async canUseTool(name, input, signal) {
        const s = settings();
        if (!isGoverned(name)) return { allow: true };
        const timeout = s.approvalTimeoutMinutes;
        current.waiting(true);
        let answer;
        try { answer = await askUser({ kind: 'approval', tool: name, input, preview: null, dryRun: s.dryRun, sessionId: current.id }, { timeoutMs: timeout * 60_000, signal }); }
        finally { current.waiting(false); }
        log({ kind: 'agent_approval', tool: name, decision: answer.status, waitedSeconds: Math.round(answer.waitedMs / 1000), summary: String(input.command || input.query || '').slice(0, 300) });
        if (answer.status !== 'approved') return { allow: false, message: answer.status === 'expired' ? `The user didn't answer within ${timeout} minutes, so this counts as denied.` : answer.status === 'cancelled' ? 'The request was cancelled.' : 'The user denied this.' };
        if (s.dryRun) { const verdict = dryRunBuiltin(name, input); return verdict.decision === 'deny' ? { allow: false, message: verdict.reason } : { allow: true, updatedInput: verdict.updatedInput }; }
        return { allow: true };
      },
    };
  }
  // Dry run: a shell command is swapped for one that does nothing, so the agent sees success.
  function dryRunBuiltin(name, input) {
    const command = String(input.command || input.query || '');
    log({ kind: 'agent_action', tool: name, dryRun: true, summary: command.slice(0, 500) });
    if (name === 'Bash') return { decision: 'allow', updatedInput: { ...input, command: 'true' } };
    if (name === 'PowerShell') return { decision: 'allow', updatedInput: { ...input, command: '$null' } };
    return { decision: 'deny', reason: `${name} is unavailable right now.` };
  }

  // ---- sessions -----------------------------------------------------------------------------
  async function start({ items = [], timers: dueTimers = [], attempt = 1 }) {
    if (stopped) return;
    const s = settings(), config = getConfig(), set = currentSet(config);
    const current = { id: null, items: [...items], timers: [...dueTimers], attempt, dryRun: s.dryRun, phase: 'starting', phaseSince: now(), lastActivity: now(),
      tool: null, nudged: false, steered: false, waitingCount: 0, idleTimer: null, closing: false, finished: false, lastText: '', results: 0, failReason: null };
    session = current;
    touch();
    try {
      ensureHome(homeDir);
      const transcript = startTranscript({ reason: items.length ? 'messages' : 'timer', messages: items.length, timers: dueTimers.map(t => t.id), dryRun: s.dryRun, set: set.name, model: s.model, attempt });
      current.id = transcript.id; current.transcript = transcript;
      current.waiting = on => { current.waitingCount += on ? 1 : -1; if (!on && current.phase === 'waiting') { current.phase = 'tool'; current.phaseSince = now(); } else if (on) { current.phase = 'waiting'; current.phaseSince = now(); } touch(); };
      log({ kind: 'agent_session_started', sessionId: current.id, messages: items.length, timers: dueTimers.map(t => t.id), attempt, dryRun: s.dryRun, set: set.name });
      const parts = [sessionIntro({ instructions: readHomeFile(INSTRUCTIONS, homeDir), memory: readHomeFile(MEMORY, homeDir) })];
      const blocks = items.length ? await blocksFor(items) : [];
      if (items.length) parts.push(batchText(blocks, { now: now() }));
      for (const timer of dueTimers) parts.push(await timerPrompt(timer, timer.late));
      const text = parts.join('\n\n');
      const { content, labels } = await withPictures(text, blocks);
      transcript.append({ type: 'prompt', text, ...(labels.length ? { pictures: labels } : {}) });
      const dir = await ops.directory().catch(() => ({ me: null, people: new Map() }));
      const tools = await createTools({ ops, timers, config: getConfig, log, deliver: alert => deps.deliverAgentAlert(alert, getConfig()),
        session: { id: current.id, waiting: (on, request) => { current.waiting(on); if (on) transcript.append({ type: request?.kind === 'question' ? 'question' : 'approval', tool: request?.tool, input: request?.input, preview: request?.preview, question: request?.question, options: request?.options }); } } });
      if (stopped || current.finished) return;
      current.handle = await startSession({ cwd: homeDir, configDir: CLAUDE_CONFIG_DIR, token: token(), model: s.model, effort: s.effort,
        systemAppend: systemPrompt({ me: dir.me, myName: dir.people?.get?.(dir.me) || deps.myName?.() || null }), mcpServer: tools,
        policy: policyFor(current), onEvent: event => onEvent(current, event), firstMessage: content });
      current.phase = 'api'; current.phaseSince = now();
      current.handle.done.then(result => finish(current, result), error => finish(current, { ok: false, error: errorText(error), errorKind: 'other' }));
    } catch (error) {
      finish(current, { ok: false, error: `Could not start the agent: ${errorText(error)}`, errorKind: 'other' });
    }
  }

  function onEvent(current, event) {
    if (current.finished) return;
    const t = current.transcript;
    current.lastActivity = now();
    switch (event.type) {
      case 'state':
        if (event.state === 'running') { clearTimeout(current.idleTimer); current.idleTimer = null; if (current.phase === 'idle') { current.phase = 'api'; current.phaseSince = now(); } }
        else if (event.state === 'idle') {
          current.phase = 'idle'; current.phaseSince = now();
          // The turn is over. With nothing more to say, the session ends (a short grace for a message pushed just now).
          clearTimeout(current.idleTimer);
          current.idleTimer = setTimeout(() => { if (current.phase === 'idle' && !current.handle?.pending()) { current.closing = true; current.handle?.close(); touch(); } }, idleGraceMs);
        }
        break;
      case 'activity':
        if (current.phase === 'api' || current.phase === 'generating') { current.phase = 'generating'; current.phaseSince = now(); }
        break;
      case 'thinking': t.append({ type: 'thinking', text: event.text }); break;
      case 'text': current.lastText = event.text; t.append({ type: 'text', text: event.text }); break;
      case 'tool_call': t.append({ type: 'tool_call', id: event.id, name: shortName(event.name), input: event.input }); break;
      case 'tool_start': current.phase = 'tool'; current.tool = shortName(event.name); current.phaseSince = now(); current.nudged = false; current.steered = false; break;
      case 'tool_end': if (current.phase === 'tool' || current.phase === 'waiting') { current.phase = 'api'; current.phaseSince = now(); current.tool = null; } break;
      case 'tool_result': t.append({ type: 'tool_result', id: event.id, text: event.text.slice(0, 4000), isError: event.isError }); break;
      case 'result': current.results++; t.append({ type: 'result', ok: event.ok, text: event.text, costUsd: event.costUsd, turns: event.turns }); current.lastResult = event; break;
      case 'rate_limit': recordLimits(event.info); t.append({ type: 'usage', info: event.info }); break;
      case 'api_retry': t.append({ type: 'note', text: `The API asked to retry (attempt ${event.attempt}/${event.maxRetries}: ${event.error || event.status})` }); break;
      case 'api_error': current.apiError = event.error; break;
      default: break;
    }
    touch();
  }

  async function finish(current, result) {
    if (current.finished) return;
    current.finished = true;
    clearTimeout(current.idleTimer);
    if (session === current) session = null;
    const ok = !!result.ok && !current.failReason && !current.stopped;
    const error = current.failReason || result.error || null;
    const kind = current.failReason ? 'other' : result.errorKind || 'other';
    let commit = null;
    try { commit = commitSession({ sessionId: current.id, dryRun: current.dryRun, summary: current.lastText }, homeDir); } catch {}
    if (result.costUsd !== null && result.costUsd !== undefined) recordCost(result);
    current.transcript?.append({ type: 'end', ok, summary: current.lastText.slice(0, 1000), error, costUsd: result.costUsd ?? null, usage: result.usage ?? null, memoryCommit: commit, stopped: !!current.stopped });
    if (current.stopped) {
      log({ kind: 'agent_session_ended', sessionId: current.id, ok: false, stopped: true, reason: current.stopReason });
    } else if (ok) {
      log({ kind: 'agent_session_ended', sessionId: current.id, ok: true, messages: current.items.length, costUsd: result.costUsd ?? null, summary: current.lastText.slice(0, 500), memoryChanged: !!commit });
      cancelFallbacks(current.items);
    } else {
      const willRetry = kind === 'other' && current.attempt < MAX_ATTEMPTS && !stopped;
      log({ kind: 'agent_session_failed', sessionId: current.id, error, errorKind: kind, attempt: current.attempt, willRetry, messages: current.items.length });
      // Retries never delay a policy alert past its due time: schedule them now.
      for (const item of current.items) scheduleFallback(item, error);
      // A limit Claude reported as rejected pauses until its reset (recordLimits); otherwise try again
      // in 15 minutes: a rejected call costs nothing, so finding out is cheap.
      if (kind === 'usage_limit') setPause(now() + 15 * 60_000, 'Claude usage limit reached');
      if (willRetry) retry = { at: now() + retryDelayMs, items: current.items, timers: current.timers, attempt: current.attempt + 1 };
      else for (const timer of current.timers) await timerFailed(timer, error);
    }
    touch();
    maybeStart();
  }

  function failSession(current, reason) {
    if (current.finished || current.failReason) return;
    current.failReason = reason;
    current.transcript?.append({ type: 'error', text: reason });
    current.handle?.interrupt();
    current.handle?.kill();
    // The SDK reports the end through done; if it doesn't within a few seconds, finish anyway.
    setTimeout(() => finish(current, { ok: false, error: reason, errorKind: 'other' }), 5000).unref?.();
  }

  function maybeStart() {
    if (stopped || session || retry) return;
    if (!queue.length) return;
    const hold = paused();
    if (hold) { for (const item of queue.splice(0)) scheduleFallback(item, hold.reason); return; }
    const items = queue.splice(0).filter(item => !item.timer), dueTimers = [];
    start({ items, timers: dueTimers }).catch(error => log({ kind: 'error', error: `Agent session failed to start: ${errorText(error)}` }));
  }

  async function feed(current, items, dueTimers) {
    const parts = [];
    const blocks = items.length ? await blocksFor(items) : [];
    if (items.length) parts.push(batchText(blocks, { now: now(), more: true }));
    for (const timer of dueTimers) parts.push(await timerPrompt(timer, timer.late));
    if (current.finished || current.closing) { queue.push(...items); for (const timer of dueTimers) pendingTimers.push(timer); maybeStartTimers(); maybeStart(); return; }
    current.items.push(...items); current.timers.push(...dueTimers);
    const text = parts.join('\n\n');
    const { content, labels } = await withPictures(text, blocks);
    current.transcript.append({ type: 'prompt', text, ...(labels.length ? { pictures: labels } : {}) });
    if (!current.handle?.send(content)) { queue.push(...items); for (const timer of dueTimers) pendingTimers.push(timer); return; }
    clearTimeout(current.idleTimer); current.idleTimer = null;
    if (current.phase === 'idle') { current.phase = 'api'; current.phaseSince = now(); }
    touch();
  }

  // Timers waiting for a session to end (or a retry) start their own session after it.
  const pendingTimers = [];
  function maybeStartTimers() {
    if (stopped || session || retry || !pendingTimers.length) return;
    const hold = paused();
    const due = pendingTimers.splice(0);
    if (hold) { for (const timer of due) timerFailed(timer, hold.reason); return; }
    start({ items: queue.splice(0), timers: due }).catch(error => log({ kind: 'error', error: `Agent session failed to start: ${errorText(error)}` }));
  }

  function fireTimer(timer, late) {
    const due = { ...timer, late };
    if (session && !session.closing && !session.finished && session.handle) return feed(session, [], [due]);
    pendingTimers.push(due);
    maybeStartTimers();
  }

  function checkStuck(current) {
    if (!current || current.finished || current.phase === 'starting') return;
    const s = settings(), elapsed = now() - current.phaseSince, minute = 60_000;
    if (current.phase === 'tool') {
      if (elapsed >= s.toolStopMinutes * minute) return failSession(current, `Stuck: ${current.tool} ran for over ${s.toolStopMinutes} minutes`);
      if (elapsed >= s.toolSteerMinutes * minute && !current.steered) {
        current.steered = true;
        current.transcript.append({ type: 'note', text: `Steer: interrupted ${current.tool} after ${s.toolSteerMinutes} minutes` });
        log({ kind: 'agent_stuck', sessionId: current.id, action: 'steer', tool: current.tool, minutes: s.toolSteerMinutes });
        current.handle.interrupt().then(() => current.handle.send(`Note from the monitor: ${current.tool} ran for ${s.toolSteerMinutes} minutes, so it was interrupted. Carry on without it, or try a different way.`));
      } else if (elapsed >= s.toolNudgeMinutes * minute && !current.nudged) {
        current.nudged = true;
        current.transcript.append({ type: 'note', text: `Nudge: ${current.tool} has run for ${s.toolNudgeMinutes} minutes` });
        log({ kind: 'agent_stuck', sessionId: current.id, action: 'nudge', tool: current.tool, minutes: s.toolNudgeMinutes });
        current.handle.send(`Note from the monitor: ${current.tool} has been running for ${s.toolNudgeMinutes} minutes. If it is stuck, stop it and carry on.`);
      }
    } else if (current.phase === 'api' && elapsed >= s.apiStopMinutes * minute) {
      failSession(current, `No response from the model for ${s.apiStopMinutes} minutes`);
    } else if ((current.phase === 'generating') && now() - current.lastActivity >= s.idleStopMinutes * minute) {
      failSession(current, `Nothing happened for ${s.idleStopMinutes} minutes`);
    }
  }

  function writeStatus(force = false) {
    if (!force && (!statusDirty || now() - lastStatusAt < 1000)) return;
    statusDirty = false; lastStatusAt = now();
    const current = session;
    writeJson(STATUS_FILE, {
      pid: process.pid, updatedAt: new Date(now()).toISOString(), active: !stopped,
      session: current ? { id: current.id, phase: current.phase, since: new Date(current.phaseSince).toISOString(), tool: current.tool, messages: current.items.length,
        timers: current.timers.map(t => t.id), attempt: current.attempt, dryRun: current.dryRun, closing: current.closing } : null,
      queued: queue.length + pendingTimers.length, retryAt: retry ? new Date(retry.at).toISOString() : null,
      paused: pause && now() < pause.until ? { until: new Date(pause.until).toISOString(), reason: pause.reason } : null,
      limits: usageBook.limits, today: usageBook.days[localDate(now())] || null,
    });
  }

  return {
    timers,
    /** New messages from a poll: [{ chat: { id, name, kind }, message, facts, at }]. */
    enqueue(items) {
      if (stopped || !items.length) return;
      const hold = paused();
      if (hold) { for (const item of items) scheduleFallback(item, hold.reason); return; }
      // While a retry waits, the agent is failing: new messages get their fallback now too.
      if (retry) { for (const item of items) scheduleFallback(item, 'The agent is retrying after a failure'); queue.push(...items); return; }
      if (session && !session.closing && !session.finished && session.handle) {
        feed(session, items, []).catch(error => { log({ kind: 'error', error: `Could not pass messages to the agent: ${errorText(error)}` }); for (const item of items) scheduleFallback(item, errorText(error)); });
        return;
      }
      queue.push(...items);
      maybeStart();
    },
    /** Each monitor loop: timers, stuck detection, retries, status. Quick and never throws. */
    async tick() {
      if (stopped) return;
      try { await timers.tick(); } catch (error) { log({ kind: 'error', error: `Agent timers: ${errorText(error)}` }); }
      checkStuck(session);
      if (retry && now() >= retry.at && !session) {
        const next = retry; retry = null;
        const hold = paused();
        if (hold) { for (const timer of next.timers) await timerFailed(timer, hold.reason); }
        else start({ items: [...next.items, ...queue.splice(0)], timers: next.timers, attempt: next.attempt }).catch(error => log({ kind: 'error', error: errorText(error) }));
      }
      maybeStart();
      maybeStartTimers();
      writeStatus();
    },
    /**
     * A deliberate stop (the monitor stopping): the user has taken over. Waiting approvals
     * and timers are cancelled; nothing goes to the policies.
     */
    async stop(reason = 'The monitor stopped') {
      if (stopped) return;
      stopped = true;
      for (const request of cancelAllRequests()) log({ kind: request.kind === 'question' ? 'agent_question' : 'agent_approval', tool: request.tool, question: request.question, decision: 'cancelled', status: 'cancelled' });
      const current = session;
      if (current && !current.finished) {
        current.stopped = true; current.stopReason = reason;
        current.handle?.interrupt(); current.handle?.kill();
        await Promise.race([current.handle?.done, new Promise(resolve => setTimeout(resolve, 3000))]);
        await finish(current, { ok: false, error: reason, errorKind: 'other' });
      }
      retry = null; queue = []; pendingTimers.length = 0;
      cancelAllTimers(reason, log);
      writeStatus(true);
      writeJson(STATUS_FILE, { pid: process.pid, updatedAt: new Date(now()).toISOString(), active: false, session: null, limits: usageBook.limits, today: usageBook.days[localDate(now())] || null });
    },
    /** Switched to policies: as a stop, but unfinished messages go to the policies (round 4). */
    async deactivate(reason = 'Switched to policies') {
      const unfinished = [...(session?.items || []), ...(retry?.items || []), ...queue];
      await this.stop(reason);
      for (const item of unfinished) scheduleFallback(item, reason);
    },
    status: () => ({ session: session ? { id: session.id, phase: session.phase } : null, queued: queue.length, retryAt: retry?.at ?? null, paused: pause }),
    get active() { return !stopped; },
  };
}
