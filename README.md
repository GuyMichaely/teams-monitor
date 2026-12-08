# TM

Personal Microsoft Teams monitor. It reads Teams through Teams' own chat service, signed in through its own Teams window, and alerts an Android phone when a new message matches one of my **alert policies**. Until I save my own, the defaults alert on:

- a **DM** (a one-on-one chat, recognised by Teams' own chat ID ending in `@unq.gbl.spaces`),
- a real Teams **@mention** of one of my names (`alerts.mentionNames`), or
- the word **"guy"** (any case, whole word: not "guys").

Everything it sees and does is logged and shown on a small web dashboard, where the policies are edited too.

In **agent mode** (the dashboard's Mode switch), a Claude agent decides instead of the policies: it reads new messages with their context, alerts the phone, keeps a log and a memory, sets timers, and can act in Teams within the permissions I give it. The policies stay as its fallback. See [Agent mode](#agent-mode) and `docs/agent-design.md`.

The previous agentic system (LLM policy, scheduling, presence, Cloudflare Worker, health watchdogs) is preserved at the git tag `archive/agentic-2026-11-10`; stable `main` at that time is tagged `archive/main-2026-11-10`.

## Requirements

- Windows and Google Chrome (the monitor runs Teams on the web in its own Chrome window).
- Bun 1.4+. The monitor and dashboard use no npm packages; agent mode uses the Claude Agent SDK and zod (`bun install` once).
- For agent mode: `CLAUDE_CODE_OAUTH_TOKEN` in `.env`, a one-year token from `claude setup-token` (the SDK's own `claude.exe` can run it: `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe setup-token`). It uses my Claude subscription, so its usage limits are shared with my own Claude use.
- The existing Cloudflare Tunnel (`teams-gui`) for the phone's WebSocket and remote dashboard, run by its token: `TUNNEL_TOKEN` in `.env` (`cloudflared tunnel token <tunnel>` prints it). The PC holds nothing else of Cloudflare's: the public address is a DNS record in Cloudflare that points at the tunnel.
- `.env` with `GUI_TOKEN` (dashboard/API/WebSocket auth).
- For FCM: `config/fcm-service-account.json` (Firebase service account).

## Config

`config/config.yaml` is gitignored and created from `config/config.example.yaml` on first run:

```yaml
pollIntervalMs: 15000
chatListReloadMinutes: 5     # how often the dashboard's chat list is reloaded from Teams
gui: { port: 8090, host: 127.0.0.1, authTokenEnv: GUI_TOKEN }
alerts:
  transport: fcm            # preferred; the other transport is tried if it fails
  fcm: { serviceAccountFile: config/fcm-service-account.json }
  mentionNames: [Guy Michaely, Guy]   # my Teams display names
```

`mentionNames` is used to skip my own messages, and to match @mentions of me only when a mention carries no Teams user ID or my ID isn't known yet. Unknown keys from older configs are ignored. The dashboard can change the preferred transport and the poll interval, and edit the alert policies.

## Alert policies

`alerts.policies` is a list; the dashboard's **Alert policies** panel edits it. Each policy has a name, a delay in seconds, an on/off switch and a condition written as a short expression:

```js
chat("Release Team") && !contains("no action needed")
mentions(me, Dana Cohen) || (is_dm && !regex("^(ok|thanks)\b"))
```

| Condition | True when |
|---|---|
| `contains("word or phrase", …)` | the text contains any of them as whole words or phrases, any case |
| `regex("pattern")` | the text matches the regular expression, any case |
| `chat("Chat name", …)` | the message is in one of these chats |
| `mentions(me, Name, …)` | the message @mentions any of these people, matched by Teams user ID as Teams does ("@Dana" shortened from Dana Cohen is still her, never Dana Abrams); a name not in the people list matches only a mention shown exactly that way; `mentions()` is any mention. Names need no quotes, except one with a comma or parentheses: `mentions("Snow, Sikitia R (DOR)")` |
| `is_dm`, `is_group`, `is_meeting`, `is_channel` | the chat is one-on-one, a group chat, a meeting chat, or a team channel |
| `true`, `false` | always, never; a number works too: `0` is false, any other number is true |

It is written like JavaScript/TypeScript: `&&`, `||`, `!`, `==`, `!=`, `^`, `|`, `&`, parentheses, and `//` comments, with JavaScript's precedence, lowest first: `||`, `&&`, `|`, `^`, `&`, `==`/`!=` (left to right), then `!` binds tightest. Strings take `"…"` or `'…'`; `\n \t \r \\ \" \'` are escapes and any other backslash is kept as written, so `regex("\bok\b")` works. The editor highlights the syntax, explains errors with line and column, and completes with Tab: function names, then chats inside `chat("…")` (fuzzy: Teams' chat list in Teams' order, then, below a separator, chats only Teams' cache knows) and people inside `mentions(…)`.

```yaml
alerts:
  policies:
    - id: release
      name: Release chatter, later
      delaySeconds: 300
      when: chat("Release Team") && !contains("no action needed")
      chats: { Release Team: "19:…@thread.v2" }   # written by the dashboard on save
```

A message alerts when **any** enabled policy matches it: once, after the **shortest** delay among the matching policies. There is no priority between policies; exceptions go inside a condition with **!**. A delayed alert is sent when due even if I read the message meanwhile; stopping the monitor cancels alerts that aren't due yet (logged, never resent). My own messages never alert, whatever the policies say.

Saving binds each `chat("Name")` to Teams' chat ID (`chats`), so a renamed chat keeps matching and the editor shows its new name; a name several chats share, or one not in the list, matches by name. It binds each `mentions("Name")` to a Teams user ID (`people`) the same way; a name the people list doesn't have, or shares between several people, matches only the exact mention label, and the editor warns about it. Completion uses `data/chats.json`: the full Teams chat list in Teams' order (most recent first); chats only Teams' local cache knows (hidden and meeting chats, and channels named "Team > Channel", newest first); people with their user IDs (DM contacts first, then everyone in Teams' cached chats and messages); and my own user ID. The monitor reloads it from Teams' cache when it starts and every `chatListReloadMinutes` (config, default 5; shown on the dashboard's **Setup** tab), and keeps it in step between reloads with the chats each poll sees changed: a new chat (one you just started included) is added, a renamed one takes its new name, and one with a new message moves to the top. **Try a message** updates as you type and shows which policies a sample message (chat, text, and mentions such as `me, Dana Cohen`) would match, including an unsaved edit.

## Status schedule

The dashboard's **Status schedule** panel (Main tab) sets your Teams status at a time you choose: Available, Busy, Do not disturb, Be right back, Appear away, Appear offline, or Reset status (back to automatic). Entries are one-time. Each can have an end time, when Teams goes back to automatic; without one Teams keeps it for 7 days, as for a status picked in Teams. The monitor makes the change while it runs, with the same request as Teams' own status menu (nothing is clicked), and shows what Teams then reports. An entry that came due while the monitor was stopped is made when it starts, unless a later entry is due too (only the latest is made) or its end time has passed. A failed attempt is shown on the entry and tried again every minute. Entries are in `data/status-schedule.json`; finished ones stay listed for a week.

## Agent mode

Switch **Mode** to **Agent** on the Main tab (with a **permission set**, and **Dry run** to try it safely). The agent starts with the next poll; switching back to Policies stops it, and messages it hadn't finished go to the policies.

- **What it gets**: each work session starts with my instructions (`INSTRUCTIONS.md`) and its memory (`MEMORY.md`), then the new messages with the earlier messages of each chat (10 by default). Messages that arrive while it works are passed in; when it's done, the session ends. My own messages and the self-chat never wake it.
- **Reactions to my messages** wake it too: who reacted with what (name and user ID, the emoji and when), the message as Teams has it now with all its reactions, and the earlier messages before it. The monitor learns of them from my Teams activity feed and reads the message from Teams' server. Removed reactions aren't reported, and reactions never go to the policies (if the agent fails, they are only logged).
- **What it can do** (its tools): find people and chats, read and search chats (Teams' cache, then Teams itself for older history and server search), read attachments; send, edit and delete my messages, react, mark chats read or unread, add and remove members, rename chats; alert the phone (alarm or notification); write to the PC log and search it; set timers; ask me a question on the dashboard; read and write files in its home folder (`data/agent/home`, a git repository).
- **Permissions**: each permission set gives every Teams write, `notify`, Bash, PowerShell and WebSearch a value: **Allow**, **Ask** (wait for my approval on the dashboard; unanswered within 15 minutes counts as denied) or **Deny**. Reads, memory, timers, the log and questions are always allowed. Starter sets: Read only, Confirm with user (the default), Allow all. **Dry run** checks and shows Teams writes but never carries them out (the agent isn't told); alerts and memory stay real.
- **Fallback**: if a session fails (an error, a timeout, a usage limit, a sign-in problem), its messages go to the policies, alerting at their usual delay counted from the message. A failure is retried twice, a minute apart. Stuck tools are nudged after 5 minutes, interrupted after 10 and stopped after 15 (Setup tab).
- **Teams access**: reads come from Teams' local cache (no clicks). Writes, older history, server search and files go to Teams' own web services with the sign-in tokens Teams' own requests carry (kept in `data/teams-tokens.json`). When a token is missing or expired the monitor reloads the Teams page, which signs it in again.
- **The Agent tab**: requests waiting for me (approvals and questions; a banner on every dashboard tab says when there are any, and nothing goes to the phone), the live transcript of each session, timers and the list of timers cancelled when I stopped the monitor, the instructions and memory editors with their git history (restore any version; dry-run commits are marked), and the permission sets.
- **Stopping the monitor** is me taking over: waiting approvals are cancelled and timers move to the handover list.
- **Usage**: the Agent tab shows the 5-hour and weekly usage; Setup can stop using the agent above a share of the 5-hour window.

## Running

Normal startup is the tray app: the **TM** desktop shortcut (or `bun run desktop`). It starts the supervised GUI, the monitor and the tunnel. Build/rebuild it with `bun run desktop:install` (quit the tray first). From a terminal, `bun run system:start | system:stop | system:restart | system:status | system:quit` control the installed tray.

Without the tray:

```powershell
bun run gui        # supervised dashboard + phone WebSocket hub
bun run start      # monitor loop (or the dashboard's Start button)
```

CLI helpers: `bun src/cli.mjs chats | unread | readchat "<chat ID>" [n] | stop`.

## How it works

```text
src/
  orchestrator.mjs   Poll loop: unread chats → new messages → policies → alert (now or delayed) → log.
  policies.mjs       Alert policies: validation, matching, chat ID bindings, defaults.
  policy-lang.mjs    The condition language (parser, evaluator, completion helpers); also served to the dashboard.
  delayed-alerts.mjs Alerts waiting for a policy's delay (data/pending-alerts.json for cancellation logs).
  status-schedule.mjs  Scheduled Teams status changes (data/status-schedule.json), applied between polls.
  chat-list.mjs      Chats, people and my user ID for the policy editor (data/chats.json).
  rules.mjs          Chat kind from Teams' chat ID; own-message detection.
  alerts.mjs         FCM + WebSocket delivery: preferred first, then the other, same alertId.
  gui-server.mjs     Dashboard, JSON API, phone WebSocket hub (/ws/alerts), tunnel control.
  dashboard.html     The dashboard page.
  state.mjs          Per-chat progress (data/state.json) and event log (data/events/, one file per monitor run, kept 30 days).
  monitor.mjs        Unread chats and their messages from Teams' chat service; chat list and people from Teams' cache.
  teams-messages.mjs Teams' chat records and messages as the policies see them (unread rule, mentions, files, cards).
  teams.mjs          The monitor's Teams window over CDP (start it, run read-only code in its page).
  fcm-registration.mjs  Phone's Firebase Installation ID (data/fcm-registration.json).
  teams-auth.mjs, teams-api.mjs  Teams' sign-in tokens (from its own requests) and its web services.
  agent/             Agent mode: runner.mjs (sessions, fallback, timers, stuck detection), harness-claude.mjs (the SDK),
                     tools.mjs (the agent's tools), teams-ops.mjs and teams-cache.mjs (Teams reads and writes), format.mjs
                     (message format and send checks), catalog.mjs (permission sets), home.mjs (instructions, memory, git),
                     timers.mjs, requests.mjs (approvals and questions), transcript.mjs, prompt.mjs, gui-routes.mjs.
  gui-supervisor.mjs, supervisor-status.mjs, process-diagnostics.mjs  GUI supervision.
scripts/windows/TeamsMonitorTray.cs  Native tray app.
android-app/                         Android companion app (TM).
```

- Each poll asks Teams' chat service for the chats updated since the last poll, and reads only messages I haven't read (in any Teams) and the monitor hasn't handled yet. A message I read before the poll never alerts. Nothing is clicked or marked read: chats stay unread for me.
- One-on-one, group and meeting chats and team channels are watched; the self-chat and Teams' own feeds are not. Channels are the ones Teams follows for you (a team's channels you never joined have no read state, and Teams doesn't notify for them either). The policies see every message; `is_meeting` and `is_channel` tell those apart, so `!is_channel` keeps a policy to chats. Calls, recordings and member changes are not messages; a workflow or bot card is read as its text.
- Only messages that arrive after the monitor starts can alert; the unread backlog at startup is skipped, not replayed.
- My own messages never alert, including in my self-chat. Teams doesn't mark a chat unread for my own messages, so the self-chat can't be used for testing: use **Send test alert** on the dashboard.
- A chat that can't be read (Teams refuses, for example a meeting chat I'm not on the roster of) is logged once and tried again on the next polls, for about 10 minutes.
- Delivery: one attempt on the preferred transport, then one on the other. No retries, backoff or saved failover state. With FCM preferred, the phone keeps its WebSocket closed, so the WebSocket backup only helps if the phone happens to be connected.
- Monitor down: if the monitor crashes or stops polling (not a deliberate stop) for `alerts.monitorDownMinutes` (dashboard Setup tab, default 5), the dashboard process sends the phone a `monitor_down` event, and `monitor_recovered` when it runs again. The phone alarms per its failure settings. A PC that is off or offline sends nothing.

## The monitor's Teams window

The monitor uses its own Teams: Teams on the web in a Chrome window with its own profile (`data/teams-browser`) and debug port (`teams.debugPort` in the config, default 9240). It starts the window when it isn't running, and the window stays open when the monitor stops. Your Teams desktop app is never touched, so you keep using it normally. Sign in once in that window; the sign-in persists in its profile. Its sound is muted, and Chrome's policy here blocks its notifications, so calls and messages ring only in your own Teams. It can stay minimized: the monitor only takes its sign-in from it and reads Teams' cache in it, and never marks anything read. Verify: `Invoke-RestMethod http://127.0.0.1:9240/json/version`.

## Android app

The phone app is **TM**. Download the [latest APK](https://github.com/GuyMichaely/teams-monitor/releases/download/android-latest/teams-monitor.apk) (or open `/app-debug.apk` on the dashboard host: a page with install steps that starts the download right away). The GitHub Action builds and publishes it on Android changes pushed to `main`. Opening the app syncs it with the PC, which then sends alerts to it. See `android-app/README.md`.

## Tests

```powershell
bun run test                 # every scripts/smoke-*.mjs, each in its own process
bun run test rules poll      # only matching files
```

Smoke tests import `scripts/smoke-env.mjs` first, which gives them a private temporary home; they never touch the real `config/` or `data/`. `smoke-desktop` runs the installed `data/desktop/TM.exe --self-test` (or `DESKTOP_TEST_EXE`).

## Safety notes

- `config/config.yaml`, `.env`, Firebase credentials and `data/` are gitignored.
- In policies mode the monitor never sends Teams messages and never marks anything read; its only Teams action is setting your status from the status schedule. In agent mode the agent can send and change messages through Teams' web services, within its permission set; nothing ever types into Teams.
- Agent mode keeps Teams' sign-in tokens in `data/teams-tokens.json` and the agent's Claude token in `.env` (both gitignored). The agent runs with none of my own Claude settings, plugins or connectors, and without my other secrets in its environment.
- Teams' chat service, presence service and local cache are undocumented and can change when Microsoft updates Teams.
