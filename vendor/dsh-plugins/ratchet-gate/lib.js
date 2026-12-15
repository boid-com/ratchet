import { runCommand as runManagedCommand } from '../ratchet/src/exec.mjs'
import { evidenceCollector } from '../ratchet/src/evidence.mjs'
import { GUIDANCE_CODE, guidanceText, markDelivered, messagesForTry } from '../ratchet/src/inbox.mjs'
import { readTrespassRules, refuseTrespass } from '../ratchet/src/trespass.mjs'
/**
 * Pure logic for the ratchet-gate plugin: read the supervisor's task file, decide what happens when
 * the worker's turn is about to stop, decide whether a file write may go ahead, and write the
 * worker's report. No Harness imports, so every decision is unit-tested with plain Node.
 *
 * The plugin steers a worker while it runs and nothing more. Acceptance is decided by the ratchet
 * supervisor, which re-runs every check itself on a clean checkout.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Row id, logger prefix and message source kind. */
export const PLUGIN_NAME = 'ratchet-gate'
/** Service the plugin provides; an overlay adds it to the headless runner's `inject`. */
export const SERVICE_NAME = 'ratchetGate'
/** `source.kind` of every message the plugin steers into a turn. */
export const SOURCE_KIND = 'ratchet-gate'
/** Name of the report tool. */
export const REPORT_TOOL = 'ratchet_report'
/** Environment variable naming the task file; the plugin is inert without a usable one. */
export const TASK_FILE_ENV = 'RATCHET_TASK_FILE'
/** Environment variable the supervisor sets to the role of every run it starts. */
export const ROLE_ENV = 'RATCHET_ROLE'
/** The only role the plugin acts in. */
export const WORKER_ROLE = 'worker'
/** File-writing tools the write guard inspects. */
export const WRITE_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])
/** Structured identity of a write-guard denial (`tool_result.error` in the headless JSON stream). */
export const DENIAL_INFO = Object.freeze({ name: 'RatchetGateDenial', code: 'RATCHET_GATE_DENIED' })
/** Row configuration defaults. */
export const DEFAULT_CONFIG = Object.freeze({ enabled: true, killGraceMs: 2000 })
/** Task-file defaults for the optional fields. */
export const TASK_DEFAULTS = Object.freeze({
  attempt: 0,
  shell: Object.freeze(['/bin/sh', '-c']),
  maxContinuations: 3,
  outputTailChars: 4000,
  checkTimeoutSec: 300,
  undeterminedCodes: Object.freeze([124, 126, 127]),
})

const SUMMARY_MAX_CHARS = 120
const REPORT_MAX_BYTES = 1_000_000
const REPORT_LIMITS = Object.freeze({ textChars: 20_000, verificationItems: 100, verificationChars: 2000 })
const SENSITIVE_ENV = /KEY|PASSWORD|SECRET|TOKEN/i
const CASE_INSENSITIVE_PLATFORMS = new Set(['darwin', 'win32'])
const MAX_TIMER_MS = 2 ** 31 - 1
/** How long output may keep arriving after the shell has exited. */
const DRAIN_MS = 250
/** How long to wait for an exit status after SIGKILL before giving up on it. */
const HARD_STOP_MS = 2000

// ---- small helpers ---------------------------------------------------------------------------

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonBlank(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function unique(values) {
  return [...new Set(values)]
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value)) deepFreeze(inner)
  }
  return value
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/** Replace unpaired surrogates, so the text survives a JSON round trip unchanged. */
function wellFormed(text) {
  return text.replace(LONE_SURROGATE, '\ufffd')
}

/**
 * A short label for a thrown value: its error code when it has one (system errors do), otherwise
 * its message, cut to 300 characters. A code keeps file paths out of text the model may see.
 * @param {unknown} error The thrown value.
 * @returns {string} The label.
 */
export function errorLabel(error) {
  if (typeof error?.code === 'string' && error.code !== '') return error.code
  return clip(String(error?.message ?? error), 300)
}

// ---- configuration ---------------------------------------------------------------------------

/**
 * Validate the row configuration.
 * @param {unknown} raw The row's `config`.
 * @returns {{ enabled: boolean, killGraceMs: number }} Configuration with defaults applied.
 * @throws {Error} when a key has the wrong type or range, so a bad row fails to activate.
 */
export function readConfig(raw) {
  const config = { ...DEFAULT_CONFIG, ...(isPlainObject(raw) ? raw : {}) }
  if (typeof config.enabled !== 'boolean') {
    throw new Error(`ratchet-gate: "enabled" must be true or false (got ${JSON.stringify(config.enabled)})`)
  }
  if (!Number.isInteger(config.killGraceMs) || config.killGraceMs < 0 || config.killGraceMs > 60_000) {
    throw new Error(`ratchet-gate: "killGraceMs" must be an integer from 0 to 60000 (got ${JSON.stringify(config.killGraceMs)})`)
  }
  return { enabled: config.enabled, killGraceMs: config.killGraceMs }
}

// ---- globs (the dialect of ratchet's DESIGN.md section 4) ------------------------------------

const globCache = new Map()

/**
 * Compile a glob: `*` is any run of characters except `/`, `**` any run including `/`, `?` one
 * character other than `/`. Everything else is literal (no braces, classes or negation), matching is
 * case-sensitive and against the whole path, and a leading dot is not special.
 * @param {string} glob The pattern.
 * @returns {RegExp} An anchored expression.
 */
export function globToRegExp(glob) {
  let source = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        source += '.*'
        i++
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += /[\\^$.+()[\]{}|]/.test(ch) ? `\\${ch}` : ch
    }
  }
  return new RegExp(`^${source}$`, 's')
}

/**
 * Test one repository-relative POSIX path against one glob.
 * @param {string} glob The pattern; an empty or non-string pattern matches nothing.
 * @param {string} path Repository-relative path with `/` separators.
 * @returns {boolean} Whether the whole path matches.
 */
export function matchGlob(glob, path) {
  if (typeof glob !== 'string' || glob === '' || typeof path !== 'string') return false
  let compiled = globCache.get(glob)
  if (!compiled) globCache.set(glob, compiled = globToRegExp(glob))
  return compiled.test(path)
}

/**
 * Find the first glob that matches a path.
 * @param {readonly string[] | undefined} globs Patterns in order.
 * @param {string} path Repository-relative POSIX path.
 * @returns {string | undefined} The matching pattern, if any.
 */
export function firstMatch(globs, path) {
  return Array.isArray(globs) ? globs.find(glob => matchGlob(glob, path)) : undefined
}

// ---- paths -----------------------------------------------------------------------------------

/**
 * Physical spelling of a path that may not exist yet: the realpath of the nearest existing ancestor
 * with the missing names joined back on. This mirrors how the Harness file provider names a target.
 * @param {string} path Absolute or process-relative path.
 * @param {(path: string) => string} [realpath] Physical-path lookup; a parameter for tests.
 * @returns {string} Absolute canonical path; the plain absolute spelling when nothing resolves.
 */
