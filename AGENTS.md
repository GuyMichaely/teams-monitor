# AGENTS.md — project knowledge transfer

Read this before touching anything. README.md covers setup and layout; this file records decisions and gotchas that are not obvious from the code.

## Current state: MVP branch (`mvp`, November 10, 2026)

The user asked to restart from a minimal system. On the `mvp` branch:

- Alerts are hardcoded in `src/rules.mjs`: DM, real Teams @mention of `alerts.mentionNames`, or the whole word "guy". Do not reintroduce configurable rule engines, LLM triage or agent policy without a new user decision.
- DMs are detected from Teams' chat thread ID on the rail row (`data-fui-tree-item-value`, last segment): `19:<a>_<b>@unq.gbl.spaces` is one-on-one, `19:<id>@thread.v2` is group/meeting, `48:notes` is the self-chat. Verified live on the user's Teams (10 DMs, 11 groups, 1 self-chat). The chat-name-equals-author check is only a fallback when the ID is missing; custom-named group chats make it unreliable.
- Delivery: preferred transport (`alerts.transport`), then the other, same `alertId`, no retries/backoff/persisted failover. The user chose this explicitly.
- The Cloudflare control Worker, PC/tunnel health watchdogs, FCM recovery checks and registration generations were removed by user request.
- Logging: `data/events.yaml` (YAML document stream) shown on the dashboard. Repeated identical poll errors are logged once until recovery.
- The tray app stays; its Keep screen on feature was removed by user request.
- Everything removed is preserved at tag `archive/agentic-2026-11-10` (agentic HEAD) and `archive/main-2026-11-10` (main at the time).
- `main` must stay unaffected: it is the user's live installation while the MVP is developed. Do not merge, push or deploy to main without an explicit decision.
- This folder (`C:/Users/GuyMichaely/projects/teams-monitor-agentic`) is the permanent manually managed worktree behind the **TM — MVP** shortcut (launched with the legacy `--agentic` flag, which only selects the label). Quit the prod tray before starting this one; both use GUI port 8090 and the same tunnel.

## Android app

Not changed in the MVP (no local Android toolchain; the APK release workflow publishes to the release the phone uses, so do not trigger it from this branch). The PC keeps the installed app's protocol:

- Alert wire format: `kind: alert`, `alertId`, `chat`, `author`, `text`, `time`, plus `primaryTransport` and `websocketWanted` (string over FCM). The app dedupes by `alertId` across FCM and WebSocket.
- On WebSocket connect and on transport change the GUI sends `{kind: control, actions: [set_primary_<t>, start_ws|stop_ws]}`; if WebSocket is not wanted it closes the socket after 1s.
- `/api/fcm/register` and `/api/control/sync` (returns `primaryTransport`, `fallbackTransport`, `websocketWanted`, `fcm.registrationStatus`, and `controlWorker: {enabled: false}` so old builds switch off the Worker mirror).
- Transport changes also send an FCM `control`/`sync_policy` push so a phone without a socket learns about them.
- The app still contains dormant Worker/health-incident code; the PC no longer sends anything that triggers it. Removing it is a separate Android change.

Android invariants that still apply: notification channels are immutable (`alerts2` is deliberately silent; alarm audio uses MediaPlayer); keep `ACCESS_NOTIFICATION_POLICY`; no boot receiver (open the app once after a phone reboot); cleartext traffic disabled; keep the signing key stable; FID registration (`onRegistered`), not deprecated `onNewToken()`/`.token`.

## Teams CDP gotchas

- Opening an already-selected chat does not reliably mark it read. After capturing a chat's tail, `markReadOnSession` compares a hashed tail plus header/scroll state, clicks only the exact row-owned `change-read-status-menu-item`, and verifies Teams then offers Mark as unread. Snapshot changes defer acknowledgement.
- Teams' Unread filter can retain read rows or cache an empty list. Reapply the filter for every snapshot and use `aria-labelledby` containing `chat_list_unread_text`, never list membership.
- Mentions come only from Teams' mention nodes (`itemtype=http://schema.skype.com/Mention`); extracted text prefixes them with `@`.
- Never type into Teams or send keyboard input. The MVP never sends messages.
- The monitor may restart Teams with `--remote-debugging-port=9222` scoped to that process.

## Desktop / process operations

- Tray (`scripts/windows/TeamsMonitorTray.cs`) owns a Windows job containing the GUI supervisor, GUI, monitor and tunnel; Quit closes the job. Duplicate launch reopens the window. No autostart/Task Scheduler/service (rejected by the user).
- `bun run system:*` talks to the installed tray over a current-user-only named pipe and launches new trays through the existing Explorer desktop (`start-desktop.ps1`), not as a tool-owned child. Prefer these over Computer Use for restarts/rebuilds; quit before `desktop:install`.
- GUI supervisor: authenticated `/api/liveness`, three failed probes, bounded backoff, five restarts per ten minutes; loopback control port is GUI port + 1 with a token in `data/supervisor/control.json`. Never expose it through the tunnel. Never adopt or kill by a stale PID file; only a fresh heartbeat (`data/heartbeat.json`, written per poll) is evidence of a live monitor.
- `GUI_TOKEN` is the auth layer (Cloudflare Access was rejected).
- After server changes, restart the GUI/monitor (`bun run system:restart`).

## Secrets

- `.env`: `GUI_TOKEN`.
- `config/fcm-service-account.json`: PC Firebase service account.
- `android-app/app/google-services.json`, `%USERPROFILE%\.android\debug.keystore`, and the Actions secrets `ANDROID_DEBUG_KEYSTORE_BASE64` / `FIREBASE_GOOGLE_SERVICES_JSON_BASE64`.
- `~/.cloudflared/`: tunnel credentials.

Never commit `data/`, `.env`, live config or Firebase credentials.

## Conventions

- Zero npm dependencies; Bun built-ins only. ESM `.mjs`, short why-comments.
- Config is YAML via `Bun.YAML` (`src/config-format.mjs`); saves are validated atomic replacements.
- Smoke tests import `scripts/smoke-env.mjs` first and run via `bun run test`. Add one when changing a domain.
- Dashboard copy is practical and literal; dark theme.
