/**
 * Configuration (DESIGN.md sections 3 and 4): the defaults, strict validation, and loading.
 *
 * `.ratchet/config.json` is edited by a human, so validation is strict and specific: an unknown key, a
 * wrong type or an out-of-range value is an error that names the key path, and every problem found is
 * reported at once. The result of a successful validation is the user's values merged over the defaults,
 * deep-frozen.
 */
import { isPlainObject } from './records.mjs'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RatchetError } from './errors.mjs'
import { parseJson, readTextIfExists } from './fsx.mjs'
import { matchAny, validateGlob } from './globs.mjs'
import { presetBlock } from './presets.mjs'

/**
 * Freeze an object or array and everything reachable from it.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/**
 * The default configuration, exactly as the config block of DESIGN.md section 4. Deep-frozen. Note that
 * the defaults alone do not validate (`roles.verifier` is null while `verification.mode` is "required");
 * `initConfig` produces the file a new project starts with.
 */
export const DEFAULTS = deepFreeze({
  version: 1,
  authorization: { mode: 'human' },
  mainBranch: 'main',
  integrationBranch: 'ratchet/integration',
  worktreeRoot: '',
  shell: ['/bin/sh', '-c'],
  env: {},
  project: {
    protected: [],
    setup: { cmd: '', timeoutSec: 600 },
    contractPreflight: { cmd: '', timeoutSec: 60 },
    regression: {
      cmd: '', timeoutSec: 1200, format: 'exit', passCountRegex: '', recheckBaseline: true, retired: [], migration: null,
      schedule: 'every-attempt', batch: { minutes: 60, accepted: 5 }, select: null, jobs: null, onForeign: 'hold',
    },
    // FLOW.md F8.5: measuring commands run as jobs; none by default.
    budgets: [],
  },
  checks: {},
  evidence: { watches: [] },
  execution: { key: '', leaseRoot: '', slots: 1, memoryBudgetMiB: 0, backend: 'process', memoryMiB: 0, maxProcesses: 0, cpuPercent: 0, leaseSeconds: 30 },
  mission: { enforce: false, requirements: {}, minimumHours: 0 },
  goal: { doneCmd: '', timeoutSec: 600, onEdit: 'keep-approved' },
  roles: { worker: [], planner: null, verifier: null, auditor: null, coach: null, manager: null },
  manager: { intervalMinutes: 60, timeoutSec: 600, maxActions: 5, maxRecoveriesPerTask: 2, readyTarget: 3, incidentMinutes: 0 },
  coach: { timeoutSec: 600, maxPerTask: 3 },
  runners: {},
  attempts: { perTier: 2, retryFrom: 'base', maxRebaseRetries: 2, blockedEscalatesTierFirst: true, reuseReadmission: true },
  limits: {
    attemptSeconds: 2700,
    maxChangedLines: 800,
    maxChangedFiles: 40,
    maxFileBytes: 1000000,
    maxChangedBytes: 5000000,
    maxOutputBytes: 20000000,
    forbiddenPaths: ['.ratchet/**'],
    outputTailChars: 4000,
    onTamper: 'restore',
    onStrayFiles: 'reject',
    onOutOfScope: 'reject',
    workerDeniedCommands: [],
    operatorFilesReadOnly: false,
    onOperatorEdit: 'restore',
    // FLOW.md F17.1: state.json, the task records and the integration branch changed outside ratchet.
    onOutsideEdit: 'halt',
    // FLOW.md F17.5: the supervisor killed while the same task ran, tick after tick.
    onCrashLoop: 'halt',
    roleRetries: 2,
    // FLOW.md F25.2: the notice paused-long after a pause without a time limit lasts this long (null: never).
    pauseNoticeMinutes: 60,
  },
  monitor: {
    failureFamilyKillAt: 0,
    jobAwareStall: false,
    identicalCallKillAt: 6,
    identicalErrorKillAt: 5,
    stallSeconds: 1200,
    silenceSeconds: 1800,
    pollSeconds: 15,
    killGraceSeconds: 10,
  },
  tick: { maxSeconds: 3300, maxAttempts: 4 },
  parallel: { max: 1, pipeline: false, inFlight: 3, serializePaths: [], appendOnlyPaths: [] },
  verification: {
    mode: 'required',
    maxRounds: 2,
    onUnreproduced: 'flag',
    timeoutSec: 1200,
    canary: { required: true, maxAgeHours: 24 },
    routine: { runner: null, maxLines: 150 },
    sample: 1,
    lateFindings: 'block',
    deferFromRound: 2,
    maxDeferred: 3,
    // FLOW.md F6: what a reviewer may say besides a counterexample, and where its doubts go.
    observations: 'off',
    ambiguities: 'keep',
  },
  audit: { everyTicks: 5, everyAccepted: 5, timeoutSec: 1200, onCritical: 'replan' },
  plan: { readyTarget: 0, maxPending: 10, auto: false, autoWhenEmpty: false, maxTasks: 5, approval: 'human', timeoutSec: 1800, limits: { maxScopeGlobs: 0, maxGoalChars: 0, maxAcceptance: 0 }, maxRefusedPlans: 3 },
  brief: { goalMaxChars: 4000, decisionsMaxChars: 6000, layout: 'classic', priorAttempts: 3 },
  humanQueue: { maxAwaitingReview: 5, maxOpenEscalations: 3, onFull: 'notice' },
  progress: { noProgressFailedAttempts: 8, noProgressDistinctTasks: 1, onNoProgress: 'notice', areas: {} },
  sizing: { importCheck: true, splitAfter: 2, review: 'off', sample: 10, suspectAfter: 2, budget: { toolCalls: null, outputTokens: null } },
  testFixes: { approval: 'human', controls: {} },
  budget: { frontier: { reserveCalls: 0, reserveUsd: 0, maxCallsPerDay: 40, maxUsdPerDay: 20, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.5 } },
  plugin: { maxContinuations: 3, scopeGuard: false, afterPassCalls: 0, nudges: false },
  // FLOW.md F17.4: how often a halt is reported and notified again while it lasts (0: every tick, no reminder).
  notify: { cmd: '', haltRepeatMinutes: 30, stallMinutes: 0 },
  journal: { maxBytes: 5000000, keep: 5 },
  checkpoint: { maxChars: 8000 },
  retention: { evidenceDays: 30, keepFailedWorktrees: false },
  exit: { undeterminedCodes: [124, 126, 127] },
  lint: { tasks: 'off' },
  health: { include: ['**'], exclude: [], maxFileLines: 400, clone: { mode: 'mild', minLines: 8, minTokens: 60 } },
  stewardship: {
    enabled: false,
    maxPending: 2,
    maxShare: 0.15,
    shareWindow: 20,
    refactor: { enabled: true, minProtection: 0.6 },
    tests: { enabled: true, approval: 'reviewer', repeat: 3, map: [] },
    mutation: { sample: 8, maxSeconds: 600, maxSuiteSeconds: 120, seed: 1 },
  },
  commands: { inbox: 'off' },
  // FLOW.md F7: rulings as records, scoped; off keeps DECISIONS.md as the one text every prompt carries.
  rulings: { scoped: false },
  // FLOW.md F4.5: the requirement audit; both schedules 0 means only `ratchet audit requirements` runs it.
  requirementAudit: { everyAccepted: 0, everyTicks: 0, rerun: 0, auditor: false, maxProposals: 2 },
  // FLOW.md F5.3: the worker's report fields open and notVerified, described in the brief, quoted to the reviewer.
  reportGaps: { brief: false, reviewer: false },
  // FLOW.md F3: areas; off keeps admission and dispatch as they were.
  areas: { enforce: 'off' },
  // FLOW.md F8: the flaky ledger; off runs every check once, as before.
  flaky: { mode: 'off', judge: 'rerun', taskAt: 3, repeat: 10, outputChars: 4000, keep: 10 },
  // FLOW.md F8.5: consecutive results over a bound that make one task.
  budgets: { overRuns: 3 },
  // FLOW.md F12: a plan that proposes nothing is a claim that the goal is met; off counts it as a failed plan.
  goalClaims: { mode: 'off', handbacks: 2 },
  // FLOW.md F13: commands an agent runs get no input, and a review that said its last word ends.
  agentCommands: { contain: 'off', commandTimeoutSec: 120, afterFinalSec: 30 },
  // FLOW.md F14: planned work names the requirements it serves; accepted work can be linked to them.
  requirementLinks: { mode: 'off' },
  tests: {
    catalogue: 'off',
    kinds: [],
    cost: { fastSec: 5, slowSec: 60 },
    stability: { window: 50 },
    results: { record: 'on', keepDays: 30, forgetAfterRuns: 20 },
    brief: { block: 'off', maxChars: 600, maxTests: 5, budgetSec: 120 },
    fullSuiteCheck: 'allow',
  },
})

