/**
 * Where everything lives (DESIGN.md section 2): the state directory layout, the work root, and the role
 * I/O directories and scratch-repository directories under the work root.
 *
 * `createPaths` returns the object carried as `ctx.paths`. Its functions only compute paths; they create
 * nothing. Names that become path segments (task ids, escalation ids, purposes) are validated here, so
 * no caller can be talked into a path outside the directory it meant.
 *
 * Work root layout:
 *
 *   <workRoot>/scratch/<name>/    one scratch repository
 *   <workRoot>/io/<name>/         one role I/O directory: out/, task.json, report.json, prompt.md, diff.patch
 *
 * where `<name>` is `<taskId>.a<attempt>.<purpose>.<unique>` for work that belongs to a task attempt and
 * `<purpose>.<unique>` otherwise. Task ids cannot contain a dot, so a name parses back unambiguously
 * (`parseWorkName`), which is what lets housekeeping tell which directories a live lease still names.
 */
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { RatchetError } from './errors.mjs'
import { realpathAllowMissing, sha256 } from './fsx.mjs'

/** Name of the default state directory inside the repository. */
export const STATE_DIR_NAME = '.ratchet'

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/
const FILE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
/** FLOW.md F1: a queued command's id, its file name in `requests/` (a client's `--request` id that is a plain name). */
export const REQUEST_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const PURPOSE = /^[a-z][a-z0-9-]{0,31}$/
const UNIQUE = /^[0-9a-f]{12}$/
const TASK_WORK_NAME = /^([A-Za-z0-9_-]{1,64})\.a(\d{1,9})\.([a-z][a-z0-9-]{0,31})\.([0-9a-f]{12})$/
const PLAIN_WORK_NAME = /^([a-z][a-z0-9-]{0,31})\.([0-9a-f]{12})$/
/** A standing job's id (FLOW.md F9): it names directories in the state directory and the work root. */
export const JOB_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
/** An owner remark's id (FLOW.md F9.3). */
export const FEEDBACK_ID = /^F\d{4,9}$/

/**
 * Whether `child` is `parent` itself or lies inside it. Purely lexical; pass real paths.
 * @param {string} parent absolute path
 * @param {string} child absolute path
 * @returns {boolean}
 */
export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * The state directory: `--state`, else `RATCHET_STATE`, else `<repo>/.ratchet`. A relative override is
 * resolved against `cwd`.
 * @param {{ repo: string, state?: string | null, env?: Record<string, string | undefined>, cwd?: string }} options
 * @returns {string} absolute path
 */
export function resolveStateDir({ repo, state, env = process.env, cwd = process.cwd() }) {
  if (typeof state === 'string' && state !== '') return resolve(cwd, state)
  const fromEnv = env?.RATCHET_STATE
  if (typeof fromEnv === 'string' && fromEnv !== '') return resolve(cwd, fromEnv)
  return join(resolve(repo), STATE_DIR_NAME)
}

/**
 * The configuration file of a state directory. The work root depends on the configuration, so this path
 * is needed before `createPaths` can be called.
 * @param {string} stateDir absolute path of the state directory
 * @returns {string} `<stateDir>/config.json`
 */
export function configFile(stateDir) {
  return join(resolve(stateDir), 'config.json')
}

/**
 * The user cache directory: `$XDG_CACHE_HOME` when set to an absolute path, else `~/Library/Caches` on
 * macOS, else `~/.cache`.
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string }} [options]
 * @returns {string} absolute path
 */
export function cacheHome({ env = process.env, platform = process.platform, home } = {}) {
  const xdg = env?.XDG_CACHE_HOME
  if (typeof xdg === 'string' && xdg !== '' && isAbsolute(xdg)) return resolve(xdg)
  const base = home ?? (env?.HOME ? env.HOME : homedir())
  return platform === 'darwin' ? join(base, 'Library', 'Caches') : join(base, '.cache')
}

/**
 * The default work root of section 2: `<cache>/ratchet/<repo-basename>-<first 8 hex of sha256(repo path)>`.
 * @param {{ repo: string, env?: Record<string, string | undefined>, platform?: string, home?: string }} options
 *   `repo` is the absolute (real) path of the project repository; the hash is taken over that string
 * @returns {string} absolute path
 */
