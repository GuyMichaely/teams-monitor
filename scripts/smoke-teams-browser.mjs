import "./smoke-env.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE, DATA_DIR } from "../src/local-paths.mjs";
import { browserArgs, DEFAULT_DEBUG_PORT, PROFILE_DIR, teamsPort } from "../src/teams-browser.mjs";
import { classifyRequest } from "../src/teams-auth.mjs";
import { loadConfig, saveConfig } from "../src/context.mjs";

// The monitor's Teams window: its own Chrome profile in this home's data folder, and the
// debug port from config, so the live install and the test tenant run the same way from different homes.
assert.equal(PROFILE_DIR, join(DATA_DIR, "teams-browser"));
assert.equal(teamsPort(), DEFAULT_DEBUG_PORT);
const config = await loadConfig();
await saveConfig({ ...config, teams: { debugPort: 9333 } });
assert.equal(teamsPort(), 9333);
await assert.rejects(saveConfig({ ...config, teams: { debugPort: 80 } }), /teams.debugPort/);
writeFileSync(CONFIG_FILE, readFileSync(CONFIG_FILE, "utf8").replace("9333", "not a port"));
assert.equal(teamsPort(), DEFAULT_DEBUG_PORT, "an unreadable port falls back to the default");

const args = browserArgs(9333);
assert(args.includes(`--user-data-dir=${PROFILE_DIR}`));
assert(args.includes("--remote-debugging-port=9333"));
assert(args.includes("--mute-audio"), "calls ring only in the user's own Teams");
assert.equal(args.at(-1), "https://teams.cloud.microsoft/");

// Teams on the web calls teams.cloud.microsoft; requests there count like teams.microsoft.com.
assert.deepEqual(classifyRequest("https://teams.cloud.microsoft/api/chatsvc/amer/v1/users/ME/conversations"),
  { service: "chatsvc", base: "https://teams.cloud.microsoft/api/chatsvc/amer" });
assert.equal(classifyRequest("https://teams.cloud.microsoft.evil.example/api/chatsvc/amer/v1/x"), null);

console.log("smoke-teams-browser: ok");
