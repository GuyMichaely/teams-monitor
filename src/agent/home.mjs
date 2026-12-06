// The agent's home folder: INSTRUCTIONS.md (the user's, read-only for the agent) and
// MEMORY.md (the agent's, edited freely). It is a git repository: each work session's
// changes become one commit, and so does each edit or restore from the dashboard
// (user, round 1). Commits made during a dry run say so, which is how a dry run's
// memory changes are undone: restore the version before them (round 4).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_DIR, HOME_FILES, INSTRUCTIONS, MEMORY } from './paths.mjs';

const STARTERS = {
  [INSTRUCTIONS]: `# Instructions

Write here how the agent should handle your Teams messages while you are away:
what deserves an alarm, what a notification, who matters, what it may answer for you.
The agent reads this at the start of every work session and can't change it.
`,
  [MEMORY]: `# Memory

`,
};

const AGENT = ['-c', 'user.name=Agent', '-c', 'user.email=agent@teams-monitor.local'];
const USER = ['-c', 'user.name=You', '-c', 'user.email=you@teams-monitor.local'];

// The home folder lies inside this project's own repository (under the ignored data/),
// so every call names the home repository explicitly: a missing .git must never let a
// command such as `add -A` fall through to the project.
function git(args, { dir = HOME_DIR, init = false } = {}) {
  const repo = init ? [] : ['--git-dir', join(dir, '.git'), '--work-tree', dir];
  if (!init && !existsSync(join(dir, '.git'))) return { ok: false, out: '', err: 'no repository' };
  let result;
  try {
    result = Bun.spawnSync(['git', ...repo, '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  } catch (error) { return { ok: false, out: '', err: String(error.message || error) }; }
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() };
}

/** Create the home folder, its files and its repository if missing. Safe to call often. */
export function ensureHome(dir = HOME_DIR) {
  mkdirSync(dir, { recursive: true });
  for (const name of HOME_FILES) if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), STARTERS[name]);
  if (!existsSync(join(dir, '.git'))) {
    if (git(['init', '-q', dir], { dir, init: true }).ok && existsSync(join(dir, '.git'))) {
      git(['add', '-A'], { dir });
      git([...USER, 'commit', '-q', '-m', 'Started the agent home folder'], { dir });
    }
  }
  return dir;
}

export function readHomeFile(name, dir = HOME_DIR) {
  if (!HOME_FILES.includes(name)) throw new Error(`unknown file ${name}`);
  ensureHome(dir);
  return readFileSync(join(dir, name), 'utf8');
}

function commitAll(identity, message, dir) {
  git(['add', '-A'], { dir });
  if (git(['diff', '--cached', '--quiet'], { dir }).ok) return null; // nothing changed
  const result = git([...identity, 'commit', '-q', '-m', message], { dir });
  if (!result.ok) return null;
  return git(['rev-parse', 'HEAD'], { dir }).out.trim() || null;
}

/** Save a file from the dashboard. It overwrites even if the agent changed it meanwhile (user, round 4). */
export function writeHomeFile(name, text, dir = HOME_DIR) {
  if (!HOME_FILES.includes(name)) throw new Error(`unknown file ${name}`);
  if (typeof text !== 'string' || text.length > 1_000_000) throw new Error('the text must be under 1 MB');
  ensureHome(dir);
  const path = join(dir, name), temporary = path + '.tmp';
  writeFileSync(temporary, text);
  renameSync(temporary, path);
  return commitAll(USER, `Edited ${name}`, dir);
}

/** Commit whatever a work session changed (memory, notes) as one commit. */
export function commitSession({ sessionId, dryRun = false, summary = '' } = {}, dir = HOME_DIR) {
  ensureHome(dir);
  const first = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return commitAll(AGENT, `${dryRun ? '[dry run] ' : ''}Work session ${sessionId || ''}`.trim() + (first ? `\n\n${first}` : ''), dir);
}

/** Versions of a file, newest first: [{ rev, at, by, subject, dryRun }]. */
export function history(name, { limit = 50 } = {}, dir = HOME_DIR) {
  if (!HOME_FILES.includes(name)) throw new Error(`unknown file ${name}`);
  ensureHome(dir);
  const result = git(['log', `-n${Math.min(Math.max(limit, 1), 500)}`, '--format=%H%x1f%aI%x1f%an%x1f%s', '--', name], { dir });
  if (!result.ok) return [];
  return result.out.split('\n').filter(Boolean).map(line => {
    const [rev, at, by, subject] = line.split('\x1f');
    return { rev, at, by, subject, dryRun: subject.startsWith('[dry run]') };
  });
}

const REV = /^[0-9a-f]{7,40}$/i;

/** The change a version made to a file, as a unified diff. */
export function diff(rev, name, dir = HOME_DIR) {
  if (!REV.test(rev || '')) throw new Error('invalid version');
  if (!HOME_FILES.includes(name)) throw new Error(`unknown file ${name}`);
  const result = git(['show', '--format=', '--no-color', rev, '--', name], { dir });
  if (!result.ok) throw new Error('version not found');
  return result.out;
}

/** Put a file back to how it was at a version, as a new commit. */
export function restore(rev, name, dir = HOME_DIR) {
  if (!REV.test(rev || '')) throw new Error('invalid version');
  if (!HOME_FILES.includes(name)) throw new Error(`unknown file ${name}`);
  const content = git(['show', `${rev}:${name}`], { dir });
  if (!content.ok) throw new Error('that version has no such file');
  const path = join(dir, name), temporary = path + '.tmp';
  writeFileSync(temporary, content.out);
  renameSync(temporary, path);
  return commitAll(USER, `Restored ${name} to version ${rev.slice(0, 7)}`, dir);
}