export function canonicalPath(path, realpath = realpathSync.native) {
  let current = resolve(path)
  const missing = []
  for (;;) {
    try {
      const real = realpath(current)
      return missing.length > 0 ? join(real, ...missing.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Whether two absolute paths name the same file by spelling. Letter case is ignored on platforms
 * whose default volumes are case-insensitive.
 * @param {string} a First path.
 * @param {string} b Second path.
 * @param {string} [platform] `process.platform` value; a parameter for tests.
 * @returns {boolean} Whether the spellings are the same.
 */
export function samePath(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  const x = resolve(a)
  const y = resolve(b)
  return CASE_INSENSITIVE_PLATFORMS.has(platform) ? x.toLowerCase() === y.toLowerCase() : x === y
}

/**
 * Express an absolute path relative to the first root that contains it.
 * @param {readonly string[]} roots Absolute directory spellings.
 * @param {string} target Absolute path.
 * @returns {string | null} POSIX relative path (`''` for a root itself), or null when outside every root.
 */
export function repoRelative(roots, target) {
  for (const root of roots) {
    const rel = relative(root, target)
    if (rel === '') return ''
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue
    return rel.split(sep).join('/')
  }
  return null
}

// ---- task file -------------------------------------------------------------------------------

/**
 * Validate task-file data and add the derived path fields the guard uses.
 * @param {unknown} data Parsed JSON of the task file.
 * @param {string} [taskFile] Path the data was read from.
 * @returns {{ task: object, problem: null } | { task: null, problem: string }} A frozen task, or why not.
 */
export function normalizeTask(data, taskFile) {
  if (!isPlainObject(data)) return { task: null, problem: 'the task file must hold a JSON object' }
  const problems = []
  const need = (ok, text) => {
    if (!ok) problems.push(text)
    return ok
  }
  const stringList = (value, name) => need(Array.isArray(value) && value.every(item => typeof item === 'string' && item !== ''),
    `"${name}" must be a list of non-empty strings`)
  const count = (value, name) => need(Number.isInteger(value) && value >= 0, `"${name}" must be an integer >= 0`)

  need(isNonBlank(data.taskId), '"taskId" must be a non-empty string')
  const attempt = data.attempt ?? TASK_DEFAULTS.attempt
  count(attempt, 'attempt')
  need(typeof data.cwd === 'string' && isAbsolute(data.cwd), '"cwd" must be an absolute path')
  need(typeof data.reportFile === 'string' && isAbsolute(data.reportFile), '"reportFile" must be an absolute path')

  const checks = []
  if (need(Array.isArray(data.checks), '"checks" must be a list')) {
    data.checks.forEach((check, index) => {
      const at = `checks[${index}]`
      if (!need(isPlainObject(check), `${at} must be an object`)) return
      const timeoutSec = check.timeoutSec ?? TASK_DEFAULTS.checkTimeoutSec
      const valid = [
        need(isNonBlank(check.id), `${at}.id must be a non-empty string`),
        need(isNonBlank(check.cmd), `${at}.cmd must be a non-empty string`),
        need(typeof timeoutSec === 'number' && Number.isFinite(timeoutSec) && timeoutSec > 0, `${at}.timeoutSec must be a number > 0`),
      ]
      if (check.policy) {
        valid.push(need(isPlainObject(check.policy) && ['events', 'godot'].includes(check.policy.adapter) && Array.isArray(check.policy.argv) && check.policy.argv.length > 0 && check.policy.argv.every(isNonBlank) && Array.isArray(check.policy.requiredAssertions), `${at}.policy must be a structured adapter policy`))
      }
      if (valid.every(Boolean)) checks.push({ id: check.id, cmd: check.cmd, timeoutSec, ...(check.policy ? { policy: check.policy } : {}) })
    })
  }

  const shell = data.shell ?? TASK_DEFAULTS.shell
  need(Array.isArray(shell) && shell.length > 0 && shell.every(item => typeof item === 'string' && item !== ''),
    '"shell" must be a non-empty list of non-empty strings')
  const env = data.env ?? {}
  need(isPlainObject(env) && Object.values(env).every(value => typeof value === 'string'), '"env" must map names to strings')
  const protectedGlobs = data.protected ?? []
  stringList(protectedGlobs, 'protected')
  const forbidden = data.forbidden ?? []
  stringList(forbidden, 'forbidden')
  // What the worker may write although a protected glob covers it (ratchet QUALITY.md Q2).
  const writable = data.writable ?? []
  stringList(writable, 'writable')
  // The scope guard (ratchet QUALITY.md Q9): the globs the worker may change, empty when the guard is
  // off, and a directory outside the change for everything else.
  const scope = data.scope ?? []
  stringList(scope, 'scope')
  const scratchDir = data.scratchDir ?? ''
  need(typeof scratchDir === 'string' && (scratchDir === '' || isAbsolute(scratchDir)), '"scratchDir" must be an absolute path or empty')
  const maxContinuations = data.maxContinuations ?? TASK_DEFAULTS.maxContinuations
  count(maxContinuations, 'maxContinuations')
  const outputTailChars = data.outputTailChars ?? TASK_DEFAULTS.outputTailChars
  count(outputTailChars, 'outputTailChars')
  const inbox = data.inbox ?? null
  need(inbox === null || (typeof inbox === 'string' && isAbsolute(inbox)), '"inbox" must be an absolute path')
  const guidanceCode = data.guidanceCode ?? null
  need(guidanceCode === null || (typeof guidanceCode === 'string' && GUIDANCE_CODE.test(guidanceCode)), '"guidanceCode" must be a try code')
  need((inbox === null) === (guidanceCode === null), '"inbox" and "guidanceCode" go together')
  const undeterminedCodes = data.undeterminedCodes ?? TASK_DEFAULTS.undeterminedCodes
  need(Array.isArray(undeterminedCodes) && undeterminedCodes.every(Number.isInteger), '"undeterminedCodes" must be a list of integers')
  // The command guard's deny list (ratchet DESIGN.md section 7.8). A pattern that does not compile is
  // skipped by `checkCommandCall`; the shape is checked here, so a list the guard cannot read is an
  // unusable task file and not a guard that silently allows everything.
  const deniedCommands = data.deniedCommands ?? []
  need(Array.isArray(deniedCommands) && deniedCommands.every(entry => isPlainObject(entry) && isNonBlank(entry.pattern)
    && (entry.reason === undefined || typeof entry.reason === 'string') && (entry.ownCheck === undefined || typeof entry.ownCheck === 'boolean')), '"deniedCommands" must be a list of { pattern, reason }')

  // After the pass, and notices before a limit (ratchet QUALITY.md Q14). 0 and null: off.
  const afterPassCalls = data.afterPassCalls ?? 0
  count(afterPassCalls, 'afterPassCalls')
  const nudges = data.nudges ?? null
  need(nudges === null || (isPlainObject(nudges) && [nudges.identicalCalls ?? 0, nudges.attemptSeconds ?? 0].every(value => Number.isInteger(value) && value >= 0)),
    '"nudges" must be null or { identicalCalls, attemptSeconds } with integers >= 0')

  // Ratchet FLOW.md F5.3: the report tool shows the fields open and not_verified (ratchet's `reportGaps.brief`).
  const reportGaps = data.reportGaps ?? false
  need(typeof reportGaps === 'boolean', '"reportGaps" must be true or false')

  // Ratchet FLOW.md F23: what is refused as a trespass, the state directory and the repository as digests.
  const trespass = readTrespassRules(data.trespass)
  need(trespass.problem === null, trespass.problem)

  if (problems.length > 0) return { task: null, problem: problems.join('; ') }

  const cwd = resolve(data.cwd)
  const reportFile = resolve(data.reportFile)
  const file = typeof taskFile === 'string' && taskFile !== '' ? resolve(taskFile) : null
  return {
    problem: null,
    task: deepFreeze({
      taskId: data.taskId,
      attempt,
      cwd,
      checks,
      shell: [...shell],
      env: { ...env },
      protected: [...protectedGlobs],
      writable: [...writable],
      scope: [...scope],
      scratchDir,
      forbidden: [...forbidden],
      reportFile,
      deniedCommands: deniedCommands.map(entry => ({ pattern: entry.pattern, reason: entry.reason ?? '', ...(entry.ownCheck === true ? { ownCheck: true } : {}) })),
      maxContinuations,
      outputTailChars,
      undeterminedCodes: [...undeterminedCodes],
      afterPassCalls,
      nudges: nudges === null ? null : { identicalCalls: nudges.identicalCalls ?? 0, attemptSeconds: nudges.attemptSeconds ?? 0 },
      // Section 11.5 of ratchet's DESIGN.md: where the operator's guidance for this attempt arrives, and the
      // try's code its messages carry.
      inbox: inbox === null ? null : resolve(inbox),
      guidanceCode,
      ...(reportGaps ? { reportGaps: true } : {}),
      trespass: trespass.rules,
      // Derived: where the task file is, and every spelling under which the guard recognises paths.
      taskFile: file,
      roots: unique([cwd, canonicalPath(cwd)]),
      guarded: {
        taskFile: file === null ? [] : unique([file, canonicalPath(file)]),
        reportFile: unique([reportFile, canonicalPath(reportFile)]),
      },
    }),
  }
}

/**
 * Whether the environment names a task file at all.
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {boolean} False for an unset or blank `RATCHET_TASK_FILE`.
 */
function namesTaskFile(env) {
  const named = env?.[TASK_FILE_ENV]
  return typeof named === 'string' && named.trim() !== ''
}

/**
 * Read the task file named by the environment and say why it is unusable when it is.
 *
 * The plugin acts only in a worker run: unless `RATCHET_ROLE` is `worker` nothing is read, whatever
 * `RATCHET_TASK_FILE` says. The supervisor sets `RATCHET_ROLE` for every run it starts, so a value
 * layered in from a checkout's `.env` (which the Harness launcher applies only to names that are not
 * set) can never turn the plugin on in a planner, verifier or auditor run.
 * @param {Record<string, string | undefined>} [env] Environment to read `RATCHET_TASK_FILE` and
 *   `RATCHET_ROLE` from.
 * @returns {{ task: object | null, problem: string | null, file: string | null }} `problem` is null
 *   both for a usable task and when the plugin is inert on purpose (an unset or blank variable, or a
 *   run that is not a worker run).
 */
export function inspectTask(env = process.env) {
  if (!namesTaskFile(env) || env?.[ROLE_ENV] !== WORKER_ROLE) return { task: null, problem: null, file: null }
  const file = resolve(env[TASK_FILE_ENV])
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { task: null, problem: `cannot read the task file: ${errorLabel(error)}`, file }
  }
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return { task: null, problem: 'the task file is not valid JSON', file }
  }
  return { ...normalizeTask(data, file), file }
}

/**
 * Load the task the supervisor wrote for this worker run.
 * @param {Record<string, string | undefined>} [env] Environment holding `RATCHET_TASK_FILE` and `RATCHET_ROLE`.
 * @returns {object | null} The frozen task, or null (inert) when the variable is unset, the run is not a
 *   worker run (`RATCHET_ROLE` is not `worker`), or the file is unreadable or invalid.
 */
export function loadTask(env = process.env) {
  return inspectTask(env).task
}

/**
 * Say why `loadTask` returned null for this environment.
 * @param {Record<string, string | undefined>} [env] Environment holding `RATCHET_TASK_FILE` and `RATCHET_ROLE`.
 * @returns {string} One line for the log and the service value.
 */
export function inertReason(env = process.env) {
  const { task, problem } = inspectTask(env)
  if (task !== null) return ''
  if (problem !== null) return `${TASK_FILE_ENV} is unusable (${problem})`
  if (!namesTaskFile(env)) return `${TASK_FILE_ENV} is not set`
  const role = env?.[ROLE_ENV]
  return `${ROLE_ENV} is ${typeof role === 'string' ? JSON.stringify(clip(wellFormed(role), 40)) : 'not set'}, not "${WORKER_ROLE}": the plugin acts only in worker runs`
}

// ---- write guard -----------------------------------------------------------------------------

const BLOCKED_HINT = `If the task cannot be done without it, call ${REPORT_TOOL} with status "blocked" and name this path.`

/**
 * Decide whether the worker may write one resolved path.
 * @param {object} task The task (from `loadTask`, or an object of the task-file shape).
 * @param {string} absPath The target's resolved absolute path; a relative path is taken from `task.cwd`.
 * @returns {{ allow: true } | { allow: false, message: string }} The verdict; `message` names the contract.
 */
export function guardWrite(task, absPath) {
  if (!isPlainObject(task) || typeof absPath !== 'string' || absPath === '') return { allow: true }
  const base = typeof task.cwd === 'string' && task.cwd !== '' ? task.cwd : process.cwd()
  const target = resolve(base, absPath)
  const deny = message => ({ allow: false, message })

  const taskFiles = task.guarded?.taskFile ?? (typeof task.taskFile === 'string' ? [task.taskFile] : [])
  if (taskFiles.some(file => samePath(file, target))) {
    return deny('ratchet-gate: the task file is supervisor input under the task contract; the worker may not write it.')
  }
  const reportFiles = task.guarded?.reportFile ?? (typeof task.reportFile === 'string' ? [task.reportFile] : [])
  if (reportFiles.some(file => samePath(file, target))) {
    return deny(`ratchet-gate: under the task contract the report file is written only by the ${REPORT_TOOL} tool; call ${REPORT_TOOL} instead.`)
  }

  const rel = repoRelative(task.roots ?? [resolve(base)], target)
  if (rel === null || rel === '') return { allow: true }
  // The path is the model's own text: keep the message short and plain JSON.
  const shown = clip(wellFormed(rel), 300)
  const forbidden = firstMatch(task.forbidden, rel)
  if (forbidden !== undefined) {
    return deny(`ratchet-gate: "${shown}" is a forbidden path under the task contract (forbidden glob "${forbidden}"); the worker may not write there. ${BLOCKED_HINT}`)
  }
  const protectedGlob = firstMatch(task.protected, rel)
  // A test steward is given test files to write; the supervisor's gate still restores every other
  // protected path, so the exemption here only spares the worker a refusal of its own task.
  if (protectedGlob !== undefined && firstMatch(task.writable ?? [], rel) === undefined) {
    return deny(`ratchet-gate: "${shown}" is protected by the task contract (protected glob "${protectedGlob}"); the worker may not change it. Make the check pass by changing other files. ${BLOCKED_HINT}`)
  }
  // The scope guard: a change outside the scope would be undone or would void the attempt at the gate.
  // Saying so now costs one refused call instead of a whole attempt.
  const scope = task.scope ?? []
  if (scope.length > 0 && firstMatch(scope, rel) === undefined && firstMatch(task.writable ?? [], rel) === undefined) {
    const where = typeof task.scratchDir === 'string' && task.scratchDir !== ''
      ? ` A probe script or any other scratch file belongs in the directory named by RATCHET_SCRATCH (${clip(task.scratchDir, 300)}), which is not part of your change.`
      : ''
    return deny(`ratchet-gate: "${shown}" is outside the scope of this task (${clip(scope.join(', '), 400)}); the worker may change only files inside it.${where} ${BLOCKED_HINT}`)
  }
  return { allow: true }
}

const PATCH_FILE_HEADERS = Object.freeze(['*** Add File: ', '*** Delete File: ', '*** Update File: '])
const PATCH_UPDATE_HEADER = '*** Update File: '
const PATCH_MOVE_HEADER = '*** Move to: '
/**
 * What the Harness patch parser (dsh-fs-patch) trims: the Unicode White_Space set. It differs from the
 * set `String.prototype.trim` removes (U+0085 is White_Space but not trimmed by JavaScript; U+FEFF is
 * trimmed by JavaScript but not White_Space), so the guard must not use `trim`.
 */
const PATCH_SPACE = /\p{White_Space}/u

/**
 * Remove trailing White_Space as the Harness patch parser does. A scan, not a `/\s+$/`-style
 * expression, so a long run of spaces costs linear time. Every White_Space character is one UTF-16
 * code unit, so scanning code units is exact.
 * @param {string} text One line.
 * @returns {string} The line without trailing White_Space.
 */
function patchTrimEnd(text) {
  let end = text.length
  while (end > 0 && PATCH_SPACE.test(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

/**
 * Remove leading and trailing White_Space as the Harness patch parser does.
 * @param {string} text One line.
 * @returns {string} The trimmed line.
 */
function patchTrim(text) {
  let start = 0
  while (start < text.length && PATCH_SPACE.test(text.charAt(start))) start++
  return patchTrimEnd(text.slice(start))
}

/**
 * List every path an `apply_patch` body names: added, deleted, updated files and move destinations.
 * Header recognition follows the Harness parser: trimmed on both sides, except inside an update
 * section where only trailing whitespace is ignored, and "whitespace" is the Unicode White_Space set
 * the parser uses (U+0085 included), not what `String.prototype.trim` removes.
 * @param {unknown} input The tool's `input` argument.
 * @returns {string[]} Paths as written, without duplicates.
 */
export function patchPaths(input) {
  if (typeof input !== 'string') return []
  const paths = []
  let updating = false
  for (const line of input.split(/\r?\n/)) {
    const header = updating ? patchTrimEnd(line) : patchTrim(line)
    const marker = PATCH_FILE_HEADERS.find(candidate => header.startsWith(candidate))
    if (marker !== undefined) {
      paths.push(header.slice(marker.length))
      updating = marker === PATCH_UPDATE_HEADER
    } else if (updating && header.startsWith(PATCH_MOVE_HEADER)) {
      paths.push(header.slice(PATCH_MOVE_HEADER.length))
    }
  }
  // A recognised header ends in a character that is not White_Space, so no path here is empty; one made
  // only of characters `trim` removes (U+FEFF) is still a path the Harness writes, so it is kept.
  return unique(paths.filter(path => path !== ''))
}

/**
 * List the paths a file-writing tool call would change, as the model wrote them.
 * @param {string} toolName Tool name.
 * @param {unknown} args Parsed tool arguments (may be a raw string or any JSON value).
 * @returns {string[]} Raw paths; empty for other tools and for arguments the tool itself will reject.
 */
export function writeTargets(toolName, args) {
  if (!isPlainObject(args)) return []
  if (toolName === 'write' || toolName === 'edit') return isNonBlank(args.file_path) ? [args.file_path] : []
  if (toolName === 'apply_patch') return patchPaths(args.input)
  return []
}

/**
 * Judge one tool call: resolve each path it would write and apply `guardWrite`.
 * @param {object} task The task.
 * @param {string} toolName Tool name.
 * @param {unknown} args Parsed tool arguments.
 * @param {(raw: string) => Promise<string> | string} resolvePath Resolves a path as the tool will.
 * @returns {Promise<{ allow: true } | { allow: false, message: string }>} The first denial, or allow.
 */
export async function checkWriteCall(task, toolName, args, resolvePath) {
  for (const raw of writeTargets(toolName, args)) {
    let target = raw
    try {
      const resolved = await resolvePath(raw)
      if (typeof resolved === 'string' && resolved !== '') target = resolved
    } catch {
      // The tool fails on the same resolution, so nothing is written; judge the path as written.
    }
    const verdict = guardWrite(task, target)
    if (!verdict.allow) return verdict
  }
  return { allow: true }
}

// ---- report ----------------------------------------------------------------------------------

/** JSON Schema of the report tool's arguments, as shown to the model. */
export const REPORT_PARAMETERS = deepFreeze({
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'blocked'],
      description: '"done" when the task check passes; "blocked" when you cannot proceed and need a decision.',
    },
    summary: { type: 'string', description: 'One or two sentences: what you changed, or what you found.' },
    blocker: { type: 'string', description: 'Required when status is "blocked": the specific thing that stops you.' },
    request: { type: 'string', description: 'The technical blocker the supervisor or authorized operator must resolve; do not request permission already granted for the project.' },
    resume_condition: { type: 'string', description: 'What must be true before this task is worth retrying.' },
    verification: { type: 'array', items: { type: 'string' }, description: 'Commands you ran to verify the work, each with its result.' },
  },
  required: ['status', 'summary'],
})

/**
 * The report tool's arguments with `open` and `not_verified` (ratchet FLOW.md F5.3), shown to a worker whose
 * task file asks for them (`reportGaps`).
 */
export const REPORT_GAP_PARAMETERS = deepFreeze({
  ...REPORT_PARAMETERS,
  properties: {
    ...REPORT_PARAMETERS.properties,
    open: { type: 'array', items: { type: 'string' }, description: 'What you left undone, or are unsure of.' },
    not_verified: {
      type: 'array',
      items: { type: 'string' },
      description: 'What you claim but did not run or try yourself: a step you could not run here, a case you did not test.',
    },
  },
})

/** Ratchet keeps at most this many items of `open` and of `not_verified`, each at most this long. */
const GAP_LIMITS = Object.freeze({ items: 20, chars: 500 })

/**
 * A gap field as ratchet keeps it: a string is one item, blank and non-string items are dropped, at most
 * `GAP_LIMITS.items` items each cut to `GAP_LIMITS.chars`. Never an error: these fields never refuse a report.
 * @param {unknown} value
 * @returns {string[]}
 */
function gapItems(value) {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return list
    .filter(item => typeof item === 'string' && item.trim() !== '')
    .slice(0, GAP_LIMITS.items)
    .map(item => (item.trim().length > GAP_LIMITS.chars ? `${item.trim().slice(0, GAP_LIMITS.chars - 1)}…` : item.trim()))
}

/** Model-facing description of the report tool. */
export const REPORT_DESCRIPTION = 'File your end-of-task report for the ratchet supervisor. '
  + 'Use status "blocked" with a specific blocker when you cannot proceed, instead of working around the problem; '
  + 'use status "done" once the task check passes. Calling it again replaces the earlier report. '
  + 'The report is information only: the supervisor runs the task check itself to decide whether the work is accepted.'

function reportText(name, value) {
  if (value === undefined || value === null) return { value: '' }
  if (typeof value !== 'string') return { error: `"${name}" must be a string` }
  const text = value.trim()
  if (text.length > REPORT_LIMITS.textChars) {
    return { error: `"${name}" is too long (${text.length} characters; the limit is ${REPORT_LIMITS.textChars})` }
  }
  return { value: text }
}

/**
 * Validate report arguments and build the report document of ratchet's DESIGN.md section 8.2.
 * @param {unknown} args `{ status, summary, blocker?, request?, resume_condition?, verification? }`.
 * @returns {{ ok: true, report: object } | { ok: false, error: string }} The document, or what is wrong.
 */
export function validateReport(args) {
  if (!isPlainObject(args)) return { ok: false, error: 'the arguments must be an object with "status" and "summary"' }
  const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
  if (status !== 'done' && status !== 'blocked') return { ok: false, error: '"status" must be "done" or "blocked"' }

  const fields = {
    summary: reportText('summary', args.summary),
    blocker: reportText('blocker', args.blocker),
    request: reportText('request', args.request),
    resumeCondition: reportText('resume_condition', args.resume_condition ?? args.resumeCondition),
  }
  for (const field of Object.values(fields)) {
    if (field.error !== undefined) return { ok: false, error: field.error }
  }
  if (fields.summary.value === '') {
    return { ok: false, error: '"summary" is required: say in one or two sentences what you did or found' }
  }
  if (status === 'blocked' && fields.blocker.value === '') {
    return { ok: false, error: '"blocker" is required when status is "blocked": name the specific thing that stops you' }
  }

  let verification = args.verification ?? []
  if (typeof verification === 'string') verification = [verification]
  if (!Array.isArray(verification) || !verification.every(item => typeof item === 'string')) {
    return { ok: false, error: '"verification" must be a list of strings (the commands you ran)' }
  }
  verification = verification.map(item => item.trim()).filter(item => item !== '')
  if (verification.length > REPORT_LIMITS.verificationItems) {
    return { ok: false, error: `"verification" has too many entries (${verification.length}; the limit is ${REPORT_LIMITS.verificationItems})` }
  }
  if (verification.some(item => item.length > REPORT_LIMITS.verificationChars)) {
    return { ok: false, error: `a "verification" entry is too long (the limit is ${REPORT_LIMITS.verificationChars} characters)` }
  }

  const open = gapItems(args.open)
  const notVerified = gapItems(args.not_verified ?? args.notVerified)
  return {
    ok: true,
    report: {
      status,
      summary: fields.summary.value,
      blocker: fields.blocker.value,
      request: fields.request.value,
      resumeCondition: fields.resumeCondition.value,
      verification,
      ...(open.length > 0 ? { open } : {}),
      ...(notVerified.length > 0 ? { notVerified } : {}),
    },
  }
}

/**
 * Validate the worker's report and write it to the task's report file (temp file, then rename).
 * @param {object} task The task; `task.reportFile` is the destination.
 * @param {unknown} args Report tool arguments.
 * @returns {{ ok: true } | { ok: false, error: string }} Whether the report file now holds the report.
 */
export function writeReport(task, args) {
  const checked = validateReport(args)
  if (!checked.ok) return { ok: false, error: checked.error }
  const file = task?.reportFile
  if (typeof file !== 'string' || !isAbsolute(file)) return { ok: false, error: 'this task has no report file' }
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temp, `${JSON.stringify(checked.report, null, 2)}\n`)
    renameSync(temp, file)
    return { ok: true }
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // Nothing was left behind, or it cannot be removed either; the error below is the report.
    }
    return { ok: false, error: `cannot write the report file: ${errorLabel(error)}` }
  }
}

