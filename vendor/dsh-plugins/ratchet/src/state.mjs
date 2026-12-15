/**
 * Supervisor state: `state.json` (DESIGN.md section 5.3), loaded and saved through the sealed-write
 * helper of the integrity manifest.
 *
 * Loading fills in the defaults of section 5.3 for keys a file does not carry and checks the shape of
 * the rest; a file that is not a state document is an error, never silently replaced.
 *
 * Keys beyond section 5.3's block may appear, without defaults: `openCharges`, the frontier charges not
 * settled yet (`budget.mjs`; a state without it has no open charge); `batch`, the record of the batched
 * full-suite runs (section 7.10, `batch.mjs`; absent until the first run); `canaries`, the canary records
 * of reviewer runners other than `roles.verifier` (section 7.4).
 */
import { isObject } from './records.mjs'
import { utcDay } from './clock.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { parseJson, readTextIfExists } from './fsx.mjs'

/** Version of the `state.json` format. */
export const STATE_VERSION = 1

const COUNTERS = ['tick', 'consecutiveCrashes', 'consecutiveInfra', 'failedAttemptsSinceProgress', 'lastAcceptTick', 'activeTicksSinceAudit', 'acceptedSinceAudit']
const NULL_OR_OBJECT = ['integrating', 'halted', 'canary', 'goalMet']
const NULL_OR_STRING = ['integration', 'goalCheckedCommit']

/**
 * The state of a project on which nothing has happened yet: the defaults of section 5.3.
 * @param {{ day: string }} options `day` is the budget day, `YYYY-MM-DD` (UTC)
 * @returns {object} a new, mutable state document
 */
export function defaultState({ day }) {
  return {
    version: STATE_VERSION,
    tick: 0,
    integration: null,
    integrating: null,
    halted: null,
    holds: [],
    notices: [],
    consecutiveCrashes: 0,
    consecutiveInfra: 0,
    failedAttemptsSinceProgress: 0,
    lastAcceptTick: 0,
    activeTicksSinceAudit: 0,
    acceptedSinceAudit: 0,
    roleFailures: { audit: 0, plan: 0 },
    canary: null,
    budget: { day, frontierCalls: 0, frontierUsd: 0 },
    baselines: {},
    goalMet: null,
    goalCheckedCommit: null,
  }
}

/**
 * @param {unknown} value
 * @returns {boolean} whether the value is a non-negative integer
 */
function isCount(value) {
  return Number.isInteger(value) && value >= 0
}

/**
 * FLOW.md F12: `{ n, at, handbacks, gaps, audit, asked? }`, the last claim that the goal is met.
 * @param {unknown} claim
 * @returns {boolean}
 */
function goalClaimShape(claim) {
  return isObject(claim) && isCount(claim.n) && typeof claim.at === 'string' && isCount(claim.handbacks)
    && Array.isArray(claim.gaps) && claim.gaps.every((id) => typeof id === 'string')
    && (claim.audit === null || isCount(claim.audit)) && (claim.asked === undefined || typeof claim.asked === 'string')
}

/**
 * The problems of a `batch` record (section 7.10): `{ green, at, acceptedSince, failing, runs }`.
 * @param {unknown} batch
 * @returns {string[]}
 */
function batchProblems(batch) {
  if (!isObject(batch)) return ['batch must be an object { green, at, acceptedSince, failing, runs }']
  const problems = []
  const nullOrText = (value) => value === null || (typeof value === 'string' && value !== '')
  if (!nullOrText(batch.green)) problems.push('batch.green must be null or a commit')
  if (!nullOrText(batch.at)) problems.push('batch.at must be null or a timestamp')
  if (!isCount(batch.acceptedSince)) problems.push('batch.acceptedSince must be a non-negative integer')
  if (!isCount(batch.runs)) problems.push('batch.runs must be a non-negative integer')
  if (batch.failing !== null && !(isObject(batch.failing) && nullOrText(batch.failing.tip) && nullOrText(batch.failing.at))) {
    problems.push('batch.failing must be null or { tip, at }')
  }
  return problems
}

/**
 * Check a state document and fill in defaults for missing keys. Keys this version does not know are
 * kept as they are.
 *
 * @param {unknown} raw a parsed `state.json`, or a state about to be saved
 * @param {{ day: string, source?: string }} options `day`: the budget day used when the document has no
 *   budget; `source`: what the document is, for the error message
 * @returns {object} a new state document with every key of section 5.3
 * @throws {RatchetError} `E_STATE_INVALID` listing every problem
 */