/** Runner presets. */
export const RUNNER_PRESETS = Object.freeze(['dsh', 'claude', 'command'])

/** Stream formats a runner's stdout can be parsed as. */
export const RUNNER_FORMATS = Object.freeze(['dsh-json', 'claude-stream-json', 'text'])

/**
 * Defaults applied to a runner definition, per preset. `profile` (dsh), `model` (claude), and `argv` and
 * `format` (command) have no default: a runner is pinned by its definition, never by a tool's default.
 */
export const RUNNER_DEFAULTS = deepFreeze({
  command: { frontier: false, env: {}, stdin: 'prompt' },
  dsh: {
    frontier: false,
    env: {},
    format: 'dsh-json',
    dshBin: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    patches: [],
    permissionMode: 'workspace-write',
    approvalPolicy: 'never',
    addDirs: [],
    requireCleanStart: true,
    followModel: null,
  },
  claude: {
    frontier: false,
    env: {},
    format: 'claude-stream-json',
    claudeBin: 'claude',
    permissionMode: '',
    allowedTools: [],
    extraArgs: [],
  },
})

const INVALID = Symbol('invalid')
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const RESERVED_BRANCH_AREAS = ['ratchet/task', 'ratchet/contract', 'ratchet/wip']

/**
 * A short rendering of a value for an error message.
 * @param {unknown} value
 * @returns {string}
 */
function show(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'nothing'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return JSON.stringify(value.length > 60 ? `${value.slice(0, 57)}...` : value)
  if (typeof value === 'object') return 'an object'
  return String(value)
}

/**
 * Join a key onto a key path.
 * @param {string} path
 * @param {string} key
 * @returns {string}
 */
function at(path, key) {
  return path === '' ? key : `${path}.${key}`
}

/**
 * Record a problem and return the INVALID marker.
 * @param {{ path: string, message: string }[]} problems
 * @param {string} path
 * @param {string} message
 * @returns {symbol}
 */
function bad(problems, path, message) {
  problems.push({ path, message })
  return INVALID
}

/**
 * Validator for a string.
 * @param {{ nonEmpty?: boolean, check?: (value: string) => string | null }} [rules] `check` returns the
 *   reason a value is unacceptable, or null
 */
function str({ nonEmpty = false, check } = {}) {
  return (value, path, problems) => {
    if (typeof value !== 'string') return bad(problems, path, `expected a string, got ${show(value)}`)
    if (nonEmpty && value === '') return bad(problems, path, 'must not be empty')
    if (value.includes('\0')) return bad(problems, path, 'must not contain a NUL character')
    const why = check ? check(value) : null
    return why ? bad(problems, path, why) : value
  }
}

/** Validator for a boolean. */
function bool(value, path, problems) {
  return typeof value === 'boolean' ? value : bad(problems, path, `expected true or false, got ${show(value)}`)
}

/**
 * Validator for a number.
 * @param {{ min?: number, max?: number, integer?: boolean, positive?: boolean, positiveNote?: string }} [rules]
 */
function num({ min = 0, max = Number.MAX_SAFE_INTEGER, integer = false, positive = false, positiveNote = '' } = {}) {
  const noun = integer ? 'an integer' : 'a number'
  return (value, path, problems) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return bad(problems, path, `expected ${noun}, got ${show(value)}`)
    if (integer && !Number.isInteger(value)) return bad(problems, path, `expected an integer, got ${show(value)}`)
    if (positive && !(value > 0)) return bad(problems, path, `must be greater than 0${positiveNote}, got ${show(value)}`)
    if (value < min) return bad(problems, path, `must be at least ${min}, got ${show(value)}`)
    if (value > max) return bad(problems, path, `must be at most ${max}, got ${show(value)}`)
    return value
  }
}

/** Validator for an integer in a range. */
function int(rules = {}) {
  return num({ ...rules, integer: true })
}

/** A duration in seconds: a non-negative number, fractions allowed; 0 has a meaning given by the key. */
const duration = num({ min: 0 })

/** A duration for which 0 is an error: every `timeoutSec`, `attemptSeconds`, `pollSeconds`, `tick.maxSeconds`. */
const positiveDuration = num({ positive: true, positiveNote: ' (0 is not allowed here)' })

/**
 * Validator for one of a fixed set of strings.
 * @param {...string} choices
 */
function oneOf(...choices) {
  const list = choices.map((c) => JSON.stringify(c)).join(', ')
  return (value, path, problems) =>
    choices.includes(value) ? value : bad(problems, path, `expected one of ${list}, got ${show(value)}`)
}

/**
 * Validator for a value that may be null.
 * @param {Function} inner
 */
function nullable(inner) {
  return (value, path, problems) => (value === null ? null : inner(value, path, problems))
}

/**
 * Validator for an array whose items all pass `item`.
 * @param {Function} item
 * @param {{ minLength?: number }} [rules]
 */
function arr(item, { minLength = 0 } = {}) {
  return (value, path, problems) => {
    if (!Array.isArray(value)) return bad(problems, path, `expected an array, got ${show(value)}`)
    if (value.length < minLength) return bad(problems, path, `must have at least ${minLength} item${minLength === 1 ? '' : 's'}`)
    let ok = true
    const out = value.map((entry, index) => {
      const checked = item(entry, `${path}[${index}]`, problems)
      if (checked === INVALID) ok = false
      return checked
    })
    return ok ? out : INVALID
  }
}

/**
 * Validator for an object with any keys whose values all pass `item` (for example `progress.areas`).
 * @param {Function} item
 */
function dict(item) {
  return (value, path, problems) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad(problems, path, `expected an object, got ${show(value)}`)
    let ok = true
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      const checked = item(entry, at(path, key), problems)
      if (checked === INVALID) ok = false
      out[key] = checked
    }
    return ok ? out : INVALID
  }
}

/**
 * Validator for an object with a fixed set of keys. Unknown keys are errors naming the key path. Keys
 * that are absent stay absent (defaults are merged in afterwards).
 * @param {Record<string, Function>} shape
 */
function obj(shape) {
  return (value, path, problems) => {
    if (!isPlainObject(value)) return bad(problems, path, `expected an object, got ${show(value)}`)
    let ok = true
    const out = {}
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(shape, key)) {
        bad(problems, at(path, key), 'unknown key')
        ok = false
        continue
      }
      const checked = shape[key](value[key], at(path, key), problems)
      if (checked === INVALID) ok = false
      else out[key] = checked
    }
    return ok ? out : INVALID
  }
}

/**
 * Validator for `project.regression.select` (FLOW.md F11.7): null, `{ cmd, script, timeoutSec? }` or
 * `{ map: [{ paths, targets }] }`. `script` is the repository path of the file the command runs; the done
 * gate runs it as the base commit has it, and `crossChecks` requires it to be protected.
 */
