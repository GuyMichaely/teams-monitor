# TM

Personal Microsoft Teams monitor (MVP). It reads the new Teams desktop client (WebView2) over the Chrome DevTools Protocol, and alerts an Android phone when a new message is:

- a **DM** (a one-on-one chat, recognised by Teams' own chat ID ending in `@unq.gbl.spaces`),
- a real Teams **@mention** of one of my names (`alerts.mentionNames`), or
- contains the word **"guy"** (any case, whole word: not "guys").

Everything it sees and does is logged and shown on a small web dashboard.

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

`mentionNames` is used to skip my own messages and to match @mentions. Unknown keys from older configs are ignored. The dashboard can change the preferred transport and the poll interval.

## Running

Normal startup is the tray app: the **TM — Agentic** desktop shortcut for this folder (or `bun run desktop`). It starts the supervised GUI, the monitor and the tunnel. Build/rebuild it with `bun run desktop:install` (quit the tray first). From a terminal, `bun run system:start | system:stop | system:restart | system:status | system:quit` control the installed tray.

Without the tray:

```powershell
bun run gui        # supervised dashboard + phone WebSocket hub
bun run start      # monitor loop (or the dashboard's Start button)
```

CLI helpers: `bun src/cli.mjs chats | unread | readchat "Name" | read [n] | stop`.

## How it works

```text
src/
  orchestrator.mjs   Poll loop: unread chats → read → rules → alert → mark read → log.
  rules.mjs          The hardcoded alert rule (DM / mention / "guy").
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
- My own messages never alert, except in my self-chat, which is the manual test harness: type "guy" there to test end to end.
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
