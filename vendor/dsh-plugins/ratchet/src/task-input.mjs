/** Normalize a proposed task before it reaches the admission gate. This module never writes a record. */
import { AREA_NAME, SHARED, admitArea, areaOfScope } from './areas.mjs'
import { validateGlob } from './globs.mjs'
import { DEFAULT_PROFILE, TASK_PROFILES, policyOf } from './profiles.mjs'
import { isObject } from './records.mjs'
import {
  CHECK_ORIGINS, DEFAULT_LOOK_TIMEOUT, INPUT_KEYS, MAX_METRIC_PAIRS, MAX_PRESERVED, TASK_KINDS,
  TASK_ORIGINS,
} from './task-fields.mjs'
import { tasksOnCycles } from './task-graph.mjs'

const TASK_ID = /^[A-Za-z0-9_-]{1,32}$/

const CHECK_ID = /^[A-Za-z0-9_-]{1,32}$/

const DEFAULT_CHECK_TIMEOUT = 300

const DEFAULT_EXTRA_TIMEOUT = 120

const METRIC_DEFAULTS = Object.freeze({ minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05, timeoutSec: 300, heldout: false, files: [] })

/** Keys only the supervisor sets; in input they are ignored, so an exported record can be imported again. */
const MANAGED_KEYS = Object.freeze(['elementRevision', 'status', 'statusReason', 'tier', 'failedInTier', 'verifyRounds', 'rebaseRetries', 'blockedBumped', 'attempts', 'flags', 'accepted', 'review', 'lease', 'createdAt', 'updatedAt', 'testFixes', 'guidance', 'parkedUntil'])

/**
 * Whether a string is usable as a task id (a human-chosen `[A-Za-z0-9_-]{1,32}`, which includes the
 * `T0001` form ratchet assigns).
 * @param {unknown} id
 * @returns {boolean}
 */
export function isTaskId(id) {
  return typeof id === 'string' && TASK_ID.test(id)
}

/**
 * Why a path is not usable as a repository-relative file path (section 3, "Agent-supplied paths":
 * relative, normalized, free of `..` segments, not under `.git/`), or null when it is.
 * @param {unknown} path
 * @returns {string | null}
 */
export function repoPathProblem(path) {
  if (typeof path !== 'string') return 'must be a string'
  if (path === '') return 'must not be empty'
  if (/[\0-\x1f\x7f]/.test(path)) return 'must not contain control characters'
  if (path.startsWith('/')) return 'must be relative to the repository root'
  if (path.includes('\\')) return 'must use "/" as the separator'
  for (const segment of path.split('/')) {
    if (segment === '') return 'must be normalized (no empty segment, no trailing "/")'
    if (segment === '.' || segment === '..') return `must not contain a "${segment}" segment`
    if (segment.toLowerCase() === '.git') return 'must not be inside .git'
  }
  return null
}

/**
 * A collector of validation problems. `hard` problems are the ones sanitization had to repair (the
 * stored value is a default, not what was given); `soft` problems leave the given value in the record.
 * @param {boolean} [strictKeys] whether an unknown key is a problem (it is in input; a stored record may
 *   carry fields a later version added)
 * @returns {{ list: { path: string, message: string, soft: boolean }[], hard(path: string, message: string): void, soft(path: string, message: string): void, unknown(path: string): void }}
 */