function selector(value, path, problems) {
  if (value === null) return null
  if (!isPlainObject(value)) return bad(problems, path, `expected null, { cmd, script, timeoutSec } or { map }, got ${show(value)}`)
  if (Object.hasOwn(value, 'cmd') === Object.hasOwn(value, 'map')) return bad(problems, path, 'takes either cmd (with its script) or map')
  const checked = obj({
    cmd: str({ nonEmpty: true }),
    script: str({ nonEmpty: true }),
    runner: arr(str({ nonEmpty: true }), { minLength: 1 }),
    timeoutSec: positiveDuration,
    map: arr(obj({ paths: arr(glob, { minLength: 1 }), targets: arr(str({ nonEmpty: true }), { minLength: 1 }) }), { minLength: 1 }),
  })(value, path, problems)
  if (checked === INVALID) return INVALID
  if (checked.map !== undefined && checked.map.some((entry) => !Array.isArray(entry.paths) || !Array.isArray(entry.targets))) return bad(problems, at(path, 'map'), 'every entry needs paths and targets')
  // The test runner's own files (the suite command's script, package.json, its configuration): protected,
  // so no worker can make a selected run pass by testing nothing.
  if (!Array.isArray(checked.runner)) return bad(problems, at(path, 'runner'), "is required: the test runner's own files (the suite command's script, package.json, its configuration), under project.protected")
  if (checked.cmd === undefined) return { map: checked.map, runner: checked.runner }
  if (typeof checked.script !== 'string') return bad(problems, at(path, 'script'), "is required with cmd: the repository path of the selector's script, under project.protected")
  if (checked.script.startsWith('/') || checked.script.split('/').includes('..')) return bad(problems, at(path, 'script'), `must be a path inside the repository, got ${show(checked.script)}`)
  if (checked.cmd.includes('#') || !checked.cmd.split(/\s+/).includes(checked.script)) return bad(problems, at(path, 'cmd'), `must run its script ${show(checked.script)} as a word of the command, with no comment`)
  return { cmd: checked.cmd, script: checked.script, runner: checked.runner, timeoutSec: checked.timeoutSec ?? 120 }
}

/** Validator for a rule of `tests.kinds` (FLOW.md F11.2): `match` and `kind` are required, `needs` is optional. */
function kindRule(value, path, problems) {
  const checked = obj({ match: glob, kind: oneOf('unit', 'integration', 'browser', 'device'), needs: arr(oneOf('browser', 'display', 'gpu', 'network', 'model')) })(value, path, problems)
  if (checked === INVALID) return INVALID
  for (const key of ['match', 'kind']) {
    if (!Object.hasOwn(checked, key)) return bad(problems, at(path, key), 'is required')
  }
  return checked
}

/** Validator for a map of environment variables: names to string values. */
function envMap(value, path, problems) {
  if (!isPlainObject(value)) return bad(problems, path, `expected an object of NAME: "value" pairs, got ${show(value)}`)
  let ok = true
  const out = {}
  for (const name of Object.keys(value)) {
    const where = at(path, name)
    if (name === '' || name === '__proto__' || name.includes('=') || name.includes('\0')) {
      bad(problems, where, 'is not a usable environment variable name')
      ok = false
    } else if (typeof value[name] !== 'string') {
      bad(problems, where, `expected a string, got ${show(value[name])}`)
      ok = false
    } else if (value[name].includes('\0')) {
      bad(problems, where, 'must not contain a NUL character')
      ok = false
    } else {
      out[name] = value[name]
    }
  }
  return ok ? out : INVALID
}

/** Validator for one glob of the section 4 dialect. */
function glob(value, path, problems) {
  const why = validateGlob(value)
  return why === null ? value : bad(problems, path, `${why}, got ${show(value)}`)
}

/** Why a string is not one literal repository path (`parallel.serializePaths`, `parallel.appendOnlyPaths`), or null. */
function literalPath(path) {
  return validateGlob(path) ?? (/[*?]/.test(path) ? 'must be a literal repository path' : null)
}

/**
 * Why a string is not usable as a git branch name, or null. Follows the rules of `git check-ref-format`.
 * @param {string} name
 * @returns {string | null}
 */
function branchProblem(name) {
  if (name.startsWith('-')) return 'a branch name must not start with "-"'
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return 'a branch name must not contain spaces, control characters or any of ~ ^ : ? * [ \\'
  if (name.includes('..') || name.includes('@{') || name === '@') return 'a branch name must not contain ".." or "@{" or be "@"'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return 'a branch name must not start or end with "/" or contain "//"'
  if (name.endsWith('.')) return 'a branch name must not end with "."'
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'no component of a branch name may start with "."'
    if (part.endsWith('.lock')) return 'no component of a branch name may end with ".lock"'
  }
  return null
}

/**
 * Why a string is not usable as `mainBranch`, or null. The `ratchet/` namespace belongs to ratchet.
 * @param {string} name
 * @returns {string | null}
 */
function mainBranchProblem(name) {
  const basic = branchProblem(name)
  if (basic) return basic
  if (name === 'ratchet' || name.startsWith('ratchet/')) return 'must not be in the "ratchet/" branch namespace, which ratchet owns'
  return null
}

/**
 * Why a string is not usable as `integrationBranch`, or null. Every branch ratchet writes is under
 * `ratchet/` (section 2), and the task, contract and wip areas are taken.
 * @param {string} name
 * @returns {string | null}
 */
function integrationBranchProblem(name) {
  const basic = branchProblem(name)
  if (basic) return basic
  if (!name.startsWith('ratchet/')) return 'must be in the "ratchet/" branch namespace (ratchet never writes a branch outside it)'
  for (const area of RESERVED_BRANCH_AREAS) {
    if (name === area || name.startsWith(`${area}/`)) return `must not be "${area}" or under it (reserved for ratchet's own refs)`
  }
  return null
}

/**
 * Why a string is not a usable regular expression source, or null. The empty string is allowed (unset).
 * @param {string} source
 * @returns {string | null}
 */
function regexProblem(source) {
  if (source === '') return null
  try {
    new RegExp(source)
    return null
  } catch (error) {
    return `is not a valid regular expression: ${error.message}`
  }
}

/**
 * Number of capture groups in a regular expression source.
 * @param {string} source a valid regular expression source
 * @returns {number}
 */
function captureGroups(source) {
  return new RegExp(`${source}|`).exec('').length - 1
}

/** @param {string} value */
function absolutePathProblem(value) {
  return isAbsolute(value) ? null : 'must be an absolute path'
}

/** @param {string} value */
function worktreeRootProblem(value) {
  return value.startsWith('~') ? 'must be an absolute path, a path relative to the repository, or "" for the default ("~" is not expanded)' : null
}

const runnerName = str({ nonEmpty: true })

/** Keys every runner may carry, whatever its preset. */
const RUNNER_COMMON = {
  preset: oneOf(...RUNNER_PRESETS),
  frontier: bool,
  env: envMap,
  // Section 9.10: where the model runs, in words for the progress page.
  where: str(),
  capacityKey: str(),
  // FLOW.md F6.1: the runner can read the image files it is pointed to; only such a reviewer is given a look.
  vision: bool,
  // FLOW.md F21.4: runners the owner lists, in order, to serve while this one's provider is unavailable.
  fallback: arr(str({ nonEmpty: true })),
  // FLOW.md F21.1: further messages (regular expressions) that mean this runner's provider stopped serving.
  limitMessages: arr(str({ nonEmpty: true, check: regexProblem })),
}

/** Keys specific to each preset. */
const RUNNER_SPECIFIC = {
  command: {
    argv: arr(str(), { minLength: 1 }),
    format: oneOf(...RUNNER_FORMATS),
    stdin: oneOf('prompt', 'none'),
  },
  dsh: {
    format: oneOf('dsh-json'),
    dshBin: str({ nonEmpty: true }),
    profile: str(),
    patches: arr(str({ nonEmpty: true, check: absolutePathProblem })),
    permissionMode: str({ nonEmpty: true }),
    approvalPolicy: oneOf('ask', 'never'),
    addDirs: arr(str({ nonEmpty: true, check: absolutePathProblem })),
    requireCleanStart: bool,
    followModel: nullable(str({ nonEmpty: true })),
  },
  claude: {
    format: oneOf('claude-stream-json'),
    claudeBin: str({ nonEmpty: true }),
    model: str(),
    permissionMode: str(),
    allowedTools: arr(str({ nonEmpty: true })),
    extraArgs: arr(str()),
  },
}

/**
 * Which presets define a runner key.
 * @param {string} key
 * @returns {string[]}
 */
function presetsWithKey(key) {
  return RUNNER_PRESETS.filter((preset) => Object.hasOwn(RUNNER_SPECIFIC[preset], key))
}

/**
 * Validate one runner definition and apply its preset's defaults.
 * @param {unknown} value
 * @param {string} path
 * @param {{ path: string, message: string }[]} problems
 * @returns {object | symbol} the normalized runner, or INVALID
 */
