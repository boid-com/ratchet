/** Validate stored tasks and their attempts. Preserve compatibility with older records and optional fields. */
import { RatchetError } from './errors.mjs'
import { GUIDANCE_CODE } from './inbox.mjs'
import { isObject } from './records.mjs'
import {
  GAP_ITEMS_MAX, GAP_ITEM_MAX_CHARS, GUIDANCE_STATES, INFRA_CAUSES, INPUT_KEYS, KILL_REASONS,
  OPTIONAL_KEYS, OUTCOMES, REPORT_GAP_FIELDS, RUN_ENDINGS, TASK_STATUSES, TEST_FIX_STATUSES,
} from './task-fields.mjs'
import { isTaskId, normalizeTaskInput } from './task-input.mjs'

/**
 * @param {unknown} value
 * @returns {boolean} whether the value is null or a non-empty string
 */
function nullOrText(value) {
  return value === null || (typeof value === 'string' && value !== '')
}

/**
 * The problems of one stored attempt record.
 * @param {unknown} attempt
 * @param {string} path
 * @returns {string[]}
 */
function attemptProblems(attempt, path) {
  if (!isObject(attempt)) return [`${path} must be an object`]
  const out = []
  if (!Number.isInteger(attempt.n) || attempt.n < 1) out.push(`${path}.n must be a positive integer`)
  if (!Number.isInteger(attempt.tier) || attempt.tier < 0) out.push(`${path}.tier must be a non-negative integer`)
  if (!nullOrText(attempt.runner)) out.push(`${path}.runner must be null or a runner name`)
  for (const key of ['base', 'contractBase', 'commit', 'tree', 'evidence', 'endedAt']) {
    if (!nullOrText(attempt[key])) out.push(`${path}.${key} must be null or a non-empty string`)
  }
  if (typeof attempt.startedAt !== 'string' || attempt.startedAt === '') out.push(`${path}.startedAt must be a timestamp`)
  if (attempt.ended !== null && !RUN_ENDINGS.includes(attempt.ended)) out.push(`${path}.ended must be null or one of ${RUN_ENDINGS.join(', ')}`)
  if (attempt.killReason !== null && !KILL_REASONS.includes(attempt.killReason)) out.push(`${path}.killReason must be null or one of ${KILL_REASONS.join(', ')}`)
  if (typeof attempt.claimedDone !== 'boolean') out.push(`${path}.claimedDone must be true or false`)
  if (!OUTCOMES.includes(attempt.outcome)) out.push(`${path}.outcome must be one of the outcomes of section 6.3`)
  if (attempt.cause !== null && !INFRA_CAUSES.includes(attempt.cause)) out.push(`${path}.cause must be null or one of ${INFRA_CAUSES.join(', ')}`)
  if (attempt.feedback !== null && typeof attempt.feedback !== 'string') out.push(`${path}.feedback must be null or a string`)
  // Kept on a gated attempt for its late verification (section 7.4); absent on most records.
  const { verification, lateInfra, reference } = attempt
  if (verification !== undefined && verification !== null) {
    const sound = isObject(verification) && typeof verification.candidate === 'string' && typeof verification.decision === 'string'
      && Number.isInteger(verification.undeterminedInARow) && verification.undeterminedInARow >= 0
    if (!sound) out.push(`${path}.verification must be null or { candidate, decision, undeterminedInARow, at }`)
  }
  if (lateInfra !== undefined && lateInfra !== null) {
    const sound = isObject(lateInfra) && Number.isInteger(lateInfra.inARow) && lateInfra.inARow >= 1 && INFRA_CAUSES.includes(lateInfra.cause)
    if (!sound) out.push(`${path}.lateInfra must be null or { inARow, cause, at }`)
  }
  if (reference !== undefined && reference !== null && !(isObject(reference) && typeof reference.setup === 'string')) {
    out.push(`${path}.reference must be null or { setup, check, extraChecks }`)
  }
  // FLOW.md F5.3: what the worker said it left open or did not run, when it said anything.
  for (const field of REPORT_GAP_FIELDS) {
    const items = attempt[field]
    if (items === undefined) continue
    const sound = Array.isArray(items) && items.length > 0 && items.length <= GAP_ITEMS_MAX
      && items.every((item) => typeof item === 'string' && item !== '' && item.length <= GAP_ITEM_MAX_CHARS)
    if (!sound) out.push(`${path}.${field} must be 1 to ${GAP_ITEMS_MAX} non-empty strings of at most ${GAP_ITEM_MAX_CHARS} characters`)
  }
  // FLOW.md F6.4: the images of the try's look and whether the reviewer was shown them; absent without a look.
  if (attempt.look !== undefined && !lookRecordSound(attempt.look)) out.push(`${path}.look must be { images: [{ name, bytes, sha256 }], looked, state }`)
  // QUALITY.md Q12: counts only; absent when the run left no step record.
  if (attempt.attention !== undefined && !(isObject(attempt.attention) && Object.values(attempt.attention).every((value) => value === null || (Number.isFinite(value) && value >= 0)))) {
    out.push(`${path}.attention must be an object of counts`)
  }
  return out
}