/** Open for reading without waiting for a FIFO's writer and without following a final symbolic link. */
const REPORT_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)

/**
 * Read the report file as it is on disk now. Only a regular file counts: the path is opened without
 * following a final symbolic link and without blocking, and at most `REPORT_MAX_BYTES + 1` bytes are
 * read, so a FIFO, a device, a directory or a symbolic link at the path (which the worker's shell can put
 * there) is no report and can neither block the stop gate nor make it read without end. The report tool
 * always renames a regular file into place, so a real report is never one of those.
 * @param {object} task The task.
 * @returns {object | null} The parsed report, or null when it is missing, not a regular file, too large
 *   or not a JSON object.
 */
export function readReport(task) {
  let fd
  try {
    fd = openSync(task.reportFile, REPORT_OPEN_FLAGS)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > REPORT_MAX_BYTES) return null
    const buffer = Buffer.alloc(REPORT_MAX_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length > REPORT_MAX_BYTES) return null
    const data = JSON.parse(buffer.toString('utf8', 0, length))
    return isPlainObject(data) ? data : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The descriptor is gone either way; the report decision above stands.
      }
    }
  }
}

/**
 * Whether a report is a valid blocked report: status `blocked` with a non-empty blocker.
 * @param {unknown} report Parsed report.
 * @returns {boolean} True for a valid blocked report.
 */
