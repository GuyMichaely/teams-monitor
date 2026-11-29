# TM — Android companion app

Personal-use, sideloaded Android app for the Teams monitoring system in this repo.

## Two apps: prod and MVP

The `stream` product flavor builds two apps that install side by side:

| Flavor | Package | Name / icon | Built from | Release |
| --- | --- | --- | --- | --- |
| `prod` | `com.guymichaely.teamsmonitor` | TM, blue | `main` | `android-latest` / `teams-monitor.apk` |
| `mvp` | `com.guymichaely.teamsmonitor.mvp` | TM MVP, orange | `mvp` | `android-mvp-latest` / `teams-monitor-mvp.apk` |

Both use the same server address and neither checks which PC stack it is talking to; only one stack runs at a time. When switching stacks, press **Kill** on the other app's main screen, then open the matching app (press **Start** there if it was killed): its sync posts its FCM registration to the running PC. Kill is entirely inside the app, with no protocol change and no setting of its own: it switches off the app's FCM receiver (so an FCM message cannot even start the process; it is lost, which is fine because the other app is the active one), cancels the background work, stops the WebSocket service and ends the process. Android keeps the receiver switched off, and that is the killed state. Opening a killed app shows a Killed banner and does not sync, so looking at it does not take FCM away from the other app; **Start** switches FCM back on and syncs. Prod's TM has the same Kill and Start; Android's Force stop also works.

## What it does

The main screen shows the delivery status line, server, last sync with the PC and the last alert; three toggle buttons (Alarm active, Alarm while screen on, Show notification, the same settings as in Settings); **Open dashboard in Chrome** (Chrome keeps its own dashboard sign-in; the app never puts the token in a URL); **Test alarm**; **Kill**; and **Events** (alerts, alarms and failures, newest first). **Settings** and **Diagnostics** are in the top bar.

The server has two alert-delivery capabilities: WebSocket and Firebase Cloud Messaging (FCM). `alerts.transport` selects the **preferred** transport, not an exclusive mode. The alternate path can be used for an individual failed alert or as a temporary fallback after repeated preferred-path failures.

For either path, configure the server/control connection:

```text
Default server URL: https://teams-monitor.guymichaely.com
Default access token: h
```

These defaults apply when no settings are saved; existing saved settings remain in place. Both fields can be edited. The access token must match GUI_TOKEN on the laptop. A hostname entered without a scheme is normalized to HTTPS, including addresses saved by older versions. Invalid URLs show a field error before saving. Plain HTTP is intentionally unsupported.

The app converts the HTTPS URL to the WSS alert endpoint when WebSocket is wanted and supplies the token as the WebSocket access token.

Alerts can show a notification and/or play the alarm stream. Do Not Disturb bypass requires notification-policy access. There is deliberately no boot receiver; after reboot, open the app once.

## Delivery and recovery behavior

### FCM

FCM uses Firebase Installation IDs (FIDs), not the deprecated registration-token lifecycle, for new registrations:

- the manifest opts into FID-based FCM registration;
- `FirebaseMessagingService.onRegistered(...)` persists the latest FID immediately;
- Firebase auto-init owns routine FCM registration freshness;
- `FirebaseMessaging.register()` is used only as an explicit recovery action;
- the FID is uploaded to the PC and, when configured, mirrored to the optional control Worker;
- failed phone→PC registration uploads are retried durably with WorkManager.

The PC stores the current registration in gitignored `data/fcm-registration.json`. Each registration has a generation number so a delayed success/failure from an obsolete FID cannot change the health of a newer registration. The old `data/fcm-device-token.txt` path exists only for migration compatibility.

Normal FCM alert delivery goes directly from the orchestrator to Google FCM, so the GUI/tunnel do not need to be running once the PC has a usable FID.

When FCM is degraded or in fallback, the PC periodically sends a silent recovery control message. One successful send against the current registration generation restores FCM primary and releases temporary WebSocket. If an older FID's in-flight result arrives after a new FID has been stored, that result is ignored.

### WebSocket fallback

The foreground `AlertService` maintains `/ws/alerts` whenever WebSocket is the preferred transport or recovery state asks for it. With FCM primary, WebSocket can remain off normally and start temporarily when FCM is degraded.

The existing WebSocket behavior remains:

- OkHttp ping every 30 seconds;
- exponential reconnect delay capped at 60 seconds;
- `START_STICKY` foreground service;
- no boot receiver.

Android background-start restrictions can prevent an immediate foreground-service start in some circumstances; recovery state remains persisted and is retried through later control/app activity rather than breaking FCM registration recovery.

### Duplicate protection

Every server alert has an `alertId`. The app retains recent IDs and suppresses duplicate alarm/notification delivery across FCM and WebSocket. Transport-control metadata is applied before duplicate suppression, so a successful FCM recovery copy can tell Android to stop temporary WebSocket without ringing twice.