function runner(value, path, problems) {
  if (!isPlainObject(value)) return bad(problems, path, `expected a runner definition (an object), got ${show(value)}`)
  if (!Object.hasOwn(value, 'preset')) return bad(problems, at(path, 'preset'), 'is required ("dsh", "claude" or "command")')
  const preset = RUNNER_COMMON.preset(value.preset, at(path, 'preset'), problems)
  if (preset === INVALID) return INVALID
  const shape = { ...RUNNER_COMMON, ...RUNNER_SPECIFIC[preset] }
  let ok = true
  const given = {}
  for (const key of Object.keys(value)) {
    const where = at(path, key)
    if (!Object.hasOwn(shape, key)) {
      const owners = presetsWithKey(key)
      const message = owners.length === 0
        ? 'unknown key'
        : `not valid for preset "${preset}" (it belongs to preset ${owners.map((o) => `"${o}"`).join(' and ')})`
      bad(problems, where, message)
      ok = false
      continue
    }
    const checked = shape[key](value[key], where, problems)
    if (checked === INVALID) ok = false
    else given[key] = checked
  }
  for (const [key, message] of missingRunnerKeys(preset, value, given)) {
    bad(problems, at(path, key), message)
    ok = false
  }
  if (!ok) return INVALID
  return { preset, ...structuredClone(RUNNER_DEFAULTS[preset]), ...given }
}

/**
 * The keys a runner of this preset must set and does not: `argv` and `format` for `command`, a non-empty
 * `profile` for `dsh`, a non-empty `model` for `claude`.
 * @param {string} preset
 * @param {object} value the raw runner definition
 * @param {object} given its keys that validated
 * @returns {[string, string][]} `[key, message]` pairs
 */
function missingRunnerKeys(preset, value, given) {
  const pinned = "runners are pinned, never left to a tool's default"
  const missing = []
  if (preset === 'command') {
    if (!Object.hasOwn(value, 'argv')) missing.push(['argv', 'a "command" runner needs argv (the program and its arguments)'])
    else if (given.argv && given.argv[0] === '') missing.push(['argv[0]', 'the program name must not be empty'])
    if (!Object.hasOwn(value, 'format')) missing.push(['format', 'a "command" runner needs format ("dsh-json", "claude-stream-json" or "text")'])
  }
  if (preset === 'dsh' && (!Object.hasOwn(value, 'profile') || value.profile === '')) {
    missing.push(['profile', `a "dsh" runner needs a non-empty profile (${pinned})`])
  }
  if (preset === 'claude' && (!Object.hasOwn(value, 'model') || value.model === '')) {
    missing.push(['model', `a "claude" runner needs a non-empty model (${pinned})`])
  }
  return missing
}

/** Validator for the `runners` map: runner name to definition. */
function runnersMap(value, path, problems) {
  if (!isPlainObject(value)) return bad(problems, path, `expected an object of runner definitions, got ${show(value)}`)
  let ok = true
  const out = {}
  for (const name of Object.keys(value)) {
    const where = at(path, name)
    if (!RUNNER_NAME.test(name)) {
      bad(problems, where, 'a runner name is 1 to 64 characters from A-Z a-z 0-9 _ . - and starts with a letter or digit')
      ok = false
      continue
    }
    const checked = runner(value[name], where, problems)
    if (checked === INVALID) ok = false
    else out[name] = checked
  }
  return ok ? out : INVALID
}

/** Opt-in repository evidence manifests; every watch must be bounded and independently actionable. */
function evidenceWatches(value, path, problems) {
  if (!Array.isArray(value) || value.length > 32) return bad(problems, path, 'expected an array of at most 32 watches')
  const validate = obj({
    id: str({ nonEmpty: true, check: (text) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(text) ? null : 'must be a short identifier' }),
    manifest: str({ nonEmpty: true, check: (text) => text.length > 1024 ? 'must be at most 1024 characters' : literalPath(text) }),
    sourceDependencies: arr(glob, { minLength: 1 }),
    optionalSourceDependencies: arr(glob),
    refreshGoal: str({ nonEmpty: true, check: (text) => text.length <= 500 ? null : 'must be at most 500 characters' }),
  })
  const out = []
  const seen = new Set()
  let valid = true
  for (const [index, watch] of value.entries()) {
    const where = `${path}[${index}]`
    const parsed = validate(watch, where, problems)
    if (parsed === INVALID) { valid = false; continue }
    for (const field of ['id', 'manifest', 'sourceDependencies', 'refreshGoal']) {
      if (!Object.hasOwn(parsed, field)) { bad(problems, at(where, field), 'is required'); valid = false }
    }
    const patterns = [...(parsed.sourceDependencies ?? []), ...(parsed.optionalSourceDependencies ?? [])]
    if (patterns.length > 32 || patterns.some((pattern) => pattern.length > 1024)) {
      bad(problems, at(where, 'sourceDependencies'), 'must contain at most 32 required and optional patterns of at most 1024 characters'); valid = false
    }
    if (seen.has(parsed.id)) { bad(problems, at(where, 'id'), 'must be unique'); valid = false }
    seen.add(parsed.id)
    out.push(parsed)
  }
  return valid ? out : INVALID
}

/** A bounded, unambiguous file-retirement registry sealed in project configuration. */
function migrationRetiredFiles(value, path, problems) {
  if (!Array.isArray(value) || value.length > 1000) return bad(problems, path, 'expected an array of at most 1000 retired files')
  const validate = obj({ path: str({ nonEmpty: true, check: literalPath }),
    sha256: str({ nonEmpty: true, check: (text) => /^[a-f0-9]{64}$/.test(text) ? null : 'must be a lowercase SHA-256' }) })
  const result = []
  const seen = new Set()
  let valid = true
  for (const [index, entry] of value.entries()) {
    const where = `${path}[${index}]`
    const parsed = validate(entry, where, problems)
    if (parsed === INVALID) { valid = false; continue }
    if (!parsed.path || !parsed.sha256 || seen.has(parsed.path)) {
      bad(problems, where, 'path and sha256 are required and paths must be unique')
      valid = false
      continue
    }
    seen.add(parsed.path)
    result.push(parsed)
  }
  return valid ? result : INVALID
}

/** Exact operator-approved manifest and replacement blobs for candidate-scoped retirement. */
function approvedMigrations(value, path, problems) {
  if (!Array.isArray(value) || value.length > 1000) return bad(problems, path, 'expected at most 1000 approved migrations')
  const entry = obj({ path: str({ nonEmpty: true, check: literalPath }),
    sha256: str({ nonEmpty: true, check: (text) => /^[a-f0-9]{64}$/.test(text) ? null : 'must be a lowercase SHA-256' }),
    replacements: migrationRetiredFiles, inputs: migrationRetiredFiles })
  let valid = true
  const seen = new Set()
  const result = []
  for (const [index, item] of value.entries()) {
    const parsed = entry(item, path + '[' + index + ']', problems)
    if (parsed === INVALID) { valid = false; continue }
    if (!parsed.path?.endsWith('.migration.json') || !parsed.sha256 || !parsed.replacements?.length || !Array.isArray(parsed.inputs) || seen.has(JSON.stringify(parsed))) {
      bad(problems, path + '[' + index + ']', 'a .migration.json path, sha256, nonempty replacements and an explicit inputs array are required; approvals must be unique')
      valid = false
      continue
    }
    seen.add(JSON.stringify(parsed))
    result.push(parsed)
  }
  return valid ? result : INVALID
}

