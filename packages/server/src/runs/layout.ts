/**
 * Where Ratchet keeps the records of agent runs, and how their names join (research 03 §1.5, §3;
 * ARCHITECTURE §6). Pure functions over names and paths; nothing here reads a file.
 */
import { join } from 'node:path'
import type { RunRole } from '@ratchet-ui/shared'

/**
 * DSH's project key for a working directory: runs of `/`, `\` and `:` become one `-`; `[A-Za-z0-9._-]` are
 * kept; anything else becomes `~` and four upper-case hex digits; a leading `-` is dropped; at most 251
 * characters. Reproduces every session directory name on this host (onboarding check, 147 of 147).
 */
export function dshProjectKey(cwd: string): string {
  return cwd
    .replace(/[/\\:]+/g, '-')
    .replace(
      /[^A-Za-z0-9._-]/gu,
      (char) => `~${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`,
    )
    .replace(/^-+/, '')
    .slice(0, 251)
}

/** The log of a DSH session in a session store (`$DSH_HOME/sessions`): `--<key>--/<sessionId>/session.v4.jsonl.zstd`. */
export function dshSessionLog(sessionStore: string, cwd: string, sessionId: string): string {
  return join(sessionStore, `--${dshProjectKey(cwd)}--`, sessionId, 'session.v4.jsonl.zstd')
}

/** Ratchet's `RATCHET_ROLE` for each run role: the key of `config.roles` and of the time limits. */
export const RATCHET_ROLE_OF: Record<
  RunRole,
  'worker' | 'planner' | 'verifier' | 'auditor' | 'coach' | 'manager' | null
> = {
  worker: 'worker',
  probe: 'worker',
  verify: 'verifier',
  canary: 'verifier',
  'testfix-review': 'verifier',
  coach: 'coach',
  plan: 'planner',
  sizing: 'planner',
  checkreview: 'planner',
  testfix: 'planner',
  discovery: 'planner',
  audit: 'auditor',
  manager: 'manager',
  console: null,
}

/** The file stem Ratchet names a role's captures with (`<stem>.prompt.md`, `.out`, `.err`). */
export const FILE_STEM_OF: Record<RunRole, string> = {
  worker: 'worker',
  probe: 'worker',
  verify: 'verifier',
  canary: 'verifier',
  'testfix-review': 'verifier',
  coach: 'coach',
  plan: 'planner',
  sizing: 'planner',
  checkreview: 'planner',
  testfix: 'planner',
  discovery: 'planner',
  audit: 'auditor',
  manager: 'manager',
  console: 'console',
}

/** Project-level record directories and the role of the run inside each. */
export const RECORD_DIRS = [
  { dir: 'plans', role: 'plan', purpose: 'plan' },
  { dir: 'manager', role: 'manager', purpose: 'manager' },
  { dir: 'audits', role: 'audit', purpose: 'audit' },
] as const satisfies readonly { dir: string; role: RunRole; purpose: string }[]

/** The halves of a verifier canary run (`canary/<n>/<variant>/`). */
export const CANARY_VARIANTS = ['defect', 'correct'] as const
