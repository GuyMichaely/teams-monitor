# AGENTS.md — project knowledge transfer

Read this before touching anything. README.md covers setup and layout; this file records decisions and gotchas that are not obvious from the code.

## Names: prod and MVP

Two versions exist side by side; call them **prod** and **MVP** (user decision, November 28, 2026: no renames, just consistent use) and name the part when it matters. They are one git repository with two worktrees (separate folders, one branch each), not one folder switching branches.

| | Prod | MVP |
|---|---|---|
| Branch | `main` | `mvp` |
| Worktree folder | `C:/Users/GuyMichaely/projects/teams-monitor` | `C:/Users/GuyMichaely/projects/teams-monitor-agentic` (the name is historical) |
| Desktop shortcut / tray | TM | TM — MVP |
| Phone app | TM (`com.guymichaely.teamsmonitor`, blue) | TM MVP (`…teamsmonitor.mvp`, orange) |
| APK release | `android-latest` | `android-mvp-latest` |

CI builds each app from its branch on GitHub, so app changes take effect by pushing the branch and installing the APK; the worktree folder only runs the PC side.

## Current state: MVP branch (`mvp`, November 10, 2026)

The user asked to restart from a minimal system. On the `mvp` branch:

- Alerts come from user-defined **alert policies** (`alerts.policies`, `src/policies.mjs`), a decision the user made on November 26, 2026, replacing the hardcoded DM/mention/"guy" rule (now the defaults until the user saves a list). Each policy is a condition plus a delay. On November 27 the user asked for the condition to be text (`src/policy-lang.mjs`, shared with the dashboard); name, delay and enabled stay normal form fields. It started Python-flavoured; on November 28 the user asked for JavaScript/TypeScript style because it is simpler to implement: `&&`/`||`/`!`, `true`/`false`, `//` comments, JavaScript precedence (`==`/`!=` bind tighter than `&`/`^`/`|`, left to right, no chaining). Strings keep unknown backslash escapes so regexes work. No special error hints for Python spellings (user request). The editor has highlighting and Tab completion (fuzzy chat picker). `mentions("Name")` covers other people's @mentions (user request). On November 28 the user asked for mentions to work as in Teams: each mention points to one person, whatever its label shows ("Dana", a lone surname, or a full name Teams splits into one entry per word), so matching is by Teams user ID (`people` name→ID bindings written on save, like `chats`). Names not in the people list are allowed (user request), warned about, and match the exact label only. No first-name matching. Names in `mentions(…)` need no quotes (user request): the tokenizer reads an argument up to `,` `(` `)` or a newline; names with a comma or parentheses (several in the user's Teams, e.g. "Snow, Sikitia R (DOR)") still need quotes, and completion adds them only then (`mentionArg`). Conditions are stored as text with `chats` name→ID bindings written on save. The earlier tree-format conditions were converted once by hand, with no load-time converter: the user wants one-off conversions, not legacy-compatibility code. The user first proposed ranking policies by specificity; with boolean expressions that was dropped: every matching enabled policy counts, a message alerts once at the shortest matching delay, and exceptions are written with `!`. `^` and `!=` are ordinary two-operand XOR. Own messages never alert regardless of policies: the monitor reads a chat's recent tail when someone else makes it unread, so the user's messages do reach the evaluator. Agent mode (a harness such as Claude Code deciding instead of the policies) was designed with the user in four rounds (finished December 6, 2026); the decisions are in `docs/agent-design.md`. Nothing is built yet; the spike listed there comes first.
- Delayed alerts (`src/delayed-alerts.mjs`) follow the November 24 decision made for main: sent when due even if read meanwhile; stopping the monitor cancels pending ones, logged as `alert_cancelled`, never resent. Timers are in-process; `data/pending-alerts.json` only feeds cancellation logs after a kill.
- The full chat list (user asked for all chats in the policy picker) is loaded by the monitor process only: Unread filter off, Teams' **Chats** filter on, then click its **See more** until it disappears (verified live: 22 recent chats, then pages to 66), then both filters restored. Clicking the plain rail's See more also switches the Chats filter on. Probing Teams from a second process while the monitor polls races its Unread toggling: slow the poll interval first. The load runs in the poll loop, so polling waits for it; the request file `data/chats-refresh.request` is the job, and deleting it (dashboard Cancel) stops the load and keeps the old list. The list keeps Teams' order, not alphabetical (user request).
- DMs are detected from Teams' chat thread ID on the rail row (`data-fui-tree-item-value`, last segment): `19:<a>_<b>@unq.gbl.spaces` is one-on-one, `19:<id>@thread.v2` is group/meeting, `48:notes` is the self-chat. Verified live on the user's Teams (10 DMs, 11 groups, 1 self-chat). The chat-name-equals-author check is only a fallback when the ID is missing; custom-named group chats make it unreliable.
- Delivery: preferred transport (`alerts.transport`), then the other, same `alertId`, no retries/backoff/persisted failover. The user chose this explicitly.
- The Cloudflare control Worker, PC/tunnel health watchdogs, FCM recovery checks and registration generations were removed by user request.
- Logging: `data/events/<start time>.yaml`, one YAML document stream per monitor run (user request, November 27, 2026), shown on the dashboard with a run picker (latest run by default). Files not written to for 30 days are deleted at start and daily; a run past 10 MB continues in a new file. The old single `data/events.yaml` was split into per-run files once by hand. Repeated identical poll errors are logged once until recovery. Supervisor/lifecycle diagnostics are separate, capped at 5 MB per file (disk is plentiful).
- The tray app stays; its Keep screen on feature was removed by user request.
- Everything removed is preserved at tag `archive/agentic-2026-11-10` (agentic HEAD) and `archive/main-2026-11-10` (main at the time).
- `main` must stay unaffected: it is the user's live installation while the MVP is developed. Do not merge, push or deploy to main without an explicit decision.
- This folder (`C:/Users/GuyMichaely/projects/teams-monitor-agentic`) is the permanent manually managed worktree behind the **TM — MVP** shortcut (launched with the legacy `--agentic` flag, which only selects the label). Quit the prod tray before starting this one; both use GUI port 8090 and the same tunnel. On the phone, stop TM and open TM MVP (see Android app).