/** The shape of the whole file. Mirrors DEFAULTS key for key. */
const CONFIG = obj({
  version: (value, path, problems) => (value === 1 ? 1 : bad(problems, path, `must be 1, got ${show(value)}`)),
  authorization: obj({ mode: oneOf('project', 'human') }),
  mainBranch: str({ nonEmpty: true, check: mainBranchProblem }),
  integrationBranch: str({ nonEmpty: true, check: integrationBranchProblem }),
  worktreeRoot: str({ check: worktreeRootProblem }),
  shell: arr(str({ nonEmpty: true }), { minLength: 1 }),
  env: envMap,
  project: obj({
    protected: arr(glob),
    setup: obj({ cmd: str(), timeoutSec: positiveDuration }),
    contractPreflight: obj({ cmd: str(), timeoutSec: positiveDuration }),
    regression: obj({
      cmd: str(),
      timeoutSec: positiveDuration,
      format: oneOf('exit', 'count', 'tap'),
      passCountRegex: str({ check: regexProblem }),
      recheckBaseline: bool,
      // RR-29: TAP test descriptions an operator retired from the suite; a comparison neither needs nor counts them.
      retired: arr(str({ nonEmpty: true })),
      migration: nullable(obj({ cmd: str({ nonEmpty: true }), timeoutSec: positiveDuration, baseline: str({ nonEmpty: true }), retiredFiles: migrationRetiredFiles, approvedMigrations })),
      // Section 7.10: the full suite in every done gate, or in batches on the accepted work.
      schedule: oneOf('every-attempt', 'batched'),
      batch: obj({ minutes: num({ min: 0 }), accepted: int({ min: 0 }) }),
      // FLOW.md F11.7: the targets a done gate runs under the batched schedule, and the workers a run may use.
      select: selector,
      jobs: nullable(int({ min: 1, max: 256 })),
      // FLOW.md F17.5: work no task made that breaks the batched suite holds dispatch, or is taken out alone.
      onForeign: oneOf('hold', 'set-aside'),
    }),
    // FLOW.md F8.5: measuring commands, each a job of kind budget.
    budgets: arr(obj({
      id: str({ check: (value) => (/^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? null : 'must match [a-z0-9][a-z0-9-]{0,31}') }),
      cmd: str({ nonEmpty: true }),
      timeoutSec: positiveDuration,
      on: arr(jobTrigger, { minLength: 1 }),
      confine: bool,
      measurements: arr(obj({
        name: str({ nonEmpty: true }),
        bound: num({ min: -Number.MAX_SAFE_INTEGER }),
        unit: str(),
        worse: oneOf('above', 'below'),
      }), { minLength: 1 }),
    })),
  }),
  execution: obj({ key: str(), leaseRoot: str(), slots: int({ min: 1, max: 32 }), memoryBudgetMiB: int({ min: 0 }), backend: oneOf('process', 'systemd'), memoryMiB: int({ min: 0 }), maxProcesses: int({ min: 0 }), cpuPercent: int({ min: 0 }), leaseSeconds: num({ min: 1, max: 300 }) }),
  evidence: obj({ watches: evidenceWatches }),
  mission: obj({ enforce: bool, minimumHours: num({ min: 0 }), requirements: dict(obj({ source: str({ nonEmpty: true }), disposition: oneOf('required', 'optional', 'excluded'), acceptance: arr(str({ nonEmpty: true })), checks: arr(str({ nonEmpty: true })), terms: arr(str({ nonEmpty: true })) })) }),
  checks: dict(obj({ inputs: arr(glob), sourceDependencies: arr(glob, { minLength: 1 }), adapter: oneOf('events', 'godot'), argv: arr(str({ nonEmpty: true }), { minLength: 1 }), requiredAssertions: arr(str({ nonEmpty: true })), artifacts: arr(str({ nonEmpty: true })), context: dict(str()) })),
  goal: obj({ doneCmd: str(), timeoutSec: positiveDuration, onEdit: oneOf('keep-approved', 'halt') }),
  roles: obj({
    worker: arr(runnerName),
    planner: nullable(runnerName),
    verifier: nullable(runnerName),
    auditor: nullable(runnerName),
    coach: nullable(runnerName),
    manager: nullable(runnerName),
  }),
  manager: obj({ intervalMinutes: num({ min: 1 }), timeoutSec: positiveDuration, maxActions: int({ min: 1, max: 20 }), maxRecoveriesPerTask: int({ min: 0, max: 10 }), readyTarget: int({ min: 1, max: 10 }), incidentMinutes: int({ min: 0, max: 1440 }) }),
  coach: obj({ timeoutSec: positiveDuration, maxPerTask: int({ min: 1 }) }),
  runners: runnersMap,
  attempts: obj({
    perTier: int({ min: 1 }),
    retryFrom: oneOf('base', 'previous'),
    maxRebaseRetries: int({ min: 0 }),
    blockedEscalatesTierFirst: bool,
    reuseReadmission: bool,
  }),
  limits: obj({
    attemptSeconds: positiveDuration,
    maxChangedLines: int({ min: 1 }),
    maxChangedFiles: int({ min: 1 }),
    maxFileBytes: int({ min: 1 }),
    maxChangedBytes: int({ min: 1 }),
    maxOutputBytes: int({ min: 1 }),
    forbiddenPaths: arr(glob),
    outputTailChars: int({ min: 0 }),
    onTamper: oneOf('restore', 'reject'),
    onStrayFiles: oneOf('reject', 'drop'),
    onOutOfScope: oneOf('reject', 'restore'),
    operatorFilesReadOnly: bool,
    onOperatorEdit: oneOf('restore', 'halt'),
    onOutsideEdit: oneOf('halt', 'restore'),
    onCrashLoop: oneOf('halt', 'hold-task'),
    workerDeniedCommands: arr(obj({ pattern: str({ nonEmpty: true, check: regexProblem }), reason: str() })),
    roleRetries: int({ min: 1 }),
    pauseNoticeMinutes: nullable(int({ min: 1, max: 10080 })),
  }),
  monitor: obj({
    failureFamilyKillAt: int({ min: 0 }),
    jobAwareStall: bool,
    identicalCallKillAt: int({ min: 0 }),
    identicalErrorKillAt: int({ min: 0 }),
    stallSeconds: duration,
    silenceSeconds: duration,
    pollSeconds: positiveDuration,
    killGraceSeconds: duration,
    // The trespass monitor (section 9.4), default on. Not in DEFAULTS until the section 4 block shows it:
    // DEFAULTS must equal that block. An absent key means true (`monitor.trespassEnabled`).
    trespass: bool,
  }),
  tick: obj({ maxSeconds: positiveDuration, maxAttempts: int({ min: 1 }) }),
  parallel: obj({
    max: int({ min: 1, max: 3 }), pipeline: bool, inFlight: int({ min: 1, max: 6 }),
    serializePaths: arr(str({ nonEmpty: true, check: literalPath })),
    // RR-10 (section 6.4): files tasks only add to at the end; merged as appends, and not serialized on.
    appendOnlyPaths: arr(str({ nonEmpty: true, check: literalPath })),
  }),
  verification: obj({
    mode: oneOf('required', 'advisory', 'off'),
    maxRounds: int({ min: 0 }),
    onUnreproduced: oneOf('flag', 'block'),
    timeoutSec: positiveDuration,
    canary: obj({ required: bool, maxAgeHours: num({ min: 0 }) }),
    // Section 7.4: a reviewer for small changes, and the share of them that is reviewed at all.
    routine: obj({ runner: nullable(runnerName), maxLines: int({ min: 0 }) }),
    sample: num({ positive: true, max: 1 }),
    // QUALITY.md Q10: from round `deferFromRound` on, a reproduced finding becomes a follow-up task.
    lateFindings: oneOf('block', 'defer'),
    deferFromRound: int({ min: 1 }),
    maxDeferred: int({ min: 0, max: 20 }),
    // FLOW.md F6.
    observations: oneOf('off', 'advise', 'block-on-high'),
    ambiguities: oneOf('keep', 'ask'),
  }),
  audit: obj({ everyTicks: int({ min: 0 }), everyAccepted: int({ min: 0 }), timeoutSec: positiveDuration, onCritical: oneOf('replan', 'hold') }),
  plan: obj({
    readyTarget: int({ min: 0, max: 10 }),
    maxPending: int({ min: 1, max: 100 }),
    auto: bool,
    autoWhenEmpty: bool,
    maxTasks: int({ min: 1 }),
    approval: oneOf('human', 'contract-gate'),
    timeoutSec: positiveDuration,
    // QUALITY.md Q8: how much one planned task may ask for; 0 turns a limit off.
    limits: obj({ maxScopeGlobs: int({ min: 0 }), maxGoalChars: int({ min: 0 }), maxAcceptance: int({ min: 0 }) }),
    // FLOW.md F16: plans in a row whose tasks the contract gate all refused, before the owner is asked.
    maxRefusedPlans: int({ min: 1, max: 10 }),
  }),
  // QUALITY.md Q7: `focused` puts the task first and carries only the parts of the project that bind it.
  brief: obj({ goalMaxChars: int({ min: 1 }), decisionsMaxChars: int({ min: 1 }), layout: oneOf('classic', 'focused'), priorAttempts: int({ min: 0, max: 10 }) }),
  humanQueue: obj({ maxAwaitingReview: int({ min: 0 }), maxOpenEscalations: int({ min: 0 }), onFull: oneOf('notice', 'hold') }),
  progress: obj({ noProgressFailedAttempts: int({ min: 1 }), noProgressDistinctTasks: int({ min: 1 }), onNoProgress: oneOf('notice', 'hold'), areas: dict(arr(str({ nonEmpty: true }))) }),
  sizing: obj({
    importCheck: bool,
    splitAfter: int({ min: 0 }),
    review: oneOf('off', 'first-dispatch'),
    sample: int({ min: 1 }),
    // Section 7.9: a check review after this many identical check failures; 0 turns it off.
    suspectAfter: int({ min: 0 }),
    budget: obj({ toolCalls: nullable(int({ min: 1 })), outputTokens: nullable(int({ min: 1 })) }),
  }),
  // Section 7.9: who approves a test fix.
  testFixes: obj({ approval: oneOf('human', 'reviewer'), controls: dict(obj({ good: str({ check: (v) => /^[0-9a-f]{40,64}$/.test(v) ? null : 'must be a pinned commit hash' }), bad: str({ check: (v) => /^[0-9a-f]{40,64}$/.test(v) ? null : 'must be a pinned commit hash' }) })) }),
  budget: obj({
    frontier: obj({
      reserveCalls: int({ min: 0 }),
      reserveUsd: num({ min: 0 }),      maxCallsPerDay: int({ min: 0 }),
      maxUsdPerDay: num({ min: 0 }),
      assumeUsdPerCall: num({ min: 0 }),
      assumeUsdPerMinute: num({ min: 0 }),
    }),
  }),
  // QUALITY.md Q9: `scopeGuard` refuses a write outside the task's scope when it is made, and gives the
  // worker a scratch directory outside its change.
  plugin: obj({ maxContinuations: int({ min: 0 }), scopeGuard: bool, afterPassCalls: int({ min: 0 }), nudges: bool }),
  notify: obj({ cmd: str(), haltRepeatMinutes: int({ min: 0, max: 1440 }), stallMinutes: int({ min: 0, max: 1440 }) }),
  journal: obj({ maxBytes: int({ min: 1 }), keep: int({ min: 0 }) }),
  checkpoint: obj({ maxChars: int({ min: 1 }) }),
  retention: obj({ evidenceDays: num({ min: 0 }), keepFailedWorktrees: bool }),
  exit: obj({ undeterminedCodes: arr(int({ min: 1, max: 255 })) }),
  // QUALITY.md Q8: the task lint at admission: off, journal only, or refuse the task.
  lint: obj({ tasks: oneOf('off', 'warn', 'reject') }),
  // QUALITY.md Q3: what the code-health sensors measure and where a finding starts.
  health: obj({
    include: arr(glob),
    exclude: arr(glob),
    maxFileLines: int({ min: 1 }),
    clone: obj({ mode: oneOf('exact', 'mild', 'shape'), minLines: int({ min: 2 }), minTokens: int({ min: 1 }) }),
  }),
  // QUALITY.md Q5 and Q6: the protection score and the steward that turns findings into tasks.
  stewardship: obj({
    enabled: bool,
    maxPending: int({ min: 1, max: 20 }),
    maxShare: num({ min: 0, max: 1 }),
    shareWindow: int({ min: 1, max: 1000 }),
    refactor: obj({ enabled: bool, minProtection: num({ min: 0, max: 1 }) }),
    tests: obj({
      enabled: bool,
      approval: oneOf('reviewer', 'human'),
      repeat: int({ min: 1, max: 10 }),
      // `tests`: the test files the command runs, for the preservation plan of a test rewrite (Q11).
      map: arr(obj({ sources: arr(glob, { minLength: 1 }), tests: arr(glob), cmd: str({ nonEmpty: true }), timeoutSec: positiveDuration })),
    }),
    mutation: obj({ sample: int({ min: 1, max: 200 }), maxSeconds: positiveDuration, maxSuiteSeconds: num({ min: 0 }), seed: int({ min: 0 }) }),
  }),
  // FLOW.md F1: a command that finds a cycle holding the lock is queued and applied by the cycle.
  commands: obj({ inbox: oneOf('off', 'on') }),
  // FLOW.md F7: rulings as records, scoped.
  rulings: obj({ scoped: bool }),
  requirementAudit: obj({ everyAccepted: int({ min: 0 }), everyTicks: int({ min: 0 }), rerun: int({ min: 0, max: 200 }), auditor: bool, maxProposals: int({ min: 0, max: 5 }) }),
  // FLOW.md F9: standing jobs, by id. Not in DEFAULTS: a project that sets none has none.
  jobs: dict(obj({
    kind: oneOf('preview', 'command'),
    on: arr(jobTrigger, { minLength: 1 }),
    cmd: str(),
    timeoutSec: positiveDuration,
    lease: oneOf('suite', 'measure'),
    env: envMap,
    confine: bool,
    serve: str({ nonEmpty: true }),
    port: int({ min: 1024, max: 65535 }),
    health: str({ check: (value) => (value.startsWith('/') ? null : 'must be a path starting with "/"') }),
    startSec: positiveDuration,
    drainSec: duration,
  })),
  // FLOW.md F5.3.
  reportGaps: obj({ brief: bool, reviewer: bool }),
  // FLOW.md F3: areas.
  areas: obj({ enforce: oneOf('off', 'warn', 'on') }),
  // FLOW.md F8: the flaky ledger.
  flaky: obj({
    mode: oneOf('off', 'record'),
    judge: oneOf('rerun', 'first'),
    taskAt: int({ min: 1, max: 100 }),
    repeat: int({ min: 1, max: 100 }),
    outputChars: int({ min: 0, max: 100000 }),
    keep: int({ min: 1, max: 100 }),
  }),
  // FLOW.md F11: the test catalogue (derived, never deciding).
  tests: obj({
    catalogue: oneOf('off', 'on'),
    kinds: arr(kindRule),
    cost: obj({ fastSec: num({ min: 0 }), slowSec: num({ min: 0 }) }),
    stability: obj({ window: int({ min: 1, max: 200 }) }),
    results: obj({ record: oneOf('off', 'on'), keepDays: int({ min: 1 }), forgetAfterRuns: int({ min: 1 }) }),
    // FLOW.md F11.8: what agents are told, and a task whose check is the whole suite.
    brief: obj({ block: oneOf('off', 'on'), maxChars: int({ min: 80, max: 4000 }), maxTests: int({ min: 1, max: 20 }), budgetSec: num({ min: 0 }) }),
    fullSuiteCheck: oneOf('allow', 'warn', 'refuse'),
  }),
  // FLOW.md F8.5.
  budgets: obj({ overRuns: int({ min: 1, max: 100 }) }),
  // FLOW.md F12.
  goalClaims: obj({ mode: oneOf('off', 'check'), handbacks: int({ min: 0, max: 5 }) }),
  // FLOW.md F13.
  agentCommands: obj({ contain: oneOf('off', 'on'), commandTimeoutSec: int({ min: 10, max: 3600 }), afterFinalSec: int({ min: 1, max: 600 }) }),
  // FLOW.md F14.
  requirementLinks: obj({ mode: oneOf('off', 'ask') }),
})