/**
 * Whether an attempt's `look` record has its shape (FLOW.md F6.4).
 * @param {unknown} look
 * @returns {boolean}
 */
function lookRecordSound(look) {
  return isObject(look) && typeof look.looked === 'boolean' && ['ok', 'failed', 'undetermined'].includes(look.state) && Array.isArray(look.images)
    && look.images.every((image) => isObject(image) && typeof image.name === 'string' && Number.isInteger(image.bytes) && typeof image.sha256 === 'string')
}

/**
 * The problems of a task's `testFixes` (section 7.9): an array of records, each with a positive `n`, a
 * known status and a list of problems.
 * @param {unknown} value
 * @returns {string[]}
 */
function testFixProblems(value) {
  if (!Array.isArray(value)) return ['testFixes must be an array']
  const out = []
  value.forEach((fix, index) => {
    const path = `testFixes[${index}]`
    if (!isObject(fix)) {
      out.push(`${path} must be an object`)
      return
    }
    if (!Number.isInteger(fix.n) || fix.n < 1) out.push(`${path}.n must be a positive integer`)
    if (!TEST_FIX_STATUSES.includes(fix.status)) out.push(`${path}.status must be one of ${TEST_FIX_STATUSES.join(', ')}`)
    if (!Array.isArray(fix.problems)) out.push(`${path}.problems must be an array`)
  })
  return out
}

/**
 * The structural problems of a stored task record: wrong types, unknown statuses, malformed nested
 * records. A record with any of these is not a task record. Rules about content that a rejected task may
 * break (an empty `check.cmd`, an `improve` task without a metric) are not reported here; see
 * `admissionProblems`.
 *
 * @param {unknown} task
 * @returns {string[]} empty when the record is sound
 */
