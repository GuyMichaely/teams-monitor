// The Claude Agent SDK behind our small harness interface (round 1: start a session,
// send a message, stream events, interrupt, close, approvals), so Codex or ACP
// adapters can follow.
//
// Spike findings applied (docs/agent-design.md, "Spike results"): the SDK ships its own
// Claude Code; isolation needs CLAUDE_CONFIG_DIR, settingSources [], strictMcpConfig,
// the claude.ai connectors off and the builtin plugins off; permissions are enforced in
// a PreToolUse hook because Claude Code allows some calls without asking canUseTool.

import { query } from '@anthropic-ai/claude-agent-sdk';
import { BUILTIN_TOOLS } from './catalog.mjs';

// Only what Claude Code needs from the PC's environment: never the user's other secrets.
const ENV_KEEP = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'LANG', 'TZ', 'SYSTEMDRIVE', 'PSMODULEPATH']);
const BUILTIN_PLUGINS = ['agents-md', 'telemetry', 'privacy', 'plugin-authoring', 'verbs'];

export function harnessEnv({ configDir, token }) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (ENV_KEEP.has(key.toUpperCase())) env[key] = value;
  // Our MEMORY.md is the agent's memory (round 1): Claude Code's own auto-memory stays off.
  return { ...env, CLAUDE_CONFIG_DIR: configDir, ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'teams-monitor-agent/1.0' };
}

/** Which failures a retry can't fix (round 1 fallback details: they fall back at once). */
export function errorKind(text = '', apiError = null) {
  if (['rate_limit', 'billing_error'].includes(apiError)) return 'usage_limit';
  if (['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required'].includes(apiError)) return 'auth';
  const value = String(text).toLowerCase();
  if (/\brate_limit\b|usage limit|billing_error|out of credits|limit reached|hit your limit/.test(value)) return 'usage_limit';
  if (/authentication_failed|oauth_org_not_allowed|not logged in|invalid (api key|bearer)|run \/login|unauthorized|account_on_hold/.test(value)) return 'auth';
  return 'other';
}

const blockText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part.type === 'text' ? part.text : part.type === 'image' ? '[image]' : '').join('') : '';

/**
 * Start a work session. policy: { preToolUse(name, input) -> { decision, reason?, updatedInput? },
 * canUseTool(name, input, signal) -> Promise<{ allow, message?, updatedInput? }> }.
 * onEvent receives normalized events (see the switch below). Returns { send, interrupt, close, done }.
 */