/** A job's trigger (FLOW.md F9.1): a name, `{ every: "<n>m" | "<n>h" }` or `{ accepted: N }`. */
function jobTrigger(value, path, problems) {
  if (value === 'integration-moved' || value === 'demand') return value
  if (isPlainObject(value) && Object.keys(value).length === 1 && typeof value.every === 'string' && /^[1-9]\d{0,4}[mh]$/.test(value.every)) return { every: value.every }
  if (isPlainObject(value) && Object.keys(value).length === 1 && Number.isInteger(value.accepted) && value.accepted >= 1) return { accepted: value.accepted }
  return bad(problems, path, `expected "integration-moved", "demand", { "every": "<n>m" | "<n>h" } or { "accepted": N } (N at least 1), got ${show(value)}`)
}

/** FLOW.md F9.1: what a job needs that one key alone cannot say. */
function jobProblems(raw, problems) {
  if (!isPlainObject(raw.jobs)) return
  const ports = new Map()
  for (const [id, job] of Object.entries(raw.jobs)) {
    const where = at('jobs', id)
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) problems.push({ path: where, message: 'a job id is 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit' })
    if (!isPlainObject(job)) continue
    if (job.kind === undefined) problems.push({ path: at(where, 'kind'), message: 'is required: "preview" or "command"' })
    if (job.on === undefined) problems.push({ path: at(where, 'on'), message: 'is required: when the job runs' })
    if (job.kind === 'command' && (typeof job.cmd !== 'string' || job.cmd.trim() === '')) problems.push({ path: at(where, 'cmd'), message: 'a command job needs a command' })
    if (job.kind === 'preview') {
      for (const key of ['serve', 'port']) {
        if (job[key] === undefined) problems.push({ path: at(where, key), message: 'is required for a preview' })
      }
      if (Number.isInteger(job.port)) {
        if (ports.has(job.port)) problems.push({ path: at(where, 'port'), message: `is also the port of job ${show(ports.get(job.port))}` })
        ports.set(job.port, id)
      }
    } else {
      for (const key of ['serve', 'port', 'health', 'startSec', 'drainSec']) {
        if (job[key] !== undefined) problems.push({ path: at(where, key), message: 'applies to a preview only' })
      }
    }
  }
}

