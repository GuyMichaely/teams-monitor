// Where the agent keeps its data, all under the gitignored data/agent/.
import { join } from 'node:path';
import { DATA_DIR } from '../local-paths.mjs';

export const AGENT_DIR = join(DATA_DIR, 'agent');
export const HOME_DIR = join(AGENT_DIR, 'home');              // the agent's cwd: INSTRUCTIONS.md, MEMORY.md, a git repository
export const CLAUDE_CONFIG_DIR = join(AGENT_DIR, 'claude-config'); // the harness's own settings, sessions and login
export const SESSIONS_DIR = join(AGENT_DIR, 'sessions');      // one transcript per work session
export const REQUESTS_DIR = join(AGENT_DIR, 'requests');      // approvals and questions waiting for the dashboard
export const TIMERS_FILE = join(AGENT_DIR, 'timers.json');
export const TIMER_CANCELS_DIR = join(AGENT_DIR, 'timer-cancels');
export const HANDOVER_FILE = join(AGENT_DIR, 'handover.json');
export const STATUS_FILE = join(AGENT_DIR, 'status.json');

export const INSTRUCTIONS = 'INSTRUCTIONS.md';
export const MEMORY = 'MEMORY.md';
export const HOME_FILES = [INSTRUCTIONS, MEMORY];