export function defaultWorkRoot({ repo, env, platform, home }) {
  const repoPath = resolve(repo)
  const name = basename(repoPath) || 'repo'
  return join(cacheHome({ env, platform, home }), 'ratchet', `${name}-${sha256(repoPath).slice(0, 8)}`)
}

/**
 * The work root for a project: the configured `worktreeRoot`, or the default when that is empty. A
 * relative configured value is resolved against the repository, never against the current directory.
 * @param {{ repo: string, configured?: string, env?: Record<string, string | undefined>, platform?: string, home?: string }} options
 * @returns {string} absolute path
 */
export function resolveWorkRoot({ repo, configured = '', env, platform, home }) {
  if (configured === '') return defaultWorkRoot({ repo, env, platform, home })
  return resolve(resolve(repo), configured)
}

/**
 * Check where the work root is. It must be outside the repository's working tree and outside the state
 * directory (section 2). It must also not contain either of them: housekeeping removes directories under
 * the work root, so a work root that is an ancestor of the repository or of the state directory is as
 * unsafe as one inside them. Paths are compared after resolving symbolic links.
 *
 * @param {{ repo: string, stateDir: string, workRoot: string }} locations absolute paths
 * @returns {{ ok: boolean, problems: { code: string, message: string }[] }} `code` is one of
 *   `inside-repo`, `inside-state`, `contains-repo`, `contains-state`
 */
export function checkWorkRoot({ repo, stateDir, workRoot }) {
  const repoReal = realpathAllowMissing(repo)
  const stateReal = realpathAllowMissing(stateDir)
  const workReal = realpathAllowMissing(workRoot)
  const problems = []
  if (isInside(repoReal, workReal)) {
    problems.push({ code: 'inside-repo', message: `the work root ${workReal} is inside the repository working tree ${repoReal}` })
  } else if (isInside(workReal, repoReal)) {
    problems.push({ code: 'contains-repo', message: `the work root ${workReal} contains the repository ${repoReal}` })
  }
  if (isInside(stateReal, workReal)) {
    problems.push({ code: 'inside-state', message: `the work root ${workReal} is inside the state directory ${stateReal}` })
  } else if (isInside(workReal, stateReal)) {
    problems.push({ code: 'contains-state', message: `the work root ${workReal} contains the state directory ${stateReal}` })
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Throw unless the work root is acceptable (see `checkWorkRoot`).
 * @param {{ repo: string, stateDir: string, workRoot: string }} locations absolute paths
 * @returns {void}
 * @throws {RatchetError} `E_CONFIG_WORKROOT`, with the problems in `details.problems`
 */
export function assertWorkRoot(locations) {
  const { ok, problems } = checkWorkRoot(locations)
  if (ok) return
  throw new RatchetError(
    'E_CONFIG_WORKROOT',
    `worktreeRoot must be outside the repository working tree and outside the state directory: ${problems.map((p) => p.message).join('; ')}`,
    { problems },
  )
}

/**
 * Validate a value that becomes one path segment.
 * @param {unknown} value
 * @param {RegExp} pattern
 * @param {string} what name of the value, for the error message
 * @returns {string}
 * @throws {RatchetError} `E_USAGE_PATH`
 */
function segment(value, pattern, what) {
  if (typeof value !== 'string' || !pattern.test(value) || value === '.' || value === '..') {
    throw new RatchetError('E_USAGE_PATH', `invalid ${what}: ${JSON.stringify(value)}`, { what, value })
  }
  return value
}

/**
 * Validate a sequence number or attempt number used as a path segment.
 * @param {unknown} value
 * @param {string} what
 * @returns {string}
 * @throws {RatchetError} `E_USAGE_PATH`
 */
function count(value, what) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RatchetError('E_USAGE_PATH', `invalid ${what}: ${JSON.stringify(value)}`, { what, value })
  }
  return String(value)
}

/**
 * Twelve random hex characters, the `<unique>` part of a work directory name.
 * @returns {string}
 */
function uniqueSuffix() {
  return randomBytes(6).toString('hex')
}

/**
 * Build the name of a work directory.
 * @param {{ taskId?: string | null, attempt?: number | null, purpose: string, unique?: string }} fields
 *   `taskId` and `attempt` go together (both or neither); `purpose` is a short lower-case word such as
 *   `worker`, `gate`, `verify`, `baseline` or `audit`; `unique` defaults to a fresh random suffix
 * @returns {string} `<taskId>.a<attempt>.<purpose>.<unique>` or `<purpose>.<unique>`
 * @throws {RatchetError} `E_USAGE_PATH` for a malformed field
 */