## Sync with the PC

The sync is a POST to the PC's `/api/control/sync`: it tells the PC this app's FID, so FCM alerts come to this app, and applies the PC's delivery settings (preferred transport, fallback, whether to keep the WebSocket open). It runs when the main screen opens, on Start, when the server address or token changes, when the WebSocket connects, and on the PC's FCM `sync_policy` push after a delivery setting changes. There is no background schedule: the 15-minute WorkManager sync and the Cloudflare Worker mirror and health-incident code were removed (user decision, November 28, 2026). After updating from an older build, press **Kill** and then **Start** once: Kill cancels the old 15-minute job, whose class no longer exists.

## Failures

A failure is anything that means this phone may stop getting alerts (user decision, November 28, 2026):

- the alarm can't play for an alert (this one only notifies: an alarm can't announce its own failure);
- TM crashed (a notification right away; the alarm plays the next time the app starts, because the crashing process can't);
- FCM registration failed (each failed attempt, including retries);
- no delivery path: the WebSocket has been down for the grace period (Settings, default 5 minutes) while FCM isn't ready, once per outage;
- the PC reports the monitor down (`kind: event`, `event: monitor_down`, sent by the dashboard process after the delay in the dashboard's Setup tab; `monitor_recovered` follows and is listed without an alarm).

Each failure appears in Events and, per Settings, notifies and/or alarms. The failure alarm has its own switch, uses the alert volume and duration, and never replaces a Teams alert's alarm. A PC that is off, asleep or offline sends nothing, so that case is not covered.

## Events and Diagnostics

**Events** on the main screen is the readable view of the log: alerts (author · chat, never message text), notifications not shown and why, alarms played, stopped and not played and why, failures in red, and Kill/Start. The Settings volume preview is left out.

**Diagnostics** (top bar) is for an agent debugging delivery. The log lives in app-private `files/logs/`, one file per UTC day (`yyyy-MM-dd.log`, lines `timestamp | event | details`), kept 30 days like the PC's run logs, and 10 MB in total (oldest days go first; a single runaway day keeps its newest half). It records service and WebSocket lifecycle, FID registration and sync, control sync, Kill/Start, every FCM receipt (alert ID, message ID, original/delivered priority, FCM sent time vs receipt, PC send time, network/screen/idle/battery state), dispatch, notification and alarm decisions with reasons, failures, and crashes with their stack trace. Message text is never logged, only lengths, the alert title (author · chat) and the `alertId`, which matches the PC's event log. Tokens are redacted.

- **Copy** puts a report on the clipboard: app and device state plus the last 24 hours (at most 200,000 characters, newest kept).
- **Export** shares the same report with all retained days as a `.txt` file (Android's share sheet; the target gets read access to that file only).
- **Clear log** deletes every log file after a confirmation (this empties Events too).

The report header has the package and version, device and Android version, Kill state, server and transport state, FID and sync times, network, battery optimization, background restriction and standby bucket, notification permission, channels and DND state, the alert settings, and Android's record of recent process exits (low memory, crash, user stop, …), which explains silent gaps. The screen shows a one-line summary (events, days, size, oldest entry).

## Settings

Switches and the volume apply immediately (releasing the volume slider plays a short preview); the server address, token and duration are saved when leaving the screen, and an invalid value is not saved.

- Connection: server address (`https://` is added; only HTTPS) and access token (with Show token).
- Alerts: Alarm active, Alarm while screen on, Show notification, Volume, Alarm duration (1 to 300 seconds). The alarm uses the phone's alarm sound.
- Failures: Notify on failure, Alarm on failure, and how long the WebSocket may be down (with FCM not ready) before it counts (1 to 120 minutes, default 5).
- Battery optimization: the button shows whether the app is unrestricted (exempt from battery optimization): it asks Android for the exemption; once granted, it opens this app's App info, because Android lets apps request the exemption but only its settings can turn it off (App info > Battery).

The main screen's **Test alarm** button uses the current alarm settings and becomes **Stop alarm** while the sound is playing.

## GitHub build and download

Open the [latest MVP APK download](https://github.com/GuyMichaely/teams-monitor/releases/download/android-mvp-latest/teams-monitor-mvp.apk) on the phone and install it, then open **TM MVP**. Configure the server address and access token shown above; leaving Settings after changing them synchronizes the phone with the PC.

The **Android APK** workflow (`.github/workflows/android-apk.yml`) runs when Android code or the workflow changes on `main` or `mvp`, and supports manual runs (`gh workflow run android-apk.yml --ref mvp`). The branch picks the flavor, release tag, APK name and Firebase secret (table above); each also uploads a workflow artifact. The MVP release is never marked as the repository's Latest. Versions use code `100000 + GITHUB_RUN_NUMBER` and name `1.0.<run number>`.

Repository Actions secrets:

- `ANDROID_DEBUG_KEYSTORE_BASE64`: base64 of the existing local debug signing key, shared by both apps. Publishing is skipped without it; do not substitute a new key for an existing installation.
- `FIREBASE_GOOGLE_SERVICES_JSON_BASE64` (prod) and `FIREBASE_GOOGLE_SERVICES_JSON_MVP_BASE64` (MVP): base64 of `app/google-services.json`. Both apps are registered in the same Firebase project, so the PC's service account sends to either; the MVP file lists both packages. Without it, the APK builds but cannot initialize Firebase/FCM.

The PC service-account private key is not needed in the APK or this workflow. The dashboard's `/app-debug.apk` is a public page with install steps that starts the download of the GitHub release APK of the stack serving it (the MVP dashboard to the MVP app), independently of local builds.

## Local build and install

Requirements are JDK 17, Android SDK 34, and Gradle 8.9 (the wrapper is checked in).

```powershell
cd android-app
.\gradlew.bat assembleMvpDebug
```

Debug output:

```text
app\build\outputs\apk\mvp\debug\app-mvp-debug.apk
```

The GUI's `/app-debug.apk` page always downloads the GitHub release, not this local output. Use USB installation below to test a local build.

To install over USB with Android platform-tools and USB debugging enabled, run from `android-app`:

```powershell
adb install -r app\build\outputs\apk\mvp\debug\app-mvp-debug.apk
```

To install the published GitHub build instead, start the GUI and tunnel, open `https://teams-monitor.guymichaely.com/app-debug.apk` on the phone, and install the downloaded APK.

**Back up `%USERPROFILE%\.android\debug.keystore`.** Updates must use the same signing key as the installed app. Keep `app/google-services.json` present before building to include Firebase configuration.

When updating an existing installation, use a version code at least as high as the installed app's code (shown in the diagnostics report). The default build uses code `1`; override it with the `appVersionCode` Gradle property, and optionally set `appVersionName`. For example, if the installed code is `100123`:

```powershell
.\gradlew.bat assembleMvpDebug -PappVersionCode=100124 -PappVersionName=1.0.local
```

## Testing

Run the Android unit tests and compile the APK from `android-app`:

```powershell
.\gradlew.bat testMvpDebugUnitTest assembleMvpDebug
```

On a phone, check Copy (clipboard contents), Export to a receiving app, Clear log, and Kill then Start. The APK publishing workflow runs the unit tests before publishing.

For WebSocket testing, run the GUI and tunnel, set the app's server URL to `https://teams-monitor.guymichaely.com`, and use the same access token as `GUI_TOKEN`.

Changing the server address or token runs a control synchronization and reconnects the WebSocket if it is wanted. The dashboard button opens the same server address in Chrome.

The phone status line shows both transports, primary first: `Alerts: WebSocket connected (primary) • FCM ready (backup)`. With backup disabled, the second transport says `off` (for alert delivery only; FCM control messages remain available). WebSocket distinguishes connected, connecting, reconnecting, disconnected, standby, and off. FCM shows readiness/recovery status, never a claimed live connection. Active backup and retrying/failed primary states use observed server health; they do not change delivery policy. A socket still closing is shown as stopping rather than falsely off. Colors supplement the text in light and dark themes. Tap the line for the last control update, last FCM receipt, and status definitions. These are last observations, not proof of current end-to-end delivery. Fallback configuration is fetched from the server, not inferred from whether a socket is open.

Dashboard delivery saves broadcast to connected WebSockets and send a silent FCM `sync_policy` wake-up. The phone fetches the current server policy rather than applying settings embedded in a potentially delayed push. FCM control remains available even when it is not selected for Teams-alert delivery. Opening the app and periodic WorkManager reconciliation also fetch policy; FCM delays or Android background restrictions can delay a switch.

FCM testing requires both Firebase configuration files:

- `android-app/app/google-services.json` — Android Firebase project configuration;
- `config/fcm-service-account.json` — PC credential used to call the FCM HTTP v1 API.

Both are intentionally untracked. Place `google-services.json` in `android-app/app/` before building locally. Without that file, the APK still builds and the WebSocket path remains available, but Firebase initialization is unavailable in that APK.

For a recovery test, force FCM into degraded/fallback state, confirm temporary WebSocket comes up, then restore FCM. One successful current-generation FCM recovery send should return the PC state to `primary_working`, and the recovery control/metadata tells Android to stop temporary WS if it receives that message.

## Do Not Disturb / battery behavior

The `alerts2` notification channel is deliberately silent; alarm audio is played through `MediaPlayer` on the alarm stream. The app requests notification-policy access so alarms can work under DND.

Use **Disable battery optimization** once after installation. OEM background-process policies can still terminate the foreground service, and there is deliberately no boot receiver.