export function isBlockedReport(report) {
  return isPlainObject(report) && report.status === 'blocked' && isNonBlank(report.blocker)
}

/**
 * The short confirmation the report tool returns after a successful write.
 * @param {unknown} args The arguments that were just written.
 * @returns {string} One or two sentences for the model.
 */
export function reportConfirmation(args) {
  const status = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : ''
  return status === 'blocked'
    ? 'Blocked report filed. Stop working on this task and end your turn now.'
    : 'Report filed. The supervisor runs the task check itself to decide acceptance; end your turn when the check passes.'
}

// ---- running a check -------------------------------------------------------------------------

/**
 * Map a finished command to pass, fail or undetermined (ratchet's DESIGN.md section 4.1).
 * @param {{ code?: number | null, signal?: string | null, timedOut?: boolean, aborted?: boolean, spawnError?: unknown }} outcome
 *   What happened to the shell.
 * @param {readonly number[]} [undeterminedCodes] Exit codes that decide nothing; anything but a
 *   list means the default 124, 126, 127.
 * @returns {'pass' | 'fail' | 'undetermined'} The tri-state result; only exit code 0 is `pass`.
 */
export function classifyExit(outcome, undeterminedCodes) {
  const { code, signal, timedOut, aborted, spawnError } = outcome ?? {}
  if (spawnError || timedOut || aborted || signal) return 'undetermined'
  if (!Number.isInteger(code)) return 'undetermined'
  if (code === 0) return 'pass'
  const codes = Array.isArray(undeterminedCodes) ? undeterminedCodes : TASK_DEFAULTS.undeterminedCodes
  if (code >= 128 || codes.includes(code)) return 'undetermined'
  return 'fail'
}

