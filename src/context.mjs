// Loads and saves config/config.yaml (gitignored), created from the tracked example on first run.

import { copyFile, readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { randomUUID } from 'node:crypto';
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseConfigYaml, configYaml } from './config-format.mjs';
import { CONFIG_FILE, ROOT } from "./local-paths.mjs";
import { validatePolicies } from './policies.mjs';
import { validateAgent } from './agent/settings.mjs';

const CONFIG_EXAMPLE_FILE = join(ROOT, "config", "config.example.yaml");

function validate(config) {
  const transport = config.alerts?.transport;
  if (transport !== undefined && !['fcm', 'websocket'].includes(transport)) throw new Error('alerts.transport must be fcm or websocket');
  const names = config.alerts?.mentionNames;
  if (names !== undefined && (!Array.isArray(names) || !names.every(name => typeof name === 'string')))
    throw new Error('alerts.mentionNames must be a list of names');
  if (config.alerts?.policies !== undefined) validatePolicies(config.alerts.policies);
  const port = config.teams?.debugPort;
  if (port !== undefined && !(Number.isInteger(port) && port > 1024 && port < 65536)) throw new Error('teams.debugPort must be a port number above 1024');
  validateAgent(config.agent);
}

export async function loadConfig() {
  if (!existsSync(CONFIG_FILE)) {
    await mkdir(dirname(CONFIG_FILE), { recursive: true });
    await copyFile(CONFIG_EXAMPLE_FILE, CONFIG_FILE);
  }
  const config = parseConfigYaml(await readFile(CONFIG_FILE, "utf8"));
  validate(config);
  return config;
}

export async function saveConfig(config) {
  validate(config);
  const temporary = CONFIG_FILE + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, configYaml(config));
  await rename(temporary, CONFIG_FILE);
}
