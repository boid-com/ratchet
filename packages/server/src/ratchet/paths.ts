/**
 * Where things live in a Ratchet project, mirroring Ratchet's `paths.mjs` and `timer.mjs` (release da327fb).
 * Pure functions: they compute paths and create nothing. Ids are checked before they become path segments.
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

export const STATE_DIR_NAME = '.ratchet'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The project id (RULINGS 7): Ratchet's own timer slug, `<basename(repo)>-<8 hex of sha256(repo \0 stateDir)>`,
 * with the basename reduced to letters, digits, `_` and `-` (`timer.mjs` timerSlug). Pass real paths.
 */
export function projectId(repo: string, stateDir: string): string {
  const name =
    basename(repo)
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project'
  return `${name}-${sha256(`${repo}\0${stateDir}`).slice(0, 8)}`
}

/** The user cache directory: `$XDG_CACHE_HOME` when absolute, else `~/Library/Caches` on macOS, else `~/.cache`. */
export function cacheHome(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const xdg = env.XDG_CACHE_HOME
  if (typeof xdg === 'string' && xdg !== '' && isAbsolute(xdg)) return resolve(xdg)
  const home = env.HOME ? env.HOME : homedir()
  return platform === 'darwin' ? join(home, 'Library', 'Caches') : join(home, '.cache')
}

/** The work root: `worktreeRoot` when configured, else `<cache>/ratchet/<basename>-<8 hex of sha256(repo)>`. */
export function workRootOf(repo: string, configured: string | null | undefined, cache: string = cacheHome()): string {
  if (typeof configured === 'string' && configured !== '') return resolve(repo, configured)
  return join(cache, 'ratchet', `${basename(repo)}-${sha256(repo).slice(0, 8)}`)
}

/** Task ids (`ledger.mjs` isTaskId, generous on length as `paths.mjs` is). */
export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Escalation ids. */
export const QUESTION_ID = /^E\d{4,}$/
/** Numbered record directories. */
export const RECORD_NUMBER = /^[1-9]\d{0,8}$/
/** A rotated journal file: `journal.<n>.jsonl`, `1` the newest. */
export const ROTATED_JOURNAL = /^journal\.([1-9]\d*)\.jsonl$/

/**
 * Names a reader never opens (ARCHITECTURE §4.1): Ratchet's temporary files (`.<name>.tmp-<pid>-<12 hex>`)
 * and the short mutexes with their `.new-*` and `.stale-*` companions.
 */
export function isTransientName(name: string): boolean {
  return /\.tmp-\d+-[0-9a-f]{12}$/.test(name) || /\.mutex(?:$|\.)/.test(name) || /\.stale-/.test(name)
}

function checked(id: string, pattern: RegExp, what: string): string {
  if (!pattern.test(id)) throw new Error(`not a ${what}: ${JSON.stringify(id)}`)
  return id
}

/** Every path of a state directory a reader uses (Ratchet DESIGN §2). */
export function stateLayout(stateDir: string) {
  const at = (...parts: string[]) => join(stateDir, ...parts)
  return {
    stateDir,
    config: at('config.json'),
    goal: at('GOAL.md'),
    goalLock: at('goal.lock.json'),
    decisions: at('DECISIONS.md'),
    lessons: at('LESSONS.md'),
    notes: at('NOTES.md'),
    state: at('state.json'),
    /** state.json as Ratchet last sealed it (FLOW.md F15.2); absent on a release before it. */
    sealedState: at('sealed', 'state.json'),
    integrity: at('integrity.json'),
    checkpoint: at('CHECKPOINT.md'),
    discovery: at('discovery.json'),
    lock: at('lock'),
    activity: at('activity.json'),
    pause: at('PAUSE'),
    halt: at('HALT'),
    tasksDir: at('tasks'),
    task: (id: string) => at('tasks', `${checked(id, TASK_ID, 'task id')}.json`),
    escalationsDir: at('escalations'),
    escalation: (id: string) => at('escalations', `${checked(id, QUESTION_ID, 'question id')}.json`),
    waitingDir: at('waiting'),
    /** FLOW.md F1: commands queued for the cycle, `requests/<id>.json`. */
    requestsDir: at('requests'),
    journalDir: at('journal'),
    journal: at('journal', 'journal.jsonl'),
    journalRotated: (n: number) => at('journal', `journal.${n}.jsonl`),
    evidenceRoot: at('evidence'),
    evidenceDir: (id: string, attempt: number) => at('evidence', checked(id, TASK_ID, 'task id'), String(attempt)),
    recordsDir: (kind: RecordDirKind) => at(RECORD_DIRS[kind]),
    recordDir: (kind: RecordDirKind, n: number) => at(RECORD_DIRS[kind], String(n)),
  }
}
export type StateLayout = ReturnType<typeof stateLayout>

/** Directories of numbered records, by kind, and the file that holds each record's result. */
export const RECORD_DIRS = {
  plan: 'plans',
  manager: 'manager',
  audit: 'audits',
  canary: 'canary',
  batch: 'batches',
} as const
export const RECORD_RESULT_FILE = {
  plan: 'result.json',
  manager: 'result.json',
  audit: 'result.json',
  canary: 'result.json',
  batch: 'receipt.json',
} as const
export type RecordDirKind = keyof typeof RECORD_DIRS