export function workName({ taskId = null, attempt = null, purpose, unique = uniqueSuffix() }) {
  const tail = `${segment(purpose, PURPOSE, 'purpose')}.${segment(unique, UNIQUE, 'unique suffix')}`
  if (taskId === null || taskId === undefined) {
    if (attempt !== null && attempt !== undefined) {
      throw new RatchetError('E_USAGE_PATH', 'a work directory name with an attempt needs a task id', { attempt })
    }
    return tail
  }
  return `${segment(taskId, ID_SEGMENT, 'task id')}.a${count(attempt, 'attempt number')}.${tail}`
}

/**
 * Parse a work directory name back into its fields.
 * @param {string} name a base name, as built by `workName`
 * @returns {{ taskId: string | null, attempt: number | null, purpose: string, unique: string } | null}
 *   `null` when the name was not built by `workName`
 */
export function parseWorkName(name) {
  if (typeof name !== 'string') return null
  const task = TASK_WORK_NAME.exec(name)
  if (task) return { taskId: task[1], attempt: Number(task[2]), purpose: task[3], unique: task[4] }
  const plain = PLAIN_WORK_NAME.exec(name)
  if (plain) return { taskId: null, attempt: null, purpose: plain[1], unique: plain[2] }
  return null
}

/**
 * Build the path helpers for one project.
 *
 * State directory (section 2): `config`, `goal`, `goalLock`, `decisions`, `lessons`, `state`, `integrity`,
 * `checkpoint`, `tasksDir`, `task(id)`, `journalDir`, `journal`, `journalRotated(n)`, `evidenceRoot`,
 * `evidenceTaskDir(taskId)`, `evidenceDir(taskId, attempt)`, `evidence(taskId, attempt, name)`,
 * `escalationsDir`, `escalation(id)`, `rulingsDir`, `ruling(n)`, `areas`, `links`, `auditsDir`, `auditDir(n)`, `plansDir`, `planDir(n)`, `canaryRoot`,
 * `canaryDir(n)`, `canaryCase(n, which)`, `heldoutDir`, `heldoutTaskDir(taskId)`,
 * `heldoutCheckDir(taskId, checkId)`, `dshDir`, `dshOverlay`, `sealedDir`, `sealedCopy(name)`, `setAsideDir`, `lock`, `pause`, `halt`,
 * `activity`, `waitingDir`, `waiting(pid)`, plus
 * `stateRel(abs)` and `fromStateRel(rel)` for the state-relative paths stored in the ledger.
 *
 * Work root: `scratchRoot`, `ioRoot`, `scratch(fields)`, `io(fields)` (each call returns a new unique
 * directory path), `ioOut(io)`, `ioTaskFile(io)`, `ioReportFile(io)`, `ioPromptFile(io)`, `ioDiffFile(io)`,
 * and `describeWorkDir(path)`.
 *
 * @param {{ stateDir: string, workRoot: string }} roots absolute paths
 * @returns {Readonly<Record<string, Function> & { stateDir: string, workRoot: string }>}
 */
