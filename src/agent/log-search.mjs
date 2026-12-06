// search_log (round 2): the agent's past alerts, log entries, timers and sends, from
// the PC event log (30 days kept). Replaces a separate decision store.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENTS_DIR, listEventSessions } from '../state.mjs';
import { parseYamlLogText } from '../yaml-log.mjs';

// The search's kinds and the event kinds they cover.
export const LOG_KINDS = {
  alert: ['agent_alert'],
  log: ['agent_log'],
  timer: ['timer_scheduled', 'timer_fired', 'timer_cancelled'],
  send: ['agent_action'],
};

function summarize(event) {
  switch (event.kind) {
    case 'agent_alert': return `${event.alarm ? 'Alarm' : 'Notification'}: ${event.title} — ${event.summary}${event.dryRun ? ' (dry run)' : ''}`;
    case 'agent_log': return event.text;
    case 'timer_scheduled': return `Timer ${event.timerId} set for ${event.dueAt}: ${event.note}`;
    case 'timer_fired': return `Timer ${event.timerId} fired${event.late ? ' late' : ''}: ${event.note}`;
    case 'timer_cancelled': return `Timer ${event.timerId} cancelled (${event.reason}): ${event.note}`;
    case 'agent_action': return `${event.tool}${event.chatName ? ` in ${event.chatName}` : ''}: ${event.summary || ''}${event.dryRun ? ' (dry run, not sent)' : ''}${event.error ? ` — failed: ${event.error}` : ''}`;
    default: return event.kind;
  }
}

/** Newest first. text matches words anywhere in the entry; since is an ISO time; kind is alert|log|timer|send. */
export function searchLog({ text = '', since = null, kind = null, limit = 30 } = {}) {
  if (kind && !LOG_KINDS[kind]) throw new Error(`kind must be one of ${Object.keys(LOG_KINDS).join(', ')}`);
  const kinds = new Set(kind ? LOG_KINDS[kind] : Object.values(LOG_KINDS).flat());
  const after = since ? Date.parse(since) : Date.now() - 30 * 86_400_000;
  if (!Number.isFinite(after)) throw new Error('since must be a date or time, e.g. 2026-12-01');
  const words = String(text).toLowerCase().split(/\s+/).filter(Boolean);
  const results = [];
  for (const session of listEventSessions()) {
    if (Date.parse(session.lastAt) < after) continue;
    let events;
    try { events = parseYamlLogText(readFileSync(join(EVENTS_DIR, session.id + '.yaml'), 'utf8')); } catch { continue; }
    for (const event of events) {
      if (!kinds.has(event.kind) || !(Date.parse(event.at) >= after)) continue;
      if (event.kind === 'agent_action' && kind === 'send' && event.tool !== 'send_message') continue;
      const haystack = JSON.stringify(event).toLowerCase();
      if (!words.every(word => haystack.includes(word))) continue;
      results.push({ at: event.at, kind: event.kind, summary: summarize(event), ...(event.messages ? { messages: event.messages } : {}) });
    }
  }
  return results.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, Math.min(Math.max(limit, 1), 100));
}