/**
 * Overlay `extra` on `base`: plain objects merge key by key, everything else (arrays, scalars, null)
 * replaces.
 * @param {unknown} base
 * @param {unknown} extra
 * @returns {unknown}
 */
function merge(base, extra) {
  if (extra === undefined) return base
  if (!isPlainObject(base) || !isPlainObject(extra)) return extra
  const out = { ...base }
  for (const key of Object.keys(extra)) out[key] = merge(base[key], extra[key])
  return out
}

/**
 * Read a nested value from the raw input, falling back to the default when the key is absent.
 * @param {unknown} raw
 * @param {string[]} keys
 * @returns {unknown}
 */
function effective(raw, keys) {
  let value = raw
  let fallback = DEFAULTS
  for (const key of keys) {
    fallback = fallback?.[key]
    value = isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
  }
  return value === undefined ? fallback : value
}

/**
 * Rules that span keys: roles (and the routine reviewer) must name defined runners; a null verifier
 * needs verification off; a count regression needs a regular expression with a capture group; a batched
 * regression needs a trigger.
 * @param {object} raw the raw input
 * @param {{ path: string, message: string }[]} problems
 * @returns {void}
 */
function crossChecks(raw, problems) {
  jobProblems(raw, problems)
  // FLOW.md F11.7: the selector decides what a done gate runs, so no worker may change its script.
  const select = isPlainObject(raw.project) && isPlainObject(raw.project.regression) ? raw.project.regression.select : null
  if (isPlainObject(select)) {
    const guarded = Array.isArray(raw.project.protected) ? raw.project.protected.filter((glob) => typeof glob === 'string') : []
    if (typeof select.script === 'string' && !matchAny(guarded, select.script)) problems.push({ path: 'project.regression.select.script', message: `${show(select.script)} must lie under project.protected: the selector decides what a done gate runs, and no worker may change it` })
    for (const [index, file] of (Array.isArray(select.runner) ? select.runner : []).entries()) {
      if (typeof file === 'string' && !matchAny(guarded, file)) problems.push({ path: `project.regression.select.runner[${index}]`, message: `${show(file)} must lie under project.protected: a worker who could change the test runner could make a selected run pass by testing nothing` })
    }
  }
  const runners = isPlainObject(raw.runners) ? raw.runners : {}
  const roles = isPlainObject(raw.roles) ? raw.roles : {}
  const missing = (name) => typeof name === 'string' && name !== '' && !Object.hasOwn(runners, name)
  if (Array.isArray(roles.worker)) {
    roles.worker.forEach((name, index) => {
      if (missing(name)) problems.push({ path: `roles.worker[${index}]`, message: `names runner ${show(name)}, which is not defined in runners` })
    })
  }
  for (const role of ['planner', 'verifier', 'auditor', 'coach', 'manager']) {
    if (missing(roles[role])) problems.push({ path: `roles.${role}`, message: `names runner ${show(roles[role])}, which is not defined in runners` })
  }
  if (roles.manager && runners[roles.manager]?.frontier !== true) problems.push({ path: 'roles.manager', message: 'the mission manager must use a frontier runner' })
  // FLOW.md F21.4: a fallback is a runner the configuration defines, other than the runner itself.
  for (const [name, runner] of Object.entries(runners)) {
    const listed = isPlainObject(runner) && Array.isArray(runner.fallback) ? runner.fallback : []
    listed.forEach((other, index) => {
      if (missing(other)) problems.push({ path: `runners.${name}.fallback[${index}]`, message: `names runner ${show(other)}, which is not defined in runners` })
      else if (other === name) problems.push({ path: `runners.${name}.fallback[${index}]`, message: 'a runner cannot be its own fallback' })
    })
  }
  // QUALITY.md Q10 (NX-12): the last round reviewed is maxRounds + 1 (its failure blocks the task), so a later
  // deferFromRound would turn deferral off without a word.
  if (effective(raw, ['verification', 'lateFindings']) === 'defer') {
    const from = effective(raw, ['verification', 'deferFromRound'])
    const rounds = effective(raw, ['verification', 'maxRounds'])
    if (Number.isInteger(from) && Number.isInteger(rounds) && from > rounds + 1) {
      problems.push({ path: 'verification.deferFromRound', message: `is ${from}, but with verification.maxRounds ${rounds} the last round reviewed is ${rounds + 1}, so no finding would ever be deferred; set it to at most ${rounds + 1}` })
    }
  }
  const routine = effective(raw, ['verification', 'routine', 'runner'])
  if (missing(routine)) problems.push({ path: 'verification.routine.runner', message: `names runner ${show(routine)}, which is not defined in runners` })
  if (effective(raw, ['project', 'regression', 'schedule']) === 'batched') {
    const minutes = effective(raw, ['project', 'regression', 'batch', 'minutes'])
    const accepted = effective(raw, ['project', 'regression', 'batch', 'accepted'])
    if (minutes === 0 && accepted === 0) {
      problems.push({ path: 'project.regression.batch', message: 'minutes and accepted are both 0, so a batched suite run would never be due; set one of them' })
    }
  }

  if ((Array.isArray(raw.project?.regression?.migration?.retiredFiles) || (raw.project?.regression?.migration?.approvedMigrations?.length ?? 0) > 0) &&
      effective(raw, ['project', 'regression', 'format']) !== 'tap') {
    problems.push({ path: 'project.regression.format', message: 'a sealed migration retirement registry requires TAP runner attestation' })
  }

  if (effective(raw, ['execution', 'backend']) === 'process' && ['memoryMiB', 'maxProcesses', 'cpuPercent'].some((k) => effective(raw, ['execution', k]) > 0)) problems.push({ path: 'execution.backend', message: 'hard resource limits require the systemd backend; process mode does not enforce them' })

  for (const [cmd, policy] of Object.entries(raw.checks ?? {})) {
    if (!isPlainObject(policy)) continue
    for (const field of ['adapter', 'argv', 'requiredAssertions']) if (policy[field] === undefined) problems.push({ path: `checks.${cmd}.${field}`, message: 'required for a structured check' })
    if (Array.isArray(policy.artifacts) && policy.artifacts.some((path) => typeof path !== 'string' || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..'))) problems.push({ path: `checks.${cmd}.artifacts`, message: 'artifact paths must stay within the checkout' })
  }
  for (const [id, requirement] of Object.entries(raw.mission?.requirements ?? {})) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) problems.push({ path: `mission.requirements.${id}`, message: 'invalid requirement id' })
    if (!isPlainObject(requirement)) continue
    for (const field of ['source', 'disposition', 'acceptance', 'checks', 'terms']) if (requirement[field] === undefined) problems.push({ path: `mission.requirements.${id}.${field}`, message: 'required for a source-linked requirement' })
  }
  const memBudget = effective(raw, ['execution', 'memoryBudgetMiB'])
  if (memBudget > 0 && (effective(raw, ['execution', 'memoryMiB']) <= 0 || effective(raw, ['execution', 'slots']) * effective(raw, ['execution', 'memoryMiB']) > memBudget)) problems.push({ path: 'execution.memoryBudgetMiB', message: 'aggregate slot reservations must fit the host budget and each job needs a memory limit' })
  const verifier = effective(raw, ['roles', 'verifier'])
  const mode = effective(raw, ['verification', 'mode'])
  if (verifier === null && (mode === 'required' || mode === 'advisory')) {
    problems.push({
      path: 'roles.verifier',
      message: `is null, which is valid only with verification.mode "off" (verification.mode is "${mode}"); name a verifier runner in roles.verifier or set verification.mode to "off"`,
    })
  }

  const format = effective(raw, ['project', 'regression', 'format'])
  const pattern = effective(raw, ['project', 'regression', 'passCountRegex'])
  if (format === 'count' && typeof pattern === 'string') {
    if (pattern === '') {
      problems.push({ path: 'project.regression.passCountRegex', message: 'must be set when project.regression.format is "count"' })
    } else if (regexProblem(pattern) === null && captureGroups(pattern) === 0) {
      problems.push({ path: 'project.regression.passCountRegex', message: 'needs a capture group for the count when project.regression.format is "count"' })
    }
  }
}