export function createPaths({ stateDir, workRoot }) {
  if (!isAbsolute(stateDir) || !isAbsolute(workRoot)) {
    throw new TypeError('createPaths: stateDir and workRoot must be absolute paths')
  }
  const stateRoot = resolve(stateDir)
  const work = resolve(workRoot)
  const inState = (...parts) => join(stateRoot, ...parts)
  const taskId = (id) => segment(id, ID_SEGMENT, 'task id')
  const scratchRoot = join(work, 'scratch')
  const ioRoot = join(work, 'io')

  return Object.freeze({
    stateDir: stateRoot,
    workRoot: work,

    config: () => inState('config.json'),
    goal: () => inState('GOAL.md'),
    goalLock: () => inState('goal.lock.json'),
    decisions: () => inState('DECISIONS.md'),
    lessons: () => inState('LESSONS.md'),
    notes: () => inState('NOTES.md'),
    state: () => inState('state.json'),
    integrity: () => inState('integrity.json'),
    checkpoint: () => inState('CHECKPOINT.md'),

    tasksDir: () => inState('tasks'),
    task: (id) => inState('tasks', `${taskId(id)}.json`),

    journalDir: () => inState('journal'),
    journal: () => inState('journal', 'journal.jsonl'),
    /** `n` >= 1; `journal.1.jsonl` is the newest rotated file. */
    journalRotated: (n) => {
      if (!Number.isInteger(n) || n < 1) throw new RatchetError('E_USAGE_PATH', `invalid journal rotation number: ${JSON.stringify(n)}`, { value: n })
      return inState('journal', `journal.${n}.jsonl`)
    },

    evidenceRoot: () => inState('evidence'),
    evidenceTaskDir: (id) => inState('evidence', taskId(id)),
    evidenceDir: (id, attempt) => inState('evidence', taskId(id), count(attempt, 'attempt number')),
    /** One file of an attempt's evidence, for example `gate.json` or `check.out`. */
    evidence: (id, attempt, name) =>
      inState('evidence', taskId(id), count(attempt, 'attempt number'), segment(name, FILE_SEGMENT, 'evidence file name')),

    /** FLOW.md F8: the flaky ledger, one sealed record per check, named by a hash of its test id. */
    flakyDir: () => inState('flaky'),
    flaky: (name) => inState('flaky', segment(name, FILE_SEGMENT, 'flaky record file')),
    /** FLOW.md F11: the test catalogue's files; plain, unsealed, derived or learned again when deleted. */
    testsCatalogue: () => inState('cache', 'tests', 'catalogue.json'),
    testsStats: () => inState('tests', 'stats.json'),
    testsResultsDir: () => inState('tests', 'results'),
    /** `day` is `YYYY-MM-DD`. */
    testsResults: (day) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new RatchetError('E_USAGE_PATH', `invalid day: ${JSON.stringify(day)}`, { value: day })
      return inState('tests', 'results', `${day}.jsonl`)
    },

    /** FLOW.md F1: the command inbox, one sealed record per queued command. */
    requestsDir: () => inState('requests'),
    request: (id) => inState('requests', `${segment(id, REQUEST_SEGMENT, 'request id')}.json`),

    escalationsDir: () => inState('escalations'),
    escalation: (id) => inState('escalations', `${segment(id, ID_SEGMENT, 'escalation id')}.json`),
    // FLOW.md F7: rulings as records, `rulings/<n>.json`.
    rulingsDir: () => inState('rulings'),
    ruling: (n) => inState('rulings', `${count(n, 'ruling number')}.json`),
    // FLOW.md F3: the areas of the repository.
    areas: () => inState('areas.json'),
    // FLOW.md F14.3: links from accepted work to the requirements it serves.
    links: () => inState('links.json'),

    auditsDir: () => inState('audits'),
    auditDir: (n) => inState('audits', count(n, 'audit number')),
    plansDir: () => inState('plans'),
    planDir: (n) => inState('plans', count(n, 'plan number')),
    canaryRoot: () => inState('canary'),
    canaryDir: (n) => inState('canary', count(n, 'canary number')),
    /** `which` is `defect` or `correct`. */
    canaryCase: (n, which) => {
      if (which !== 'defect' && which !== 'correct') {
        throw new RatchetError('E_USAGE_PATH', `invalid canary case: ${JSON.stringify(which)}`, { value: which })
      }
      return inState('canary', count(n, 'canary number'), which)
    },

    heldoutDir: () => inState('heldout'),
    heldoutTaskDir: (id) => inState('heldout', taskId(id)),
    heldoutCheckDir: (id, checkId) => inState('heldout', taskId(id), segment(checkId, ID_SEGMENT, 'check id')),

    dshDir: () => inState('dsh'),
    dshOverlay: () => inState('dsh', 'worker.patch.yml'),

    /** Section 9.6: the sealed copies of the operator files and of the approved goal. */
    sealedDir: () => inState('sealed'),
    /** `name` is a file name directly under the state directory (`config.json`, `GOAL.md`, ...). */
    sealedCopy: (name) => inState('sealed', segment(name, FILE_SEGMENT, 'sealed file name')),
    /** Section 9.6: operator-file edits made outside ratchet, kept for the operator. */
    setAsideDir: () => inState('set-aside'),

    lock: () => inState('lock'),
    pause: () => inState('PAUSE'),
    halt: () => inState('HALT'),
    /** Section 11.9: the operator's request to cancel the try running task `id`. */
    cancel: (id) => inState('cancel', `${taskId(id)}.json`),
    /** Section 9.10: what the lock holder is doing now, written by it; read by the progress page (10.2). */
    activity: () => inState('activity.json'),
    /** Section 10.2: one file per command waiting for the supervisor lock. */
    waitingDir: () => inState('waiting'),
    waiting: (pid) => inState('waiting', `${count(pid, 'process id')}.json`),

    // FLOW.md F9: the runs of standing jobs (not sealed: nothing decides on them), and the owner's remarks.
    jobsDir: () => inState('jobs'),
    jobDir: (id) => inState('jobs', segment(id, JOB_ID, 'job id')),
    jobRunDir: (id, n) => inState('jobs', segment(id, JOB_ID, 'job id'), count(n, 'run number')),
    /**
     * The job's runner directory (its lock, a preview's `current.json` and `forward.json`). Inside it, the job's
     * own `home/`, `cache/`, exports (`runs/<n>`) and builds (`builds/<n>`): the only parts a confined command
     * may write, besides its run's `out/`.
     */
    jobWork: (id) => join(work, 'jobs', segment(id, JOB_ID, 'job id')),
    feedbackDir: () => inState('feedback'),
    feedback: (id) => inState('feedback', `${segment(id, FEEDBACK_ID, 'feedback id')}.json`),
    feedbackImage: (id, ext) => inState('feedback', `${segment(id, FEEDBACK_ID, 'feedback id')}.${segment(ext, /^(png|jpeg|webp)$/, 'image type')}`),

    /**
     * The state-relative POSIX form of a path inside the state directory, as stored in the ledger
     * (`evidence/T0001/2/gate.json`).
     */
    stateRel: (abs) => {
      const rel = relative(stateRoot, resolve(abs))
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new RatchetError('E_USAGE_PATH', `not a path inside the state directory: ${abs}`, { path: abs })
      }
      return rel.split(sep).join('/')
    },
    /** The absolute path of a state-relative POSIX path; refuses anything that would leave the state directory. */
    fromStateRel: (rel) => {
      const parts = typeof rel === 'string' ? rel.split('/') : []
      if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..') || isAbsolute(rel)) {
        throw new RatchetError('E_USAGE_PATH', `not a state-relative path: ${JSON.stringify(rel)}`, { path: rel })
      }
      return join(stateRoot, ...parts)
    },

    scratchRoot: () => scratchRoot,
    ioRoot: () => ioRoot,
    /** A new, unique scratch-repository directory path. Fields as for `workName`. */
    scratch: (fields) => join(scratchRoot, workName(fields)),
    /** A new, unique role I/O directory path. Fields as for `workName`. */
    io: (fields) => join(ioRoot, workName(fields)),
    /** `RATCHET_OUT_DIR`: where a role writes its structured output file. */
    ioOut: (io) => join(io, 'out'),
    /** `RATCHET_TASK_FILE`: the task file read by the DSH plugin (worker only). */
    ioTaskFile: (io) => join(io, 'task.json'),
    /** `RATCHET_REPORT_FILE`: where a worker may write its structured report. */
    ioReportFile: (io) => join(io, 'report.json'),
    /** The prompt as a file, for a `command` runner whose argv uses `{promptFile}`. */
    ioPromptFile: (io) => join(io, 'prompt.md'),
    /** The diff handed to the verifier as a file path. */
    ioDiffFile: (io) => join(io, 'diff.patch'),
    /**
     * What a path directly under `scratch/` or `io/` of this work root is.
     * @returns {{ kind: 'scratch' | 'io', name: string, taskId: string | null, attempt: number | null, purpose: string, unique: string } | null}
     *   `null` for any other path and for a name `workName` did not build
     */
    describeWorkDir: (path) => {
      const abs = resolve(path)
      for (const [kind, root] of [['scratch', scratchRoot], ['io', ioRoot]]) {
        const rel = relative(root, abs)
        if (rel === '' || rel.includes(sep) || rel === '..' || isAbsolute(rel)) continue
        const parsed = parseWorkName(rel)
        if (parsed) return { kind, name: rel, ...parsed }
      }
      return null
    },
  })
}
