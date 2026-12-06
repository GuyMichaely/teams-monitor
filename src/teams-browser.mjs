// The monitor's own Teams: Teams on the web in a Chrome window with its own profile
// (data/teams-browser) and debug port (config teams.debugPort), separate from the Teams
// desktop app, which the user keeps using normally (user decision, December 6, 2026).
// The test tenant runs the same way from its own home folder.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, DATA_DIR } from './local-paths.mjs';
import { parseConfigYaml } from './config-format.mjs';

export const PROFILE_DIR = join(DATA_DIR, 'teams-browser');
export const DEFAULT_DEBUG_PORT = 9240;
export const TEAMS_URL = 'https://teams.cloud.microsoft/';

/** The debug port from config (read each time, so a saved change applies on the next launch). */
export function teamsPort() {
  try {
    const port = parseConfigYaml(readFileSync(CONFIG_FILE, 'utf8')).teams?.debugPort;
    return Number.isInteger(port) ? port : DEFAULT_DEBUG_PORT;
  } catch { return DEFAULT_DEBUG_PORT; }
}

export function chromePath() {
  const candidates = [process.env.CHROME_EXE,
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')].filter(Boolean);
  const found = candidates.find(path => existsSync(path));
  if (!found) throw new Error('Chrome was not found; install it or set CHROME_EXE');
  return found;
}

export function browserArgs(port, profileDir = PROFILE_DIR) {
  return [
    `--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`, '--remote-allow-origins=http://127.0.0.1',
    '--no-first-run', '--no-default-browser-check',
    // Calls and notification sounds belong to the user's own Teams, not this window.
    '--mute-audio',
    // Teams keeps working while this window is minimized or covered.
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    TEAMS_URL,
  ];
}

/** Start the window. Through cmd's start, so stopping the monitor (a process-tree kill) leaves it open. */
export function launchBrowser(port) {
  const args = browserArgs(port).map(arg => `"${arg}"`).join(' ');
  spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${chromePath()}" ${args}`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
}

/** Open Teams in a new tab of a running window that has none. */
export async function openTeamsTab(port) {
  await fetch(`http://127.0.0.1:${port}/json/new?${TEAMS_URL}`, { method: 'PUT', signal: AbortSignal.timeout(3000) });
}