## Android app

The MVP has its own app (user decision, November 28, 2026; the user plans to redesign it here): product flavor `mvp`, package `com.guymichaely.teamsmonitor.mvp`, "TM MVP" with an orange icon. It installs next to prod's TM instead of updating it. Pushes to `mvp` that touch `android-app/**` publish it to release `android-mvp-latest` (`teams-monitor-mvp.apk`, never marked Latest); `main` keeps building the `prod` flavor into `android-latest`. The workflow picks flavor, tag and Firebase secret by branch (`FIREBASE_GOOGLE_SERVICES_JSON_MVP_BASE64` for MVP; the app is registered in the same Firebase project, done with the PC service account through the Firebase Management API because the user's Chrome Google account can't open the project). Pushing `mvp` and building the MVP app is allowed; anything on `main` still needs a decision. There is no local Android toolchain: CI is the compiler.

Both apps use the same server address and deliberately do no stack check (user decision): only one stack runs at a time, and when switching the user stops the other app and opens the matching one, which posts its FID via `/api/control/sync`. A stray sync from the wrong app would simply redirect FCM to it until the right app is opened again. Stopping is the main screen's **Kill** (`RunControl`, user request, November 28, 2026; Android's Force stop also works): it disables Firebase's `FirebaseInstanceIdReceiver` and our `FcmMessagingService` (so nothing can wake the process), cancels all WorkManager work, stops `AlertService` and kills the process. The receiver's component state, which Android persists, is the killed state; the user asked for no separate setting. Opening a killed app skips the sync (the only check: `MainActivity.onResume` and Settings' connection change), so merely looking at it does not steal FCM; **Start** re-enables the components and syncs. No protocol change, by user request; the PC is not told. Prod's TM got the same Kill/Start on `main` (eda4170, pushed at the user's request, November 28, 2026) without the rest of the redesign. The PC keeps the installed app's protocol:

- Alert wire format: `kind: alert`, `alertId`, `chat`, `author`, `text`, `time`, plus `primaryTransport` and `websocketWanted` (string over FCM). The app dedupes by `alertId` across FCM and WebSocket.
- On WebSocket connect and on transport change the GUI sends `{kind: control, actions: [set_primary_<t>, start_ws|stop_ws]}`; if WebSocket is not wanted it closes the socket after 1s.
- `/api/fcm/register` and `/api/control/sync` (returns `primaryTransport`, `fallbackTransport`, `websocketWanted`, `fcm.registrationStatus`).
- Transport changes also send an FCM `control`/`sync_policy` push so a phone without a socket learns about them.
- `kind: event` (MVP only, user decision, November 28, 2026): `eventId`, `event` (`monitor_down` / `monitor_recovered`), `message`, `at`, over the preferred transport then the other, sent by the GUI process (`src/monitor-watch.mjs`) when the monitor crashed or stopped polling (heartbeat left behind, no live polling process) for `alerts.monitorDownMinutes` (Setup tab, default 5). A deliberate stop removes the heartbeat, so it never counts. Prod's TM ignores unknown kinds. A PC that is off or offline is deliberately not covered: the user keeps the external watchdog removed and plans to redesign recovery later.
- The phone's 15-minute background sync and its dormant Worker/health-incident code were removed (user decision, November 28, 2026). After installing, Kill then Start once cancels the old periodic job.

Phone failures (`FailureAlert`, user decision, November 28, 2026): the alarm can't play (notify only), crash (notify now, alarm on next start), FCM registration failure (every attempt), no delivery path (WebSocket down past the phone's grace setting while FCM isn't ready, once per outage), and the PC's `monitor_down`. The user wants an alarm for every failure; the phone's settings are Notify on failure, Alarm on failure, and the grace minutes. Failures where only the agent fails but policies still deliver are logged on the PC, not sent to the phone. A sync failure alone (phone briefly offline) is not a failure.

MVP app redesign (November 28, 2026): main screen (status, three toggles mirroring Settings, dashboard opened in Chrome instead of a WebView, test alarm, Kill/Start, Events) with Settings and Diagnostics in the top bar (user request: Events replaced diagnostics on the main screen; it reads the same log through `EventFeed`, alert titles are logged for it); Settings applies switches at once and saves text fields on leaving. The bundled alarm sound and the "use system ringtone" option were dropped: the alarm always uses the phone's alarm sound. Diagnostics are for an agent: daily log files kept 30 days / 10 MB (`LogRetention`), no message text, Copy = state + last 24 h, Export = state + everything, Clear log; the filter/date-range/delete-before UI was removed. Rejected for now: a "Kill and open the other app" button and uploading diagnostics to the PC.

Android invariants that still apply: notification channels are immutable (`alerts2` is deliberately silent; alarm audio uses MediaPlayer); keep `ACCESS_NOTIFICATION_POLICY`; no boot receiver (open the app once after a phone reboot); cleartext traffic disabled; keep the signing key stable; FID registration (`onRegistered`), not deprecated `onNewToken()`/`.token`.

## Teams CDP gotchas

- Opening an already-selected chat does not reliably mark it read. After capturing a chat's tail, `markReadOnSession` compares a hashed tail plus header/scroll state, clicks only the exact row-owned `change-read-status-menu-item`, and verifies Teams then offers Mark as unread. Snapshot changes defer acknowledgement.
- Teams' Unread filter can retain read rows or cache an empty list. Reapply the filter for every snapshot and use `aria-labelledby` containing `chat_list_unread_text`, never list membership.
- Teams never marks your own messages unread, so the self-chat (or any chat where only you posted) never reaches the unread poll. It is not a test harness; use the dashboard's Send test alert. The self-chat also never alerts.
- Mentions come only from Teams' mention nodes (`itemtype=http://schema.skype.com/Mention`); extracted text prefixes them with `@`. Each message element's React fiber (`__reactFiber…`, walk `.return` to `memoizedProps.message`) holds Teams' message object: `fromUserId` and `mentions: [{ itemId, userId, displayName, mentionType }]` (verified live on November 28, 2026). Without it the reader falls back to labels with `id: null`.
- Teams' IndexedDB cache is read-only data the monitor reads on a chat list load (`readTeamsCacheInDocument`): `conversation-manager:react-web-client` → `conversations` (name: trimmed `threadProperties.topic`, else `chatTitle.shortTitle`, which equals the rail name; `chatTitle.avatarUsersInfo` gives `mri` + `displayName`), and `replychain-manager` stores (`messageMap` messages: sender in `creator`, not `fromUserId`; `imDisplayName`; `isSentByCurrentUser` gives my ID; `properties.mentions` is a JSON string). It needs no clicks, so it doesn't race the poll. Never open a database that doesn't exist (`onupgradeneeded` aborts).
- Never type into Teams or send keyboard input. The MVP never sends messages.
- The monitor may restart Teams with `--remote-debugging-port=9222` scoped to that process.

## Desktop / process operations

- Tray (`scripts/windows/TeamsMonitorTray.cs`) owns a Windows job containing the GUI supervisor, GUI, monitor and tunnel; Quit closes the job. Duplicate launch reopens the window. No autostart/Task Scheduler/service (rejected by the user).
- `bun run system:*` talks to the installed tray over a current-user-only named pipe and launches new trays through the existing Explorer desktop (`start-desktop.ps1`), not as a tool-owned child. Prefer these over Computer Use for restarts/rebuilds; quit before `desktop:install`.
- GUI supervisor: authenticated `/api/liveness`, three failed probes, bounded backoff, five restarts per ten minutes; loopback control port is GUI port + 1 with a token in `data/supervisor/control.json`. Never expose it through the tunnel. Never adopt or kill by a stale PID file; only a fresh heartbeat (`data/heartbeat.json`, written per poll) is evidence of a live monitor.
- `GUI_TOKEN` is the auth layer (Cloudflare Access was rejected).
- After server changes, restart the GUI/monitor (`bun run system:restart`).

## Secrets

- `.env`: `GUI_TOKEN`; `CLAUDE_CODE_OAUTH_TOKEN`, the agent's one-year Claude token from `claude setup-token` (MVP, December 6, 2026; see `docs/agent-design.md`). `data/agent/claude-config` is the agent's own `CLAUDE_CONFIG_DIR`.
- `config/fcm-service-account.json`: PC Firebase service account.
- `android-app/app/google-services.json`, `%USERPROFILE%\.android\debug.keystore`, and the Actions secrets `ANDROID_DEBUG_KEYSTORE_BASE64` / `FIREBASE_GOOGLE_SERVICES_JSON_BASE64`.
- `.env` `TUNNEL_TOKEN`: runs the Cloudflare tunnel. The PC deliberately knows nothing about the public address (user decision, November 28, 2026: nothing on this machine points to the domain). The public addresses are DNS records in the domain's Cloudflare account, which is not the account the user's Chrome is signed in to. `~/.cloudflared` (account-wide `cert.pem`, `config.yml`) was deleted; managing DNS now needs the Cloudflare dashboard or `cloudflared tunnel login`. The GUI writes `data/cloudflared.yml` (local URL only) and passes `--config` so a stray `~/.cloudflared/config.yml` is never read; the token goes through the environment, not the command line. The live install on `main` runs the same tunnel with `TUNNEL_TOKEN` + `TUNNEL_URL` in its own `.env`, no code change.

Never commit `data/`, `.env`, live config or Firebase credentials.

## Conventions

- Zero npm dependencies; Bun built-ins only. ESM `.mjs`, short why-comments.
- Config is YAML via `Bun.YAML` (`src/config-format.mjs`); saves are validated atomic replacements.
- Smoke tests import `scripts/smoke-env.mjs` first and run via `bun run test`. Add one when changing a domain.
- Dashboard copy is practical and literal; dark theme.