/**
 * Environment for a check: the process environment without secret-looking names (any name
 * containing KEY, PASSWORD, SECRET or TOKEN) and without `DSH_*`, then the task's `env` on top.
 * @param {Record<string, string | undefined>} baseEnv The process environment.
 * @param {Record<string, string> | undefined} taskEnv The task file's `env`.
 * @returns {Record<string, string>} The child's environment.
 */
export function checkEnv(baseEnv, taskEnv) {
  const env = {}
  for (const [name, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV.test(name) || /^DSH_/i.test(name)) continue
    env[name] = value
  }
  return { ...env, ...(taskEnv ?? {}) }
}

/**
 * Signal a whole process group (on Windows, which has no groups, the single process).
 * @param {number | undefined} pid Process-group leader.
 * @param {NodeJS.Signals} [signal] Signal to send.
 * @param {string} [platform] `process.platform` value; a parameter for tests.
 * @returns {boolean} Whether a signal was delivered; false when the group is already gone.
 */
export function killGroup(pid, signal = 'SIGKILL', platform = process.platform) {
  // A pid of 0 or 1 would address our own group or every process; never signal those.
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(platform === 'win32' ? pid : -pid, signal)
    return true
  } catch {
    return false
  }
}

/**
 * Kill every process group still recorded as running a check.
 * @param {Set<number>} live Group leaders of running checks; emptied.
 * @returns {number} How many groups were signalled.
 */
export function killGroups(live) {
  let killed = 0
  for (const pid of live) {
    if (killGroup(pid, 'SIGKILL')) killed++
  }
  live.clear()
  return killed
}

const ANSI_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * Make command output safe to place in a message: no terminal escape sequences or control
 * characters, `\n` line ends, well-formed Unicode.
 * @param {string} text Raw output.
 * @returns {string} Cleaned output.
 */
export function cleanOutput(text) {
  return wellFormed(String(text).replace(ANSI_SEQUENCE, '').replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, ''))
}

/**
 * The last `limit` characters of cleaned output, without trailing whitespace.
 * @param {unknown} text Raw or already cleaned output.
 * @param {number} limit Maximum characters; 0 yields an empty string.
 * @returns {string} The tail.
 */
export function tailText(text, limit) {
  if (typeof text !== 'string' || !(limit > 0)) return ''
  const clean = cleanOutput(text).trimEnd()
  return clean.length <= limit ? clean : wellFormed(clean.slice(-limit))
}

/**
 * Run one check with the task's shell, environment and working directory, in its own process group.
 * The group gets SIGTERM, then SIGKILL after the grace, when the check times out or the signal
 * aborts; whatever is left of the group is killed once the shell has exited. Never rejects.
 * @param {object} task The task.
 * @param {{ id: string, cmd: string, timeoutSec: number }} check The check to run.
 * @param {{ signal?: AbortSignal, killGraceMs?: number, live?: Set<number>, baseEnv?: object, spawn?: Function }} [options]
 *   `signal` cancels the check, `live` records the running group leader, `baseEnv` and `spawn` are for tests.
 * @returns {Promise<{ id: string, cmd: string, state: 'pass' | 'fail' | 'undetermined', exitCode: number | null,
 *   signal: string | null, timedOut: boolean, aborted: boolean, error: string | null, tail: string, ms: number }>}
 *   The result; `tail` is the bounded end of stdout and stderr combined.
 */