/**
 * Build the E_CONFIG error for a list of problems.
 * @param {string} source where the configuration came from, for the message
 * @param {{ path: string, message: string }[]} problems
 * @returns {RatchetError}
 */
function configError(source, problems) {
  const lines = problems.map((p) => (p.path === '' ? `  - ${p.message}` : `  - ${p.path}: ${p.message}`))
  return new RatchetError('E_CONFIG', `invalid configuration in ${source}:\n${lines.join('\n')}`, { source, problems })
}

/**
 * Validate a parsed configuration and return it merged over the defaults.
 *
 * Rules: unknown keys are errors naming the key path; types and ranges are checked; durations are
 * non-negative and 0 is refused for every `timeoutSec`, `limits.attemptSeconds`, `monitor.pollSeconds` and
 * `tick.maxSeconds`; `parallel.max` is 1 to 3; every role names a defined runner; `roles.verifier: null`
 * needs `verification.mode: "off"`; a `claude` runner needs `model`, a `dsh` runner needs `profile`, a
 * `command` runner needs `argv` and `format`. Only `version` is required.
 *
 * @param {unknown} raw the parsed content of config.json
 * @param {{ source?: string }} [options] where it came from, for error messages
 * @returns {Readonly<typeof DEFAULTS>} the merged configuration, deep-frozen
 * @throws {RatchetError} `E_CONFIG` listing every problem; `details.problems` is `[{ path, message }]`
 */
export function validateConfig(raw, { source = 'config.json' } = {}) {
  if (!isPlainObject(raw)) {
    throw configError(source, [{ path: '', message: `the configuration must be a JSON object, got ${show(raw)}` }])
  }
  const problems = []
  const given = CONFIG(raw, '', problems)
  if (!Object.hasOwn(raw, 'version')) problems.push({ path: 'version', message: 'is required (the only required key); use 1' })
  crossChecks(raw, problems)
  if (problems.length > 0) throw configError(source, problems)
  return deepFreeze(merge(structuredClone(DEFAULTS), given))
}

/**
 * Read, parse and validate a configuration file.
 * @param {string} file path of config.json
 * @returns {Readonly<typeof DEFAULTS>} the merged configuration, deep-frozen
 * @throws {RatchetError} `E_CONFIG_MISSING` when the file does not exist; `E_CONFIG` when it is not valid
 *   JSON or fails validation
 */
export function loadConfig(file) {
  const text = readTextIfExists(file)
  if (text === null) {
    throw new RatchetError('E_CONFIG_MISSING', `no configuration at ${file} (run "ratchet init" in the repository first)`, { file })
  }
  let raw
  try {
    raw = parseJson(text, file)
  } catch (error) {
    if (!(error instanceof RatchetError)) throw error
    throw new RatchetError('E_CONFIG', `invalid configuration in ${file}: the file is not valid JSON: ${error.cause?.message ?? error.message}`, { source: file, problems: [{ path: '', message: 'not valid JSON' }] })
  }
  return validateConfig(raw, { source: file })
}

/**
 * The configuration `ratchet init` writes: every key with its default, the given main branch, and
 * `verification.mode: "off"` set explicitly so that a new project (which has no verifier yet) validates. With a
 * preset (NX-23), the preset merged over that.
 * @param {{ mainBranch?: string, preset?: string | null, authorization?: 'project' | 'human' }} [options]
 * @returns {object} a plain, mutable object ready to be written as config.json
 * @throws {RatchetError} `E_CONFIG` when `mainBranch` is not a usable branch name; `E_USAGE_PRESET` for an
 *   unknown preset
 */
export function initConfig({ mainBranch = 'main', preset = null, authorization = 'project' } = {}) {
  let config = structuredClone(DEFAULTS)
  config.mainBranch = mainBranch
  config.verification.mode = 'off'
  if (preset !== null) config = mergePreset(config, preset).config
  config.authorization.mode = authorization
  config.plan.approval = authorization === 'project' ? 'contract-gate' : 'human'
  config.testFixes.approval = authorization === 'project' ? 'reviewer' : 'human'
  validateConfig(config, { source: 'the initial configuration' })
  return config
}

/**
 * Merge a preset over a configuration as written (NX-23), key by key: a key that is absent or still has its
 * default takes the preset's value; a key the project gave a value of its own keeps it. The result is not
 * validated here.
 * @param {object} raw the parsed config.json; not changed
 * @param {string} name the preset
 * @returns {{ config: object, set: { key: string, before: unknown, value: unknown }[],
 *   kept: { key: string, value: unknown, preset: unknown }[], unchanged: string[] }} the merged configuration, and
 *   each key of the preset (dotted) by what became of it, in the preset's order; `before` is null for a key absent
 * @throws {RatchetError} `E_USAGE_PRESET` for an unknown preset
 */
export function mergePreset(raw, name) {
  const config = structuredClone(raw)
  const result = { config, set: [], kept: [], unchanged: [] }
  const walk = (block, node, defaults, path) => {
    for (const [key, value] of Object.entries(block)) {
      const where = at(path, key)
      if (isPlainObject(value)) {
        if (!isPlainObject(node[key])) node[key] = {}
        walk(value, node[key], defaults?.[key], where)
        continue
      }
      const current = node[key]
      if (isDeepStrictEqual(current, value)) result.unchanged.push(where)
      else if (current === undefined || isDeepStrictEqual(current, defaults?.[key])) {
        result.set.push({ key: where, before: current ?? null, value })
        node[key] = value
      } else result.kept.push({ key: where, value: current, preset: value })
    }
  }
  walk(presetBlock(name), config, DEFAULTS, '')
  return result
}

/**
 * Whether a configured command string is set. An empty (or blank) `cmd` means the step is not
 * configured: it is not run and neither passes nor fails anything (section 4, "Empty commands").
 * @param {unknown} cmd
 * @returns {boolean}
 */
export function hasCommand(cmd) {
  return typeof cmd === 'string' && cmd.trim() !== ''
}

/**
 * The configured maximum of a timeout an agent chose, by the role that chose it (a task's or a check's
 * `origin`). No agent can make the supervisor wait longer for a command it wrote than the supervisor
 * waits for that agent itself (principle 8): a planner's check is bounded by `plan.timeoutSec`, a
 * verifier's counterexample by `verification.timeoutSec`, an auditor's command by `audit.timeoutSec`.
 * A human's timeout has no such bound.
 *
 * @param {{ plan: { timeoutSec: number }, verification: { timeoutSec: number }, audit: { timeoutSec: number } }} config
 * @param {unknown} origin `planner`, `verifier`, `auditor`, or anything else (`human`)
 * @returns {number | null} seconds, or null when the timeout is not an agent's
 */
export function agentTimeoutCap(config, origin) {
  switch (origin) {
    case 'planner': return config.plan.timeoutSec
    case 'verifier': return config.verification.timeoutSec
    case 'auditor': return config.audit.timeoutSec
    default: return null
  }
}

/**
 * A timeout as the supervisor runs it: `timeoutSec`, bounded by `agentTimeoutCap` when an agent chose it.
 * @param {Parameters<typeof agentTimeoutCap>[0]} config
 * @param {unknown} origin who chose the timeout
 * @param {number} timeoutSec the timeout asked for
 * @returns {number}
 */
export function boundedTimeout(config, origin, timeoutSec) {
  const cap = agentTimeoutCap(config, origin)
  return cap === null ? timeoutSec : Math.min(timeoutSec, cap)
}