export function validateTask(task) {
  if (!isObject(task)) return ['a task record must be a JSON object']
  const out = []
  if (!isTaskId(task.id)) out.push('id must match [A-Za-z0-9_-]{1,32}')
  const { problems } = normalizeTaskInput(task, { id: isTaskId(task.id) ? task.id : null, now: '', strictKeys: false })
  for (const problem of problems) {
    if (!problem.soft) out.push(problem.path === '' ? problem.message : `${problem.path} ${problem.message}`)
  }
  for (const key of INPUT_KEYS) {
    if (!OPTIONAL_KEYS.includes(key) && task[key] === undefined) out.push(`${key} is missing`)
  }
  if (!TASK_STATUSES.includes(task.status)) out.push(`status must be one of ${TASK_STATUSES.join(', ')}`)
  if (typeof task.statusReason !== 'string') out.push('statusReason must be a string')
  if (task.replacementTaskId !== undefined && (task.status !== 'superseded' || !isTaskId(task.replacementTaskId) || task.replacementTaskId === task.id)) {
    out.push('replacementTaskId must name another task and requires superseded status')
  }
  for (const key of ['tier', 'failedInTier', 'verifyRounds', 'rebaseRetries']) {
    if (!Number.isInteger(task[key]) || task[key] < 0) out.push(`${key} must be a non-negative integer`)
  }
  if (typeof task.blockedBumped !== 'boolean') out.push('blockedBumped must be true or false')
  if (!Array.isArray(task.attempts)) out.push('attempts must be an array')
  else task.attempts.forEach((attempt, index) => out.push(...attemptProblems(attempt, `attempts[${index}]`)))
  if (!Array.isArray(task.flags) || !task.flags.every((flag) => typeof flag === 'string' && flag !== '')) out.push('flags must be an array of strings')
  if (task.accepted !== null) {
    const accepted = task.accepted
    const sound = isObject(accepted) && ['commit', 'tree', 'base', 'at', 'receipt'].every((key) => typeof accepted[key] === 'string' && accepted[key] !== '')
    if (!sound) out.push('accepted must be null or { commit, tree, base, at, receipt }')
  }
  if (task.review !== null && !(isObject(task.review) && typeof task.review.ackedAt === 'string')) out.push('review must be null or { ackedAt }')
  if (task.lease !== null) {
    const lease = task.lease
    const sound = isObject(lease) && typeof lease.lockToken === 'string' && lease.lockToken !== '' && Number.isInteger(lease.attempt) && lease.attempt >= 1 && typeof lease.startedAt === 'string'
      && (lease.guidanceCode === undefined || (typeof lease.guidanceCode === 'string' && GUIDANCE_CODE.test(lease.guidanceCode)))
    if (!sound) out.push('lease must be null or { lockToken, attempt, startedAt, guidanceCode? }')
  }
  if (task.testFixes !== undefined) out.push(...testFixProblems(task.testFixes))
  if (task.guidance !== undefined) out.push(...guidanceProblems(task.guidance))
  if (task.lease !== null && task.status !== 'running') out.push('only a running task carries a lease')
  // FLOW.md F22: a park defers a ready task, and any change of status ends it.
  if (task.parkedUntil !== undefined && (task.status !== 'ready' || typeof task.parkedUntil !== 'string' || !Number.isFinite(Date.parse(task.parkedUntil)))) {
    out.push('parkedUntil must be a timestamp, and only a ready task carries one')
  }
  if (task.status === 'running' && task.lease === null) out.push('a running task must carry a lease')
  for (const key of ['createdAt', 'updatedAt']) {
    if (typeof task[key] !== 'string' || task[key] === '') out.push(`${key} must be a timestamp`)
  }
  return out
}

/**
 * @param {unknown} value a parsed task file
 * @param {string} source what it is, for the error message
 * @returns {object} `value`
 * @throws {RatchetError} `E_LEDGER_INVALID`
 */
export function assertTaskRecord(value, source) {
  const problems = validateTask(value)
  if (problems.length > 0) {
    throw new RatchetError('E_LEDGER_INVALID', `${source} is not a valid task record: ${problems.join('; ')}`, { source, problems })
  }
  return value
}

const GUIDANCE_ENTRY_ID = /^G[1-9]\d{0,8}$/

/**
 * @param {unknown} list a task's `guidance`
 * @returns {string[]} what is wrong with it
 */
function guidanceProblems(list) {
  if (!Array.isArray(list)) return ['guidance must be a list']
  const out = []
  list.forEach((entry, index) => {
    const sound = isObject(entry) && GUIDANCE_ENTRY_ID.test(entry.id) && typeof entry.text === 'string' && GUIDANCE_STATES.includes(entry.state)
      && (entry.attempt === null || Number.isInteger(entry.attempt))
    if (!sound) out.push(`guidance[${index}] must be { id, text, by, at, state, attempt, deliveredAt }`)
  })
  return out
}