export function runCheck(task, check, options = {}) {
  if (check.policy) {
    const collector = evidenceCollector(check.policy, { cwd: task.cwd })
    let pgid = null
    return runManagedCommand({ cmd: check.cmd, argv: check.policy.argv, cwd: task.cwd, timeoutSec: check.timeoutSec,
      env: { ...checkEnv(options.baseEnv ?? process.env, task.env), RATCHET_CHECK_RUN_ID: collector.runId },
      signal: options.signal, killGraceSeconds: (options.killGraceMs ?? DEFAULT_CONFIG.killGraceMs) / 1000,
      tailChars: task.outputTailChars, onData: collector.feed,
      onSpawn: (id) => { pgid = id; options.live?.add(id) },
    }).then((r) => ({ id: check.id, ...collector.finish(r) })).finally(() => { if (pgid !== null) options.live?.delete(pgid) })
  }

  const { signal, killGraceMs = DEFAULT_CONFIG.killGraceMs, live, baseEnv = process.env, spawn = nodeSpawn } = options
  const started = performance.now()
  const tailChars = task.outputTailChars ?? TASK_DEFAULTS.outputTailChars
  const tailBytes = Math.max(tailChars * 4, 1024)
  const timeoutSec = check.timeoutSec > 0 ? check.timeoutSec : TASK_DEFAULTS.checkTimeoutSec

  return new Promise(settlePromise => {
    const settle = fields => settlePromise({
      id: check.id,
      cmd: check.cmd,
      state: 'undetermined',
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      error: null,
      tail: '',
      ...fields,
      ms: Math.round(performance.now() - started),
    })

    if (signal?.aborted) return settle({ aborted: true })

    let child
    try {
      const shell = task.shell ?? TASK_DEFAULTS.shell
      child = spawn(shell[0], [...shell.slice(1), check.cmd], {
        cwd: task.cwd,
        env: checkEnv(baseEnv, task.env),
        detached: true, // its own process group, so the whole tree can be signalled
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      return settle({ error: errorLabel(error) })
    }

    const chunks = []
    let size = 0
    const collect = chunk => {
      chunks.push(chunk)
      size += chunk.length
      if (size > tailBytes * 2) {
        const kept = Buffer.concat(chunks).subarray(-tailBytes)
        chunks.length = 0
        chunks.push(kept)
        size = kept.length
      }
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', collect)
      stream?.on('error', () => { /* a broken pipe only shortens the tail */ })
    }

    let done = false
    let exited = null
    let spawnError = null
    let timedOut = false
    let aborted = false
    let terminating = false
    let timeoutTimer
    let graceTimer
    let lastTimer
    if (child.pid) live?.add(child.pid)

    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      clearTimeout(lastTimer)
      signal?.removeEventListener('abort', onAbort)
      // The exit handler already swept the group; this covers the paths with no exit status.
      if (exited === null) killGroup(child.pid, 'SIGKILL')
      live?.delete(child.pid)
      child.stdout?.destroy()
      child.stderr?.destroy()
      const outcome = { code: exited?.code ?? null, signal: exited?.signal ?? null, timedOut, aborted, spawnError }
      settle({
        state: classifyExit(outcome, task.undeterminedCodes),
        exitCode: outcome.code,
        signal: outcome.signal,
        timedOut,
        aborted,
        error: spawnError === null ? null : errorLabel(spawnError),
        tail: tailText(Buffer.concat(chunks).toString('utf8'), tailChars),
      })
    }

    // SIGTERM now, SIGKILL after the grace. A second reason to stop does not restart the grace.
    const terminate = () => {
      if (terminating) return
      terminating = true
      killGroup(child.pid, 'SIGTERM')
      // Cleared by the exit handler and by finish, so it only fires while the group is still running.
      graceTimer = setTimeout(() => {
        killGroup(child.pid, 'SIGKILL')
        lastTimer = setTimeout(finish, HARD_STOP_MS)
      }, killGraceMs)
    }

    function onAbort() {
      if (exited !== null) return // the shell has already ended; its exit status stands
      aborted = true
      terminate()
    }

    // Cleared by the exit handler, so it only fires while the shell is still running.
    timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, Math.min(timeoutSec * 1000, MAX_TIMER_MS))
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', error => {
      // An exit status, once there is one, decides; before that an error leaves nothing to decide on.
      if (done || exited !== null) return
      spawnError = error
      finish()
    })
    child.on('exit', (code, exitSignal) => {
      if (done) return
      // The shell's exit status decides, not its output pipes closing.
      exited = { code, signal: exitSignal }
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      clearTimeout(lastTimer)
      killGroup(child.pid, 'SIGKILL') // whatever the shell left behind in its group
      lastTimer = setTimeout(finish, DRAIN_MS)
    })
    child.on('close', () => {
      if (exited !== null) finish()
    })
  })
}

/**
 * Say in a few words how a check ended.
 * @param {object} result A `runCheck` result.
 * @returns {string} For example `exit code 1 after 2.3 s` or `timed out after 300 s`.
 */
export function describeResult(result) {
  const seconds = Number.isFinite(result?.ms) ? `${Math.round(result.ms / 100) / 10} s` : 'an unknown time'
  if (result?.error) return `could not run: ${result.error}`
  if (result?.aborted) return 'cancelled'
  if (result?.timedOut) return `timed out after ${seconds}`
  if (result?.signal) return `killed by ${result.signal} after ${seconds}`
  if (Number.isInteger(result?.exitCode)) return `exit code ${result.exitCode} after ${seconds}`
  return 'no exit status'
}

// ---- stop gate -------------------------------------------------------------------------------

/**
 * Word the steering message for a failing check: the command and the tail of its output.
 * @param {object} task The task.
 * @param {{ id: string, cmd: string }} check The check that failed.
 * @param {object} result Its `runCheck` result.
 * @param {number} used Continuations already used in this run.
 * @returns {string} The message text.
 */
export function failureMessage(task, check, result, used) {
  const limit = task.outputTailChars ?? TASK_DEFAULTS.outputTailChars
  const max = task.maxContinuations ?? TASK_DEFAULTS.maxContinuations
  const lines = [
    `The task is not done: its check still fails (continuation ${used + 1} of ${max}).`,
    '',
    `Command: ${clip(String(check?.cmd ?? ''), 2000)}`,
    `Result: ${describeResult(result)}`,
  ]
  if (limit > 0) {
    const tail = tailText(result?.tail, limit)
    lines.push('', tail === '' ? 'The command printed no output.' : `Last output:\n${tail}`)
  }
  lines.push('',
    'Fix the cause, run the command yourself, and stop only when it passes. Do not edit protected paths. '
    + `If you cannot make it pass, call ${REPORT_TOOL} with status "blocked" and say what blocks you.`)
  return lines.join('\n')
}

/**
 * Decide what happens when the root agent's turn is about to stop.
 *
 * A valid blocked report ends the turn, and so does a used-up continuation cap; in both cases no
 * check runs, because no result could change what happens. Otherwise the task's checks run in order
 * and the first one that does not pass decides: a failure continues the turn with a message, anything
 * undetermined ends the turn and never steers. The function does not change `state`; the caller
 * counts a continuation once it has steered.
 * @param {object} task The task.
 * @param {{ continuations: number }} state Run state: continuations used so far.
 * @param {(check: { id: string, cmd: string, timeoutSec: number }) => Promise<object> | object} runCheck
 *   Runs one check and resolves to `{ state: 'pass' | 'fail' | 'undetermined', tail?, ... }`.
 * @returns {Promise<{ action: 'continue', message: string } | { action: 'end', reason: 'pass' | 'undetermined' | 'blocked' | 'cap' }>}
 *   The decision.
 */