function problemList(strictKeys = true) {
  const list = []
  return {
    list,
    hard: (path, message) => list.push({ path, message, soft: false }),
    soft: (path, message) => list.push({ path, message, soft: true }),
    unknown: (path) => {
      if (strictKeys) list.push({ path, message: 'unknown key', soft: false })
    },
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {ReturnType<typeof problemList>} problems
 * @param {{ fallback?: string, nonEmpty?: boolean }} [options]
 * @returns {string}
 */
function readString(value, path, problems, { fallback = '', nonEmpty = false } = {}) {
  if (typeof value !== 'string') {
    problems.hard(path, 'must be a string')
    return fallback
  }
  if (nonEmpty && value.trim() === '') problems.soft(path, 'must not be empty')
  return value
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {ReturnType<typeof problemList>} problems
 * @param {{ fallback: number, integer?: boolean, min?: number, exclusiveMin?: number, max?: number, exclusiveMax?: number }} options
 * @returns {number}
 */
function readNumber(value, path, problems, { fallback, integer = false, min = -Infinity, exclusiveMin = -Infinity, max = Infinity, exclusiveMax = Infinity }) {
  const ok = typeof value === 'number' && Number.isFinite(value) && (!integer || Number.isInteger(value))
    && value >= min && value > exclusiveMin && value <= max && value < exclusiveMax
  if (ok) return value
  const bounds = []
  if (min !== -Infinity) bounds.push(`>= ${min}`)
  if (exclusiveMin !== -Infinity) bounds.push(`> ${exclusiveMin}`)
  if (max !== Infinity) bounds.push(`<= ${max}`)
  if (exclusiveMax !== Infinity) bounds.push(`< ${exclusiveMax}`)
  problems.hard(path, `must be ${integer ? 'an integer' : 'a number'}${bounds.length > 0 ? ` ${bounds.join(' and ')}` : ''}`)
  return fallback
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {ReturnType<typeof problemList>} problems
 * @param {boolean} fallback
 * @returns {boolean}
 */
function readBoolean(value, path, problems, fallback) {
  if (typeof value === 'boolean') return value
  problems.hard(path, 'must be true or false')
  return fallback
}

/**
 * Read an array of strings, dropping items that fail `itemProblem` (each dropped item is a problem).
 * Duplicates are removed silently.
 * @param {unknown} value
 * @param {string} path
 * @param {ReturnType<typeof problemList>} problems
 * @param {(item: unknown) => string | null} itemProblem
 * @returns {string[]}
 */
function readStringList(value, path, problems, itemProblem) {
  if (!Array.isArray(value)) {
    problems.hard(path, 'must be an array')
    return []
  }
  const out = new Set()
  value.forEach((item, index) => {
    const problem = itemProblem(item)
    if (problem !== null) problems.hard(`${path}[${index}]`, problem)
    else out.add(item)
  })
  return [...out]
}

/**
 * Read `{ cmd, timeoutSec }`.
 * @param {unknown} value
 * @param {string} path
 * @param {ReturnType<typeof problemList>} problems
 * @param {number} defaultTimeout
 * @returns {{ cmd: string, timeoutSec: number }}
 */
function readCommand(value, path, problems, defaultTimeout) {
  if (!isObject(value)) {
    problems.hard(path, 'must be an object { cmd, timeoutSec }')
    return { cmd: '', timeoutSec: defaultTimeout }
  }
  for (const key of Object.keys(value)) {
    if (key !== 'cmd' && key !== 'timeoutSec') problems.unknown(`${path}.${key}`)
  }
  const cmd = readString(value.cmd, `${path}.cmd`, problems, { nonEmpty: true })
  const timeoutSec = value.timeoutSec === undefined
    ? defaultTimeout
    : readNumber(value.timeoutSec, `${path}.timeoutSec`, problems, { fallback: defaultTimeout, exclusiveMin: 0 })
  return { cmd, timeoutSec }
}

/**
 * Read the `extraChecks` array.
 * @param {unknown} value
 * @param {number} acceptanceCount
 * @param {ReturnType<typeof problemList>} problems
 * @returns {{ id: string, acceptance: number | null, cmd: string, timeoutSec: number, origin: string }[]}
 */
function readExtraChecks(value, acceptanceCount, problems) {
  if (!Array.isArray(value)) {
    problems.hard('extraChecks', 'must be an array')
    return []
  }
  const out = []
  value.forEach((item, index) => {
    const path = `extraChecks[${index}]`
    if (!isObject(item)) return problems.hard(path, 'must be an object { id, acceptance, cmd, timeoutSec, origin }')
    for (const key of Object.keys(item)) {
      if (!['id', 'acceptance', 'cmd', 'timeoutSec', 'origin'].includes(key)) problems.unknown(`${path}.${key}`)
    }
    if (typeof item.id !== 'string' || !CHECK_ID.test(item.id)) return problems.hard(`${path}.id`, 'must match [A-Za-z0-9_-]{1,32}')
    if (out.some((check) => check.id === item.id)) return problems.hard(`${path}.id`, `duplicate check id ${item.id}`)
    if (typeof item.cmd !== 'string' || item.cmd.trim() === '') return problems.hard(`${path}.cmd`, 'must be a non-empty string')
    let acceptance = null
    if (item.acceptance !== undefined && item.acceptance !== null) {
      if (Number.isInteger(item.acceptance) && item.acceptance >= 0 && item.acceptance < acceptanceCount) acceptance = item.acceptance
      else problems.hard(`${path}.acceptance`, 'must be null or an index into the acceptance statements')
    }
    const timeoutSec = item.timeoutSec === undefined
      ? DEFAULT_EXTRA_TIMEOUT
      : readNumber(item.timeoutSec, `${path}.timeoutSec`, problems, { fallback: DEFAULT_EXTRA_TIMEOUT, exclusiveMin: 0 })
    let origin = 'human'
    if (item.origin !== undefined) {
      if (CHECK_ORIGINS.includes(item.origin)) origin = item.origin
      else problems.hard(`${path}.origin`, `must be one of ${CHECK_ORIGINS.join(', ')}`)
    }
    out.push({ id: item.id, acceptance, cmd: item.cmd, timeoutSec, origin })
  })
  return out
}

/**
 * Read the `metric` object of an `improve` task. A metric that cannot be read at all becomes null.
 * @param {unknown} value
 * @param {ReturnType<typeof problemList>} problems
 * @returns {object | null}
 */
function readMetric(value, problems) {
  if (value === null || value === undefined) return null
  if (!isObject(value)) {
    problems.hard('metric', 'must be null or an object')
    return null
  }
  const known = ['cmd', 'direction', 'minEffect', 'relative', 'minPairs', 'maxPairs', 'alpha', 'timeoutSec', 'heldout', 'files']
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) problems.unknown(`metric.${key}`)
  }
  const given = (key) => value[key] !== undefined
  const cmd = readString(value.cmd, 'metric.cmd', problems, { nonEmpty: true })
  let direction = 'max'
  if (value.direction === 'min' || value.direction === 'max') direction = value.direction
  else problems.hard('metric.direction', 'must be "min" or "max"')
  const minEffect = given('minEffect') ? readNumber(value.minEffect, 'metric.minEffect', problems, { fallback: METRIC_DEFAULTS.minEffect, min: 0 }) : METRIC_DEFAULTS.minEffect
  const relative = given('relative') ? readBoolean(value.relative, 'metric.relative', problems, METRIC_DEFAULTS.relative) : METRIC_DEFAULTS.relative
  let minPairs = given('minPairs') ? readNumber(value.minPairs, 'metric.minPairs', problems, { fallback: METRIC_DEFAULTS.minPairs, integer: true, min: 1, max: MAX_METRIC_PAIRS }) : METRIC_DEFAULTS.minPairs
  let maxPairs = given('maxPairs') ? readNumber(value.maxPairs, 'metric.maxPairs', problems, { fallback: METRIC_DEFAULTS.maxPairs, integer: true, min: 1, max: MAX_METRIC_PAIRS }) : METRIC_DEFAULTS.maxPairs
  if (maxPairs < minPairs) {
    problems.hard('metric.maxPairs', 'must not be lower than metric.minPairs')
    minPairs = METRIC_DEFAULTS.minPairs
    maxPairs = METRIC_DEFAULTS.maxPairs
  }
  const alpha = given('alpha') ? readNumber(value.alpha, 'metric.alpha', problems, { fallback: METRIC_DEFAULTS.alpha, exclusiveMin: 0, exclusiveMax: 1 }) : METRIC_DEFAULTS.alpha
  const timeoutSec = given('timeoutSec') ? readNumber(value.timeoutSec, 'metric.timeoutSec', problems, { fallback: METRIC_DEFAULTS.timeoutSec, exclusiveMin: 0 }) : METRIC_DEFAULTS.timeoutSec
  const heldout = given('heldout') ? readBoolean(value.heldout, 'metric.heldout', problems, METRIC_DEFAULTS.heldout) : METRIC_DEFAULTS.heldout
  const files = given('files') ? readStringList(value.files, 'metric.files', problems, repoPathProblem) : []
  return { cmd, direction, minEffect, relative, minPairs, maxPairs, alpha, timeoutSec, heldout, files }
}

/**
 * Read the `contract` object.
 * @param {unknown} value
 * @param {ReturnType<typeof problemList>} problems
 * @returns {{ commit: string | null, files: string[] }}
 */
function readContract(value, problems) {
  if (value === null || value === undefined) return { commit: null, files: [] }
  if (!isObject(value)) {
    problems.hard('contract', 'must be an object { commit, files }')
    return { commit: null, files: [] }
  }
  for (const key of Object.keys(value)) {
    if (key !== 'commit' && key !== 'files') problems.unknown(`contract.${key}`)
  }
  let commit = null
  if (value.commit !== undefined && value.commit !== null) {
    if (typeof value.commit === 'string' && value.commit !== '' && !value.commit.startsWith('-') && !/[\0-\x20\x7f]/.test(value.commit)) commit = value.commit
    else problems.hard('contract.commit', 'must be null or the name of a commit')
  }
  const files = value.files === undefined ? [] : readStringList(value.files, 'contract.files', problems, repoPathProblem)
  if (files.length > 0 && commit === null) problems.soft('contract.commit', 'is required when contract.files is not empty')
  return { commit, files }
}

/**
 * The problems of a record's cross-field rules (they leave the record as it is).
 * @param {object} record a structurally sound record
 * @param {ReturnType<typeof problemList>} problems
 * @returns {void}
 */
function crossFieldProblems(record, problems) {
  if (record.kind === 'improve' && record.metric === null) problems.soft('metric', 'is required for kind "improve"')
  if (record.kind === 'change' && record.metric !== null) problems.soft('metric', 'is only allowed for kind "improve"')
  if (record.deps.includes(record.id)) problems.soft('deps', 'a task cannot depend on itself')
  // QUALITY.md Q2: a profile that writes tests is confined to a scope; only such a profile rewrites tests.
  if (policyOf(record).needsScope && record.scope.length === 0) problems.soft('scope', `must not be empty for profile "${record.profile}"`)
  if (record.rewrites !== undefined && record.rewrites.length > 0 && !policyOf(record).writesTests) problems.soft('rewrites', 'is only allowed for profile "test-steward"')
  if (record.preserve !== undefined && record.preserve.length > 0 && !policyOf(record).writesTests) problems.soft('preserve', 'is only allowed for profile "test-steward"')
}

/**
 * Read the `preserve` list of a test-steward task (QUALITY.md Q11): the planted bugs the tests it
 * rewrites catch now and must still catch afterwards, each with the command that catches it.
 * @param {unknown} value
 * @param {ReturnType<typeof problemList>} problems
 * @returns {{ cmd: string, timeoutSec: number, mutant: { path: string, id: string, line: number, column: number, operator: string, before: string, after: string } }[]}
 */
function readPreserve(value, problems) {
  if (!Array.isArray(value)) {
    problems.hard('preserve', 'must be an array')
    return []
  }
  if (value.length > MAX_PRESERVED) problems.hard('preserve', `must have at most ${MAX_PRESERVED} entries`)
  const out = []
  value.slice(0, MAX_PRESERVED).forEach((item, index) => {
    const path = `preserve[${index}]`
    const mutant = item?.mutant
    const sound = isObject(item) && typeof item.cmd === 'string' && item.cmd.trim() !== ''
      && typeof item.timeoutSec === 'number' && item.timeoutSec > 0 && isObject(mutant)
      && repoPathProblem(mutant.path) === null && typeof mutant.id === 'string' && Number.isInteger(mutant.line) && Number.isInteger(mutant.column)
      && typeof mutant.operator === 'string' && typeof mutant.before === 'string' && typeof mutant.after === 'string'
    if (!sound) return problems.hard(path, 'must be { cmd, timeoutSec, mutant: { path, id, line, column, operator, before, after } }')
    const { id, line, column, operator, before, after } = mutant
    out.push({ cmd: item.cmd, timeoutSec: item.timeoutSec, mutant: { path: mutant.path, id, line, column, operator, before, after } })
  })
  return out
}

/**
 * Read the `finding` object of a task made from a finding (QUALITY.md Q2): `{ kind, key, paths }`.
 * @param {unknown} value
 * @param {ReturnType<typeof problemList>} problems
 * @returns {{ kind: string, key: string, paths: string[] }}
 */
function readFinding(value, problems) {
  if (!isObject(value)) {
    problems.hard('finding', 'must be an object { kind, key, paths }')
    return { kind: '', key: '', paths: [] }
  }
  for (const key of Object.keys(value)) {
    if (!['kind', 'key', 'paths'].includes(key)) problems.unknown(`finding.${key}`)
  }
  return {
    kind: readString(value.kind, 'finding.kind', problems, { nonEmpty: true }),
    key: readString(value.key, 'finding.key', problems, { nonEmpty: true }),
    paths: value.paths === undefined ? [] : readStringList(value.paths, 'finding.paths', problems, repoPathProblem),
  }
}

/**
 * Turn the input of `task add`, `task import` or a planner into a complete task record (section 5.1).
 *
 * The result is always structurally sound: a field that could not be used is replaced by its default
 * and reported in `problems`. A record with problems must not be admitted (the contract gate rejects it
 * as `invalid`); it can still be stored, so the rejection is on the ledger. Keys the supervisor manages
 * (`status`, `attempts`, ...) are ignored in the input; any other unknown key is a problem.
 *
 * @param {unknown} input the partial record
 * @param {{ id?: string | null, origin?: string | null, now: string, strictKeys?: boolean }} options `id`
 *   overrides the input's id; `origin` overrides the input's origin; `now` is the creation timestamp
 *   (ISO); `strictKeys: false` tolerates unknown keys (stored records may carry fields a later version
 *   added)
 * @returns {{ record: object, problems: { path: string, message: string, soft: boolean }[] }} `record.id`
 *   is null when neither the options nor the input name a usable id
 */
/**
 * FLOW.md F3.3: a new task's area and scope before its record is checked. A task of the supervisor's own roles
 * (`auditor`, `steward`, `verifier`) that names no area gets the one its scope lies in, else `shared`; the planner
 * and a person name theirs. An empty scope in an area other than `shared` takes the area's paths.
 * @returns {{ input: unknown, scopeFrom: 'area' | null, inferred: boolean }}
 */
export function placeInArea(areas, input, origin) {
  if (!isObject(input)) return { input, scopeFrom: null, inferred: false }
  let given = input
  let inferred = false
  if (areas !== null && given.area === undefined && ['auditor', 'steward', 'verifier'].includes(origin ?? '')) {
    given = { ...given, area: areaOfScope(areas, Array.isArray(given.scope) ? given.scope : []) }
    inferred = true
  }
  const empty = given.scope === undefined || (Array.isArray(given.scope) && given.scope.length === 0)
  if (typeof given.area !== 'string' || !empty) return { input: given, scopeFrom: null, inferred }
  const filled = admitArea(areas, { area: given.area, scope: [] })
  return filled.scopeFrom === 'area' ? { input: { ...given, scope: filled.scope }, scopeFrom: 'area', inferred } : { input: given, scopeFrom: null, inferred }
}

/** FLOW.md F3: an area name, or `shared`. */
function readAreaName(value, problems) {
  const name = readString(value, 'area', problems, { nonEmpty: true })
  if (typeof name === 'string' && name !== SHARED && !AREA_NAME.test(name)) problems.hard('area', `must be an area name (${AREA_NAME}) or "${SHARED}"`)
  return name
}

export function normalizeTaskInput(input, { id = null, origin = null, now, strictKeys = true }) {
  const problems = problemList(strictKeys)
  const raw = isObject(input) ? input : {}
  if (!isObject(input)) problems.hard('', 'a task must be a JSON object')
  for (const key of Object.keys(raw)) {
    if (!INPUT_KEYS.includes(key) && !MANAGED_KEYS.includes(key)) problems.unknown(key)
  }
  const has = (key) => raw[key] !== undefined

  let taskId = null
  if (id !== null) taskId = id
  else if (has('id')) {
    if (isTaskId(raw.id)) taskId = raw.id
    else problems.hard('id', 'must match [A-Za-z0-9_-]{1,32}')
  }

  let kind = 'change'
  if (has('kind')) {
    if (TASK_KINDS.includes(raw.kind)) kind = raw.kind
    else problems.hard('kind', `must be one of ${TASK_KINDS.join(', ')}`)
  }
  let profile = DEFAULT_PROFILE
  if (has('profile')) {
    if (TASK_PROFILES.includes(raw.profile)) profile = raw.profile
    else problems.hard('profile', `must be one of ${TASK_PROFILES.join(', ')}`)
  }
  let taskOrigin = 'human'
  if (origin !== null) taskOrigin = origin
  else if (has('origin')) {
    if (TASK_ORIGINS.includes(raw.origin)) taskOrigin = raw.origin
    else problems.hard('origin', `must be one of ${TASK_ORIGINS.join(', ')}`)
  }
  const acceptance = has('acceptance')
    ? readStringList(raw.acceptance, 'acceptance', problems, (item) => (typeof item === 'string' && item.trim() !== '' ? null : 'must be a non-empty string'))
    : []

  const record = {
    id: taskId,
    title: readString(raw.title, 'title', problems, { nonEmpty: true }),
    goal: readString(raw.goal, 'goal', problems, { nonEmpty: true }),
    kind,
    ...(has('profile') ? { profile } : {}),
    ...(has('finding') ? { finding: readFinding(raw.finding, problems) } : {}),
    ...(has('rewrites') ? { rewrites: readStringList(raw.rewrites, 'rewrites', problems, repoPathProblem) } : {}),
    ...(has('preserve') ? { preserve: readPreserve(raw.preserve, problems) } : {}),
    priority: has('priority') ? readNumber(raw.priority, 'priority', problems, { fallback: 100 }) : 100,
    acceptance,
    ...(has('element') ? { element: readString(raw.element, 'element', problems, { nonEmpty: true }) } : {}),
    // FLOW.md F3: the area the task works in.
    ...(has('area') ? { area: readAreaName(raw.area, problems) } : {}),
    ...(has('requirements') ? { requirements: readStringList(raw.requirements, 'requirements', problems, (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? null : 'must be a requirement id') } : {}),
    check: readCommand(raw.check, 'check', problems, DEFAULT_CHECK_TIMEOUT),
    extraChecks: has('extraChecks') ? readExtraChecks(raw.extraChecks, acceptance.length, problems) : [],
    metric: readMetric(raw.metric, problems),
    protected: has('protected') ? readStringList(raw.protected, 'protected', problems, validateGlob) : [],
    scope: has('scope') ? readStringList(raw.scope, 'scope', problems, validateGlob) : [],
    deps: has('deps') ? readStringList(raw.deps, 'deps', problems, (item) => (isTaskId(item) ? null : 'must be a task id')) : [],
    entry: has('entry') && raw.entry !== null ? readCommand(raw.entry, 'entry', problems, DEFAULT_CHECK_TIMEOUT) : null,
    // FLOW.md F6.4: images of the candidate for its reviewer; absent (or null) when the task has none.
    ...(has('look') && raw.look !== null ? { look: readCommand(raw.look, 'look', problems, DEFAULT_LOOK_TIMEOUT) } : {}),
    contract: readContract(raw.contract, problems),
    origin: taskOrigin,
    status: 'proposed',
    statusReason: '',
    tier: 0,
    failedInTier: 0,
    verifyRounds: 0,
    rebaseRetries: 0,
    blockedBumped: false,
    attempts: [],
    flags: [],
    accepted: null,
    review: null,
    lease: null,
    createdAt: now,
    updatedAt: now,
  }
  crossFieldProblems(record, problems)
  return { record, problems: problems.list }
}

/**
 * The reasons a stored record cannot be admitted under rule 1 of the contract gate (section 7.1): an
 * empty `check.cmd`, an empty title or goal, an `improve` task without a metric, dependencies that do not
 * exist, a dependency cycle through this task.
 *
 * @param {object} task a stored record
 * @param {Map<string, object> | Record<string, object>} byId every task of the ledger, by id
 * @returns {string[]} empty when rule 1 holds
 */
export function admissionProblems(task, byId) {
  const lookup = byId instanceof Map ? byId : new Map(Object.entries(byId))
  const out = []
  const { problems } = normalizeTaskInput(task, { id: task.id, now: '', strictKeys: false })
  for (const problem of problems) out.push(problem.path === '' ? problem.message : `${problem.path} ${problem.message}`)
  for (const dep of task.deps) {
    if (dep !== task.id && !lookup.has(dep)) out.push(`deps: task ${dep} does not exist`)
  }
  if (tasksOnCycles([...lookup.values()]).has(task.id)) out.push('deps: the dependencies form a cycle through this task')
  return out
}