/**
 * The number of a task's next attempt: one above the highest recorded.
 * @param {object} task
 * @returns {number}
 */
export function nextAttemptNumber(task) {
  return task.attempts.reduce((highest, attempt) => Math.max(highest, attempt.n), 0) + 1
}

/**
 * Build an attempt record (section 5.1) with every field present.
 * @param {object} fields at least `n`, `tier`, `startedAt`; the rest default to "nothing happened yet"
 * @returns {object}
 */
export function newAttemptRecord(fields) {
  return {
    n: fields.n,
    tier: fields.tier,
    runner: fields.runner ?? null,
    base: fields.base ?? null,
    contractBase: fields.contractBase ?? null,
    startedAt: fields.startedAt,
    endedAt: fields.endedAt ?? null,
    ended: fields.ended ?? null,
    killReason: fields.killReason ?? null,
    claimedDone: fields.claimedDone ?? false,
    outcome: fields.outcome ?? null,
    cause: fields.cause ?? null,
    commit: fields.commit ?? null,
    tree: fields.tree ?? null,
    feedback: fields.feedback ?? null,
    evidence: fields.evidence ?? null,
    // QUALITY.md Q12: the attention measures of the worker run, when the run left a step record.
    ...(fields.attention === undefined || fields.attention === null ? {} : { attention: fields.attention }),
    // Section 11.5: the worker was given the operator's guidance while it ran.
    ...(fields.steered === true ? { steered: true } : {}),
    // FLOW.md F5: the try's review decision, and what its worker said it left open or did not run.
    ...(fields.verification === undefined || fields.verification === null ? {} : { verification: fields.verification }),
    ...reportGaps(fields),
    // FLOW.md F6.4: the images of the try's look, and whether its reviewer was shown them.
    ...(fields.look === undefined || fields.look === null ? {} : { look: fields.look }),
    // RR-11: the start the try got, when the previous try's changes were asked for (`contract.startFrom`).
    ...(fields.start === undefined || fields.start === null ? {} : { start: fields.start }),
  }
}

/**
 * The non-blank strings of a report field given as a string or a list, at most `GAP_ITEMS_MAX` of them, each
 * at most `GAP_ITEM_MAX_CHARS` characters.
 * @param {unknown} value
 * @returns {string[]}
 */
export function gapItems(value) {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return list
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .slice(0, GAP_ITEMS_MAX)
    .map((item) => (item.trim().length > GAP_ITEM_MAX_CHARS ? `${item.trim().slice(0, GAP_ITEM_MAX_CHARS - 1)}…` : item.trim()))
}

/**
 * FLOW.md F5.3: the gap fields of a report or an attempt record that has them, non-empty ones only.
 * @param {object | null | undefined} source a validated report, or an attempt record
 * @returns {{ open?: string[], notVerified?: string[] }}
 */
export function reportGaps(source) {
  const gaps = {}
  for (const field of REPORT_GAP_FIELDS) {
    if (Array.isArray(source?.[field]) && source[field].length > 0) gaps[field] = [...source[field]]
  }
  return gaps
}

/**
 * A copy of a task with an attempt record stored: appended, or replacing the record with the same `n`
 * (a late verification rewrites its attempt in place, section 7.4).
 * @param {object} task
 * @param {object} record a complete attempt record with an outcome
 * @returns {object}
 */
export function withAttempt(task, record) {
  const problems = attemptProblems(record, 'attempt')
  if (problems.length > 0) throw new TypeError(`ledger: not an attempt record: ${problems.join('; ')}`)
  const index = task.attempts.findIndex((attempt) => attempt.n === record.n)
  const attempts = [...task.attempts]
  if (index === -1) attempts.push(record)
  else attempts[index] = record
  attempts.sort((a, b) => a.n - b.n)
  return { ...task, attempts }
}