export async function onStop(task, state, runCheck) {
  if (isBlockedReport(readReport(task))) return { action: 'end', reason: 'blocked' }
  const used = Number.isInteger(state?.continuations) && state.continuations > 0 ? state.continuations : 0
  const max = task.maxContinuations ?? TASK_DEFAULTS.maxContinuations
  if (used >= max) return { action: 'end', reason: 'cap' }
  for (const check of task.checks ?? []) {
    let result
    try {
      result = await runCheck(check)
    } catch (error) {
      result = { state: 'undetermined', error: errorLabel(error) }
    }
    if (result?.state === 'pass') continue
    if (result?.state !== 'fail') return { action: 'end', reason: 'undetermined' }
    return { action: 'continue', message: failureMessage(task, check, result, used) }
  }
  return { action: 'end', reason: 'pass' }
}

// ---- host-facing helpers ---------------------------------------------------------------------

/**
 * Build a user message in the shape the agent loop expects (the shape `createUserMessage` in
 * dsh-llm produces): a fresh id, role `user`, one text block, and this plugin's own source kind.
 * @param {string} text Message text.
 * @param {string} summary One-line notice summary; cut to 120 characters.
 * @returns {{ id: string, role: 'user', content: { type: 'text', text: string }[], source: { kind: string, form: 'notice', summary: string } }}
 *   A deep-frozen message that is plain JSON.
 */
export function makeSteerMessage(text, summary) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: wellFormed(String(text)) }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: clip(wellFormed(String(summary)), SUMMARY_MAX_CHARS) },
  })
}

/**
 * Notice summary for a steering message.
 * @param {number} used Continuations used including this one.
 * @param {number} max The cap.
 * @returns {string} The summary.
 */
export function steerSummary(used, max) {
  return `Task check failed; continuation ${used} of ${max}`
}

/**
 * Whether an agent is a sub-agent, judged by its session header.
 * @param {object} agent Harness agent.
 * @returns {boolean} True when the header marks a subagent child.
 */
export function isSubAgent(agent) {
  const header = agent?.session?.header
  if (!isPlainObject(header)) return false
  return header.origin === 'subagent' || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0)
}

/**
 * Whether next-step input is already waiting for the agent, so the turn continues anyway.
 * @param {object} agent Harness agent.
 * @returns {boolean} True when the next-step inbox is not empty.
 */
export function hasPendingInput(agent) {
  const pending = agent?.inbox?.nextStep?.length
  return typeof pending === 'number' && pending > 0
}

/**
 * The value published as the plugin's service.
 * @param {object | null} task The loaded task, or null when inert.
 * @param {string} [reason] Why the plugin is inert.
 * @returns {object} A frozen, plain description of the plugin's state.
 */
export function serviceValue(task, reason = '') {
  return Object.freeze(task
    ? { name: PLUGIN_NAME, active: true, taskId: task.taskId, attempt: task.attempt }
    : { name: PLUGIN_NAME, active: false, reason })
}

/** Tool names whose `command` argument is a shell command. */
export const SHELL_TOOLS = Object.freeze(['bash', 'shell', 'exec', 'run_command'])

/**
 * The command guard (ratchet DESIGN.md section 7.8): a worker may not run a command the supervisor runs
 * itself after the attempt (the full regression suite) or one the configuration names. Each entry of
 * `task.deniedCommands` is `{ pattern, reason }`, `pattern` a regular expression matched against the
 * command with runs of white space folded to one space. An entry with `ownCheck: true` (the suite's command,
 * when the project selects tests: ratchet FLOW.md F11.8) does not deny the task's own check; every other
 * entry, the operator's list among them, denies it like any command.
 * @param {object} task the task file
 * @param {string} toolName
 * @param {unknown} args the call's arguments
 * @returns {{ allow: true } | { allow: false, message: string }}
 */
export function checkCommandCall(task, toolName, args) {
  if (!isPlainObject(task) || !Array.isArray(task.deniedCommands) || task.deniedCommands.length === 0) return { allow: true }
  if (!SHELL_TOOLS.includes(toolName) || !isPlainObject(args)) return { allow: true }
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : null
  if (command === null) return { allow: true }
  const folded = command.replace(/\s+/g, ' ').trim()
  const fold = (text) => String(text).replace(/\s+/g, ' ').trim()
  const ownCheck = Array.isArray(task.checks) && task.checks.some((check) => isPlainObject(check) && typeof check.cmd === 'string' && fold(check.cmd) === folded)
  for (const entry of task.deniedCommands) {
    if (!isPlainObject(entry) || typeof entry.pattern !== 'string') continue
    if (ownCheck && entry.ownCheck === true) continue
    let regex
    try {
      regex = new RegExp(entry.pattern)
    } catch {
      continue
    }
    if (regex.test(folded)) {
      const reason = typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason : 'the supervisor runs this itself after the attempt'
      return { allow: false, message: `ratchet-gate: this command is not run inside an attempt: ${reason}. Run the task's check (${clip(String(task.checks?.[0]?.cmd ?? 'see the brief'), 200)}) or only the specific failing tests instead.` }
    }
  }
  return { allow: true }
}

/**
 * The trespass refusal (ratchet FLOW.md F23): a call whose arguments name the supervisor's records or the
 * user's repository (`task.trespass`, which holds them as digests), `/.ratchet` or `heldout` is refused
 * before it runs, whatever the tool, with a message that names the worker's checkout. The supervisor's
 * monitor lets one refused call go and stops the try at the next.
 * @param {object} task The task.
 * @param {unknown} args The call's arguments (a raw string too), of any tool.
 * @returns {{ allow: true } | { allow: false, message: string }}
 */
export function checkTrespassCall(task, args) {
  if (!isPlainObject(task) || !isPlainObject(task.trespass) || typeof task.cwd !== 'string') return { allow: true }
  const message = refuseTrespass({ cwd: task.cwd, trespass: task.trespass }, args)
  return message === null ? { allow: true } : { allow: false, message }
}

// ---- after the pass, and notices before a limit (ratchet QUALITY.md Q14) ----------------------

/** The check tool. */
export const CHECK_TOOL = 'ratchet_run_check'
/** The plugin's own tools: never counted, never the subject of a notice. */
const OWN_TOOLS = Object.freeze([REPORT_TOOL, CHECK_TOOL])
/** The share of the attempt time after which the worker is told how much is left. */
const TIME_NOTICE_SHARE = 0.8

/**
 * What the budget after a pass and the notices remember during one run.
 * @param {number} [startedAtMs] When the run started; default now.
 * @returns {{ startedAtMs: number, checks: Map<string, 'pass' | 'fail'>, callsSincePass: number, repeats: Map<string, number>, told: Set<string> }}
 *   `checks`: the last state of every check the plugin ran; `callsSincePass`: the calls counted while
 *   the task stands passed; `repeats`: how often each call was made; `told`: the notices already given.
 */
export function createFocusState(startedAtMs = Date.now()) {
  return { startedAtMs, checks: new Map(), callsSincePass: 0, repeats: new Map(), told: new Set() }
}

/**
 * Whether the task stands passed: its own check last passed, and no check the plugin ran last failed.
 * @param {object} task The task.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @returns {boolean}
 */
export function standsPassed(task, focus) {
  const own = task.checks?.[0]?.id
  if (own === undefined || focus.checks.get(own) !== 'pass') return false
  for (const state of focus.checks.values()) if (state === 'fail') return false
  return true
}

