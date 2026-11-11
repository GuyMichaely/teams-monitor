// Runs every scripts/smoke-*.mjs in its own process. `bun run test`.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = import.meta.dir;
const only = process.argv.slice(2);
const files = readdirSync(dir).filter(name => /^smoke-.*\.mjs$/.test(name) && name !== 'smoke-env.mjs')
  .filter(name => !only.length || only.some(part => name.includes(part)));
let failed = 0;
for (const name of files) {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', join(dir, name)], { stdout: 'pipe', stderr: 'pipe' });
  const ok = child.exitCode === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log((child.stdout.toString() + child.stderr.toString()).trim().split('\n').slice(-25).join('\n'));
}
console.log(`${files.length - failed}/${files.length} passed`);
process.exit(failed ? 1 : 0);