export function normalizeState(raw, { day, source = 'state.json' }) {
  const fail = (problems) => new RatchetError('E_STATE_INVALID', `${source} is not a valid state document: ${problems.join('; ')}`, { source, problems })
  if (!isObject(raw)) throw fail(['it must be a JSON object'])
  const defaults = defaultState({ day })
  const state = { ...defaults, ...structuredClone(raw) }
  const problems = []
  if (state.version !== STATE_VERSION) problems.push(`version must be ${STATE_VERSION}, got ${JSON.stringify(state.version)}`)
  for (const key of COUNTERS) {
    if (!isCount(state[key])) problems.push(`${key} must be a non-negative integer`)
  }
  for (const key of NULL_OR_OBJECT) {
    if (state[key] !== null && !isObject(state[key])) problems.push(`${key} must be null or an object`)
  }
  for (const key of NULL_OR_STRING) {
    if (state[key] !== null && (typeof state[key] !== 'string' || state[key] === '')) problems.push(`${key} must be null or a non-empty string`)
  }
  if (!Array.isArray(state.holds) || !state.holds.every((hold) => isObject(hold) && typeof hold.kind === 'string')) {
    problems.push('holds must be an array of { kind, reason, since }')
  }
  if (!Array.isArray(state.notices) || !state.notices.every((notice) => isObject(notice) && typeof notice.kind === 'string')) {
    problems.push('notices must be an array of { kind, reason, since }')
  }
  if (!isObject(state.baselines)) problems.push('baselines must be an object')
  // Not a key of section 5.3's block: written by the budget for a frontier charge not settled yet.
  if (state.openCharges !== undefined && !(Array.isArray(state.openCharges) && state.openCharges.every((entry) => isObject(entry) && typeof entry.id === 'string' && entry.id !== ''))) {
    problems.push('openCharges must be an array of { id, role, runner, day, usd, startedAt, lockToken }')
  }
  // Section 7.10: written by the batched runs of the full suite.
  if (state.batch !== undefined) problems.push(...batchProblems(state.batch))
  if (state.testMigrationProtection !== undefined) {
    const migration = state.testMigrationProtection
    const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value)
    if (!isObject(migration) || typeof migration.enabled !== 'boolean' || !sha(migration.baseline) || !sha(migration.anchor)
        || !Array.isArray(migration.paths) || migration.paths.some((path) => typeof path !== 'string' || path === '')
        || (migration.retiredPaths !== undefined && (!Array.isArray(migration.retiredPaths) || migration.retiredPaths.some((path) => typeof path !== 'string' || path === '')))
        || (migration.transactions !== undefined && (!Array.isArray(migration.transactions) || migration.transactions.some((entry) =>
          !isObject(entry) || typeof entry.path !== 'string' || entry.path === '' || !/^[a-f0-9]{64}$/.test(entry.approvalSha256 ?? '') || !sha(entry.commit))))
        || (migration.policySha256 !== undefined && !/^[a-f0-9]{64}$/.test(migration.policySha256))
        || (migration.discoverySha256 !== undefined && !/^[a-f0-9]{64}$/.test(migration.discoverySha256))) {
      problems.push('testMigrationProtection must contain enabled, baseline, anchor, paths and a valid discovery hash')
    }
  }
  // Section 7.4: the canaries of reviewer runners other than roles.verifier, by runner name.
  if (state.canaries !== undefined && !(isObject(state.canaries) && Object.values(state.canaries).every((entry) => isObject(entry)))) {
    problems.push('canaries must be an object of { at, passed, detail, runner, fingerprint, wrongInARow } by runner name')
  }
  // FLOW.md F9: the cycle's record of standing jobs, when it last started each and which runs it acted on.
  if (state.jobs !== undefined && !(isObject(state.jobs) && Object.entries(state.jobs).every(([key, value]) => ['launched', 'consumed'].includes(key) && isObject(value)))) {
    problems.push('jobs must be an object of { launched, consumed }')
  }
  // FLOW.md F16: plans in a row whose tasks the contract gate all refused, while no plan has admitted work since.
  if (state.planRefusals !== undefined && !(isObject(state.planRefusals) && isCount(state.planRefusals.count) && Array.isArray(state.planRefusals.plans)
    && (state.planRefusals.asked === undefined || typeof state.planRefusals.asked === 'string'))) {
    problems.push('planRefusals must be { count, plans, asked? }')
  }
  // FLOW.md F21.2: runners whose provider stopped serving, and canaries waiting out an undetermined result.
  const timed = (record) => isObject(record) && typeof record.until === 'string' && isCount(record.failures)
  if (state.providers !== undefined && !(isObject(state.providers) && Object.values(state.providers).every((record) => timed(record) && typeof record.since === 'string' && typeof record.cause === 'string'))) {
    problems.push('providers must be an object of { since, until, cause, message, role, failures, fallback?, asked? }')
  }
  // FLOW.md F21.7: runs of a runner in a row that may be refusals in words Ratchet does not know.
  if (state.refusals !== undefined && !(isObject(state.refusals) && Object.values(state.refusals).every((record) => isObject(record)
    && typeof record.signature === 'string' && isCount(record.count) && Array.isArray(record.subjects)))) {
    problems.push('refusals must be an object of { signature, line, count, subjects, since }')
  }
  if (state.canaryRetry !== undefined && !(isObject(state.canaryRetry) && Object.values(state.canaryRetry).every(timed))) {
    problems.push('canaryRetry must be an object of { failures, until }')
  }
  // FLOW.md F12: the last plan's claim that the goal is met, while no plan has admitted work since.
  if (state.goalClaim !== undefined && !goalClaimShape(state.goalClaim)) {
    problems.push('goalClaim must be { n, at, handbacks, gaps, audit, asked? }')
  }
  if (!isObject(state.roleFailures)) problems.push('roleFailures must be an object')
  else {
    state.roleFailures = { ...defaults.roleFailures, ...state.roleFailures }
    for (const role of Object.keys(defaults.roleFailures)) {
      if (!isCount(state.roleFailures[role])) problems.push(`roleFailures.${role} must be a non-negative integer`)
    }
  }
  if (!isObject(state.budget)) problems.push('budget must be an object')
  else {
    state.budget = { ...defaults.budget, ...state.budget }
    if (typeof state.budget.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.budget.day)) problems.push('budget.day must be a YYYY-MM-DD date')
    if (!isCount(state.budget.frontierCalls)) problems.push('budget.frontierCalls must be a non-negative integer')
    if (typeof state.budget.frontierUsd !== 'number' || !Number.isFinite(state.budget.frontierUsd) || state.budget.frontierUsd < 0) {
      problems.push('budget.frontierUsd must be a non-negative number')
    }
  }
  if (problems.length > 0) throw fail(problems)
  return state
}