/**
 * Record how a check ended. A change of the standing, either way, starts the count again; a result
 * that is neither pass nor fail says nothing and changes nothing.
 * @param {object} task The task.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @param {string} checkId The check that ran.
 * @param {unknown} state `pass`, `fail` or anything else.
 */
export function noteCheck(task, focus, checkId, state) {
  if (state !== 'pass' && state !== 'fail') return
  const before = standsPassed(task, focus)
  focus.checks.set(checkId, state)
  if (standsPassed(task, focus) !== before) focus.callsSincePass = 0
}

/**
 * End the standing on the operator's word (ratchet DESIGN.md section 11.5): guidance may ask for more
 * work, so a pass from before it arrived no longer settles the task. The next pass starts a new count.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 */
export function liftBudget(focus) {
  focus.checks.clear()
  focus.callsSincePass = 0
}

/**
 * The budget after a pass: count one tool call, and refuse it when it changes a file through a file
 * tool after more than `task.afterPassCalls` calls were made while the task stands passed.
 * @param {object} task The task.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @param {string} toolName Tool name.
 * @param {unknown} args The call's arguments.
 * @returns {{ allow: true } | { allow: false, message: string }}
 */
export function afterPassVerdict(task, focus, toolName, args) {
  const limit = task.afterPassCalls ?? 0
  if (limit <= 0 || OWN_TOOLS.includes(toolName) || !standsPassed(task, focus)) return { allow: true }
  focus.callsSincePass += 1
  if (focus.callsSincePass <= limit || writeTargets(toolName, args).length === 0) return { allow: true }
  return {
    allow: false,
    message: `ratchet-gate: the task's check passes, and you have made ${focus.callsSincePass - 1} tool calls since it did. `
      + `Further file changes are refused after ${limit}: a change made after a passing check is how accepted work gets broken. `
      + `If the task is done, file your report with ${REPORT_TOOL} and stop. `
      + `If something is still wrong, run a check with ${CHECK_TOOL}; a check that fails lifts this limit.`,
  }
}

/**
 * What the check tool adds to a result while the task stands passed and the budget is on.
 * @param {object} task The task.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @returns {string | null} Null when the budget is off or the task does not stand passed.
 */
export function passAdvice(task, focus) {
  const limit = task.afterPassCalls ?? 0
  if (limit <= 0 || !standsPassed(task, focus)) return null
  const left = Math.max(0, limit - focus.callsSincePass)
  return `The task's check passes and no check you ran fails. If your brief lists other checks, run them; then file your report with ${REPORT_TOOL} and stop. `
    + `After ${left} more tool call${left === 1 ? '' : 's'} further file changes are refused until a check fails.`
}

/** JSON with object keys in sorted order at every level, so equal arguments give equal text. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isPlainObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/**
 * The notice for a repeated call: count the call, and at half of the monitor's limit say once that the
 * same call was made that often. A file tool that writes, or a shell command not seen since the counts
 * last started, starts the counts again: after either, the same call may give a new result.
 * @param {object} task The task; `task.nudges.identicalCalls` is the number at which the run ends.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @param {string} toolName Tool name.
 * @param {unknown} args The call's arguments.
 * @returns {{ text: string, summary: string } | null}
 */
export function repeatNotice(task, focus, toolName, args) {
  const endsAt = task.nudges?.identicalCalls ?? 0
  if (endsAt <= 0 || typeof toolName !== 'string' || OWN_TOOLS.includes(toolName)) return null
  const key = `${toolName}\0${canonical(args)}`
  if (writeTargets(toolName, args).length > 0 || (SHELL_TOOLS.includes(toolName) && !focus.repeats.has(key))) focus.repeats.clear()
  const made = (focus.repeats.get(key) ?? 0) + 1
  focus.repeats.set(key, made)
  if (made !== Math.max(2, Math.ceil(endsAt / 2)) || focus.told.has(`repeat:${key}`)) return null
  focus.told.add(`repeat:${key}`)
  return {
    text: `You have now made the same ${toolName} call ${made} times, and nothing you did in between can have changed its result. `
      + `The supervisor ends a run at ${endsAt} identical calls. Use the result you already have, or try a different approach.`,
    summary: `The same ${toolName} call ${made} times; the run ends at ${endsAt}`,
  }
}

/** A duration for a notice: seconds below two minutes, else minutes. */
function showTime(seconds) {
  return seconds < 120 ? `${Math.round(seconds)} seconds` : `${Math.round(seconds / 60)} minutes`
}

/**
 * The notice for time: once, at the first call after 80% of the attempt time.
 * @param {object} task The task; `task.nudges.attemptSeconds` is the time limit of the run.
 * @param {ReturnType<typeof createFocusState>} focus The run's state.
 * @param {number} [nowMs] The time of the call; default now.
 * @returns {{ text: string, summary: string } | null}
 */
export function timeNotice(task, focus, nowMs = Date.now()) {
  const limit = task.nudges?.attemptSeconds ?? 0
  if (limit <= 0 || focus.told.has('time')) return null
  const elapsed = (nowMs - focus.startedAtMs) / 1000
  if (elapsed < TIME_NOTICE_SHARE * limit) return null
  focus.told.add('time')
  return {
    text: `About ${showTime(Math.max(0, limit - elapsed))} of this attempt's ${showTime(limit)} are left. `
      + `Get the task's check to pass and file your report with ${REPORT_TOOL}. Work that is unfinished when the time ends is judged as it stands.`,
    summary: 'Most of the attempt time is used',
  }
}

/**
 * Hand a notice to the agent as context for its next step. It does not start a turn. A host without
 * `inject`, or one that throws, gets nothing: a notice must never fail the tool call it rides on.
 * @param {object} agent Harness agent of the call.
 * @param {{ text: string, summary: string } | null} notice From `repeatNotice` or `timeNotice`.
 * @returns {boolean} Whether the notice was handed over.
 */
export function deliverNotice(agent, notice) {
  if (notice === null || typeof agent?.inject !== 'function') return false
  try {
    agent.inject(makeSteerMessage(notice.text, notice.summary))
    return true
  } catch {
    return false
  }
}

// ---- operator guidance (ratchet DESIGN.md section 11.5) ----------------------------------------------

/** `source.kind` of the operator's guidance in a turn. */
export const GUIDANCE_KIND = 'operator-guidance'

/**
 * The operator's messages waiting in the task's inbox for this try, oldest first: those that carry the
 * try's code (`guidanceCode`). A message with another code, or none, is never given. None when the task has
 * no inbox.
 * @param {object} task The loaded task.
 * @returns {{ id: string, text: string, code: string }[]}
 */
export function readInbox(task) {
  return task.inbox === null ? [] : messagesForTry(task.inbox, task.guidanceCode)
}

/**
 * One user message carrying the operator's waiting messages, each with the fixed line that says what it
 * is and the try's code (the same text a Claude worker gets).
 * @param {readonly { id: string, text: string, code: string }[]} entries At least one, from `readInbox`.
 * @returns {object} A deep-frozen message in the shape the agent loop expects.
 */
export function guidanceMessage(entries) {
  const ids = entries.map(entry => entry.id).join(', ')
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: wellFormed(entries.map(guidanceText).join('\n\n')) }],
    source: { kind: GUIDANCE_KIND, form: 'notice', summary: clip(`Guidance from the operator (${ids})`, SUMMARY_MAX_CHARS) },
  })
}

/**
 * Mark messages delivered in the inbox: the supervisor collects the receipts after the run.
 * @param {object} task The loaded task.
 * @param {readonly { id: string }[]} entries
 * @param {'dsh-pre-step' | 'dsh-turn-stopping'} via
 * @param {string} at ISO time.
 */
export function markGuidanceDelivered(task, entries, via, at) {
  for (const entry of entries) markDelivered(task.inbox, entry.id, { via, at })
}