export function startClaudeSession({ cwd, configDir, token, model, effort, systemAppend, mcpServer, policy, onEvent, firstMessage }) {
  const queue = [], waiters = [];
  let ended = false, lastResult = null, failure = null, lastApiError = null;
  const stderr = [];
  // content: text, or content blocks (text and the pictures of new messages).
  const userMessage = content => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' });
  const input = { [Symbol.asyncIterator]: () => ({ next: () => queue.length ? Promise.resolve({ value: queue.shift(), done: false })
    : ended ? Promise.resolve({ value: undefined, done: true }) : new Promise(resolve => waiters.push(resolve)) }) };
  const push = message => { const waiter = waiters.shift(); waiter ? waiter({ value: message, done: false }) : queue.push(message); };
  const end = () => { ended = true; for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true }); };
  const emit = event => { try { onEvent(event); } catch { /* the runner's problem, not the session's */ } };

  const hookResult = (decision, reason, updatedInput) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision,
    ...(reason ? { permissionDecisionReason: reason } : {}), ...(updatedInput ? { updatedInput } : {}) } });

  const q = query({ prompt: input, options: {
    cwd, model: model || undefined, effort: effort || undefined,
    settingSources: [], strictMcpConfig: true,
    settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false, enabledPlugins: Object.fromEntries(BUILTIN_PLUGINS.map(name => [`cc-plugin-${name}@builtin`, false])) },
    tools: BUILTIN_TOOLS, mcpServers: { tm: mcpServer }, permissionMode: 'default',
    systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
    thinking: { type: 'adaptive', display: 'summarized' }, includePartialMessages: true,
    env: harnessEnv({ configDir, token }),
    stderr: data => { stderr.push(String(data)); if (stderr.length > 50) stderr.shift(); },
    hooks: {
      PreToolUse: [{ hooks: [async hook => {
        emit({ type: 'tool_start', id: hook.tool_use_id, name: hook.tool_name });
        const verdict = await policy.preToolUse(hook.tool_name, hook.tool_input || {});
        if (verdict.decision === 'deny') emit({ type: 'tool_end', id: hook.tool_use_id, name: hook.tool_name, denied: true });
        return hookResult(verdict.decision, verdict.reason, verdict.updatedInput);
      }] }],
      PostToolUse: [{ hooks: [async hook => { emit({ type: 'tool_end', id: hook.tool_use_id, name: hook.tool_name }); return {}; }] }],
      PostToolUseFailure: [{ hooks: [async hook => { emit({ type: 'tool_end', id: hook.tool_use_id, name: hook.tool_name, failed: true }); return {}; }] }],
    },
    canUseTool: async (name, toolInput, { signal }) => {
      const answer = await policy.canUseTool(name, toolInput, signal);
      return answer.allow ? { behavior: 'allow', updatedInput: answer.updatedInput || toolInput } : { behavior: 'deny', message: answer.message || 'Denied.' };
    },
  } });

  push(userMessage(firstMessage));

  const done = (async () => {
    try {
      for await (const m of q) {
        switch (m.type) {
          case 'system':
            if (m.subtype === 'init') emit({ type: 'init', model: m.model, tools: m.tools, sessionId: m.session_id });
            else if (m.subtype === 'session_state_changed') emit({ type: 'state', state: m.state });
            else if (m.subtype === 'api_retry') emit({ type: 'api_retry', attempt: m.attempt, maxRetries: m.max_retries, status: m.error_status, error: m.error });
            else if (m.subtype === 'thinking_tokens') emit({ type: 'activity' });
            break;
          case 'stream_event': emit({ type: 'activity' }); break;
          case 'assistant':
            if (m.error) { lastApiError = m.error; emit({ type: 'api_error', error: m.error }); }
            for (const block of m.message?.content || []) {
              if (block.type === 'thinking' && block.thinking) emit({ type: 'thinking', text: block.thinking });
              else if (block.type === 'text' && block.text) emit({ type: 'text', text: block.text });
              else if (block.type === 'tool_use') emit({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
            }
            break;
          case 'user':
            if (Array.isArray(m.message?.content)) for (const block of m.message.content) {
              if (block.type === 'tool_result') emit({ type: 'tool_result', id: block.tool_use_id, text: blockText(block.content), isError: !!block.is_error });
            }
            break;
          case 'result':
            lastResult = m;
            emit({ type: 'result', ok: m.subtype === 'success' && !m.is_error, subtype: m.subtype, text: m.result || (m.errors || []).join('; '),
              usage: m.usage, costUsd: m.total_cost_usd, turns: m.num_turns, apiStatus: m.api_error_status ?? null });
            break;
          case 'rate_limit_event': emit({ type: 'rate_limit', info: m.rate_limit_info }); break;
          default: break;
        }
      }
    } catch (error) { failure = error; }
    end();
    const errorText = failure ? String(failure.message || failure) + (stderr.length ? ` — ${stderr.join('').trim().split('\n').slice(-3).join(' ')}` : '')
      : lastResult && (lastResult.subtype !== 'success' || lastResult.is_error) ? `${lastResult.subtype}${lastResult.result ? ': ' + String(lastResult.result).slice(0, 300) : ''}${lastResult.errors?.length ? ': ' + lastResult.errors.join('; ') : ''}`
      : !lastResult ? 'The session ended without a result' + (stderr.length ? ` — ${stderr.join('').trim().split('\n').slice(-3).join(' ')}` : '') : null;
    return { ok: !errorText, error: errorText, errorKind: errorText ? errorKind(errorText, lastApiError) : null, costUsd: lastResult?.total_cost_usd ?? null, usage: lastResult?.usage ?? null };
  })();

  return {
    send: content => { if (!ended) push(userMessage(content)); return !ended; },
    pending: () => queue.length,
    interrupt: () => q.interrupt().catch(() => {}),
    close: () => end(),
    kill: () => { end(); try { q.close?.(); } catch {} },
    done,
  };
}