/**
 * Load `state.json`. A project without the file yet gets the defaults of section 5.3.
 * @param {{ paths: { state(): string }, clock: { now(): Date } }} ctx
 * @returns {object} the state document, with every key of section 5.3
 * @throws {RatchetError} `E_STATE_INVALID` when the file is not valid JSON or not a state document
 */
export function loadState(ctx) {
  const file = ctx.paths.state()
  const day = utcDay(ctx.clock.now())
  const text = readTextIfExists(file)
  if (text === null) return defaultState({ day })
  let raw
  try {
    raw = parseJson(text, file)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    throw new RatchetError('E_STATE_INVALID', `${file} is not valid JSON: ${error.cause?.message ?? error.message}`, { source: file, problems: ['not valid JSON'] }, { cause: error })
  }
  return normalizeState(raw, { day, source: file })
}

/**
 * Save `state.json` durably (temporary file, fsync, rename) through the sealed-write helper.
 * @param {{ paths: { state(): string }, clock: { now(): Date }, integrity: { writeJson(file: string, value: unknown): string } }} ctx
 * @param {object} state the whole state document
 * @returns {object} the document as written
 * @throws {RatchetError} `E_STATE_INVALID` when `state` is not a state document (nothing is written)
 */
export function saveState(ctx, state) {
  const checked = normalizeState(state, { day: utcDay(ctx.clock.now()), source: 'the state to save' })
  ctx.integrity.writeJson(ctx.paths.state(), checked)
  return checked
}

/**
 * Read, change and save `state.json` in one critical section of the integrity manifest, so a change made
 * by a command that does not hold the supervisor lock (`resume`, `unhalt`) is never lost to, and never
 * loses, a concurrent change made the same way. The file on disk must be what the manifest says.
 *
 * @param {{ paths: { state(): string }, clock: { now(): Date }, integrity: { updateJson(file: string, fn: Function, options?: object): unknown } }} ctx
 * @param {(state: object) => object | void} change receives the current state; returns the new state, or
 *   changes the given one in place and returns nothing
 * @returns {object} the state as written
 * @throws {RatchetError} `E_STATE_INVALID`; `E_INTEGRITY_VIOLATION` when `state.json` was changed outside ratchet
 */
export function updateState(ctx, change) {
  const file = ctx.paths.state()
  const day = utcDay(ctx.clock.now())
  return ctx.integrity.updateJson(file, (raw) => {
    const current = raw === null ? defaultState({ day }) : normalizeState(raw, { day, source: file })
    return normalizeState(change(current) ?? current, { day, source: 'the state to save' })
  })
}
