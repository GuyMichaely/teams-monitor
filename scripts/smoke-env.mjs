import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Import before any application module: tests get a private home and never
// touch the real config, registration or data/ files.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "teams-monitor-smoke-"));
process.env.TEAMS_MONITOR_HOME = home;
for (const dir of ["data", "config"]) mkdirSync(join(home, dir));
copyFileSync(join(root, "config", "config.example.yaml"), join(home, "config", "config.yaml"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
