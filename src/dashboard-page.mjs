import { readFileSync } from "node:fs";

// Kept as a plain HTML file so the page can be edited without escaping.
export const DASHBOARD_PAGE = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");

// The phone app, released from main.
export const APK_RELEASE_URL = "https://github.com/GuyMichaely/teams-monitor/releases/download/android-latest/teams-monitor.apk";

/** Public page at /app-debug.apk: install steps, and it starts the download itself. */
export const DOWNLOAD_PAGE = readFileSync(new URL("./download.html", import.meta.url), "utf8")
  .replaceAll("{{APK_URL}}", APK_RELEASE_URL);
