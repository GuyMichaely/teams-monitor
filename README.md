# TM

Personal Microsoft Teams monitor (MVP). It reads the new Teams desktop client (WebView2) over the Chrome DevTools Protocol, and alerts an Android phone when a new message matches one of my **alert policies**. Until I save my own, the defaults alert on:

- a **DM** (a one-on-one chat, recognised by Teams' own chat ID ending in `@unq.gbl.spaces`),
- a real Teams **@mention** of one of my names (`alerts.mentionNames`), or
- the word **"guy"** (any case, whole word: not "guys").

Everything it sees and does is logged and shown on a small web dashboard, where the policies are edited too.

The previous agentic system (LLM policy, scheduling, presence, Cloudflare Worker, health watchdogs) is preserved at the git tag `archive/agentic-2026-11-10`; stable `main` at that time is tagged `archive/main-2026-11-10`.

## Requirements

- Windows with the new Teams desktop client (`ms-teams.exe`).
- Bun 1.4+. No npm dependencies.
- An existing Cloudflare Tunnel named `teams-gui` for the phone's WebSocket and remote dashboard.
- `.env` with `GUI_TOKEN` (dashboard/API/WebSocket auth).
- For FCM: `config/fcm-service-account.json` (Firebase service account).

## Config

`config/config.yaml` is gitignored and created from `config/config.example.yaml` on first run:

```yaml
pollIntervalMs: 15000
gui: { port: 8090, host: 127.0.0.1, authTokenEnv: GUI_TOKEN }
alerts:
  transport: fcm            # preferred; the other transport is tried if it fails
  fcm: { serviceAccountFile: config/fcm-service-account.json }
  mentionNames: [Guy Michaely, Guy]   # my Teams display names
```

`mentionNames` is used to skip my own messages and to match @mentions. Unknown keys from older configs are ignored. The dashboard can change the preferred transport and the poll interval, and edit the alert policies.

## Alert policies

`alerts.policies` is a list; the dashboard's **Alert policies** panel edits it. Each policy has a name, a delay in seconds and a condition built from:

- chat conditions: any message, chat is a DM, chat is a group chat, chat is one of a picked list;
- text conditions: mentions me, contains a word or phrase (whole words, any case), matches a regex (any case);
- **and**, **or**, **not**, and **xor** (exactly one of its conditions is true).

```yaml
alerts:
  policies:
    - id: release
      name: Release chatter, later
      delaySeconds: 300
      when:
        type: and
        of:
          - { type: chats, chats: [{ id: "19:…@thread.v2", name: Release Team }] }
          - { type: not, of: [{ type: contains, value: no action needed }] }
```

A message alerts when **any** enabled policy matches it: once, after the **shortest** delay among the matching policies. There is no priority between policies; exceptions go inside a condition with **not**. A delayed alert is sent when due even if I read the message meanwhile; stopping the monitor cancels alerts that aren't due yet (logged, never resent). My own messages never alert, whatever the policies say.

Picked chats are stored by Teams' chat ID, so renamed group chats keep matching. The picker uses `data/chats.json`, the full Teams chat list in Teams' order (most recent first): the monitor loads it on its first run and when **Reload chat list** is clicked on the dashboard's **Setup** tab, and moves chats it sees unread while polling to the top. Polling waits while the list loads; a reload can be cancelled, keeping the old list. **Try a message** updates as you type and shows which policies a sample message would match, including an unsaved edit.

## Running

Normal startup is the tray app: the **TM — MVP** desktop shortcut for this folder (or `bun run desktop`). It starts the supervised GUI, the monitor and the tunnel. Build/rebuild it with `bun run desktop:install` (quit the tray first). From a terminal, `bun run system:start | system:stop | system:restart | system:status | system:quit` control the installed tray.

Without the tray:

```powershell
bun run gui        # supervised dashboard + phone WebSocket hub
bun run start      # monitor loop (or the dashboard's Start button)
```

CLI helpers: `bun src/cli.mjs chats | unread | readchat "Name" | read [n] | stop`.

## How it works

```text
src/
  orchestrator.mjs   Poll loop: unread chats → read → policies → alert (now or delayed) → mark read → log.
  policies.mjs       Alert policies: validation, evaluation, defaults.
  delayed-alerts.mjs Alerts waiting for a policy's delay (data/pending-alerts.json for cancellation logs).
  chat-list.mjs      The full Teams chat list for the policy chat picker (data/chats.json).
  rules.mjs          Chat kind from Teams' chat ID; own-message detection.
  alerts.mjs         FCM + WebSocket delivery: preferred first, then the other, same alertId.
  gui-server.mjs     Dashboard, JSON API, phone WebSocket hub (/ws/alerts), tunnel control.
  dashboard.html     The dashboard page.
  state.mjs          Seen-message state (data/state.json) and event log (data/events.yaml).
  teams.mjs, monitor.mjs, teams-read-state.mjs   Teams CDP access.
  fcm-registration.mjs  Phone's Firebase Installation ID (data/fcm-registration.json).
  gui-supervisor.mjs, supervisor-status.mjs, process-diagnostics.mjs  GUI supervision.
scripts/windows/TeamsMonitorTray.cs  Native tray app.
android-app/                         Android companion (unchanged in the MVP).
```

- Only messages that arrive after the monitor starts can alert; the unread backlog at startup is marked seen, not replayed.
- Each chat is explicitly marked read after its messages are captured (opening a chat does not reliably do this).
- My own messages never alert, including in my self-chat. Teams doesn't mark a chat unread for my own messages, so the self-chat can't be used for testing: use **Send test alert** on the dashboard. When someone else's message makes a chat unread, the monitor reads its recent tail, which can include my messages, so they are excluded explicitly.
- Delivery: one attempt on the preferred transport, then one on the other. No retries, backoff or saved failover state. With FCM preferred, the phone keeps its WebSocket closed, so the WebSocket backup only helps if the phone happens to be connected.

## Teams CDP setup

The monitor restarts Teams with the WebView2 remote-debugging argument if it isn't reachable on port 9222. Manual launch: `.\scripts\launch-teams.ps1`. Verify: `Invoke-RestMethod http://localhost:9222/json/version`.

## Android app

Download the [latest APK](https://github.com/GuyMichaely/teams-monitor/releases/download/android-latest/teams-monitor.apk) (also redirected from `/app-debug.apk` on the dashboard host). The GitHub Action builds and publishes it on Android changes pushed to `main`. See `android-app/README.md`.

## Tests

```powershell
bun run test                 # every scripts/smoke-*.mjs, each in its own process
bun run test rules poll      # only matching files
```

Smoke tests import `scripts/smoke-env.mjs` first, which gives them a private temporary home; they never touch the real `config/` or `data/`. `smoke-desktop` runs the installed `data/desktop/TM.exe --self-test` (or `DESKTOP_TEST_EXE`).

## Safety notes

- `config/config.yaml`, `.env`, Firebase credentials and `data/` are gitignored.
- The monitor never sends Teams messages; its only Teams actions are opening chats and "Mark as read".
- Teams DOM selectors can break when Microsoft updates the client.
