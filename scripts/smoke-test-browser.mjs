import "./smoke-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyRequest } from "../src/teams-auth.mjs";

// With TEAMS_CDP_PORT set (the test tenant's isolated browser), a missing Teams page is an
// error: the Teams desktop app must never be killed or relaunched.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const child = spawnSync(process.execPath, ["-e", `
  const { ensureTeams, DEFAULT_PORT } = await import(${JSON.stringify(join(root, "src", "teams.mjs").replace(/\\/g, "/"))});
  if (DEFAULT_PORT !== 1) throw new Error("port " + DEFAULT_PORT);
  try { await ensureTeams(); console.log("no error"); } catch (error) { console.log(error.message); }
`], { env: { ...process.env, TEAMS_CDP_PORT: "1" }, encoding: "utf8", timeout: 20000 });
assert.match(child.stdout, /No Teams page in the test browser on port 1/, child.stderr);

// Teams on the web may use teams.cloud.microsoft; its requests count like the desktop app's.
assert.deepEqual(classifyRequest("https://teams.cloud.microsoft/api/chatsvc/amer/v1/users/ME/conversations"),
  { service: "chatsvc", base: "https://teams.cloud.microsoft/api/chatsvc/amer" });
assert.equal(classifyRequest("https://teams.cloud.microsoft.evil.example/api/chatsvc/amer/v1/x"), null);

console.log("smoke-test-browser: ok");
