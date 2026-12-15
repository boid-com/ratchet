/**
 * The ledger of DESIGN.md section 5: one JSON file per task under `tasks/`, written only by the
 * supervisor and the CLI, always through the sealed-write helper.
 *
 * This module owns:
 *
 * - the task record (section 5.1): normalization of human or planner input, validation of stored
 *   records, id allocation;
 * - the status table (section 5.2): every status change goes through `transitionTask`, which refuses a
 *   transition the table does not allow (`E_TRANSITION`) and journals `task.status`;
 * - attempt records;
 * - dependencies: missing ids, cycles, and what a dependency's status means for its dependents;
 * - eligibility, ordering and batch selection (section 6.2);
 * - the effective protected set (section 7.1 step 3);
 * - the counting rules of section 6.3 as pure functions (`decideOutcome`, `countOutcome`,
 *   `resetForRetry`): given a task and an outcome they say what the task's counters and status become
 *   and which escalation is due; the orchestrator applies the answer.
 *
 * Reads and writes are synchronous. Every write is a read-modify-write of the file on disk inside the
 * integrity manifest's critical section, so two changes never lose each other.
 */
import { admitArea, areasOn, loadAreas } from './areas.mjs'
import { elementRevision, loadDiscovery, revisionCurrent } from './discovery.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { settleMootQuestions } from './escalations.mjs'
import { isTempName, jsonText, listDir, parseJson, readTextIfExists } from './fsx.mjs'
import { matchAny } from './globs.mjs'
import { isObject } from './records.mjs'
import {
  FLOW_TASK_FLAGS, GUIDANCE_CLEARED_BY, GUIDANCE_CLOSED, GUIDANCE_MAX_CHARS, GUIDANCE_MAX_PENDING,
  GUIDANCE_STATES, HUMAN_ONLY_FROM, TASK_FLAGS, TASK_ORIGINS, TASK_STATUSES, TRANSITIONS,
} from './task-fields.mjs'
import { dependencyState, dependsOn, indexTasks } from './task-graph.mjs'
import { admissionProblems, isTaskId, normalizeTaskInput, placeInArea } from './task-input.mjs'
import { resetForRetry } from './task-outcomes.mjs'
import { assertTaskRecord } from './task-record.mjs'

export {
  CHECK_ORIGINS, DEFAULT_LOOK_TIMEOUT, DEPENDENCY_DEAD, DEPENDENCY_DONE, FAILED_OUTCOMES,
  FLOW_TASK_FLAGS, GAP_ITEMS_MAX, GAP_ITEM_MAX_CHARS, GUIDANCE_MAX_CHARS, GUIDANCE_MAX_PENDING,
  GUIDANCE_STATES, HUMAN_ONLY_FROM, INFRA_CAUSES, KILL_REASONS, MAX_METRIC_PAIRS, MAX_PRESERVED,
  OUTCOMES, REPORT_GAP_FIELDS, RUN_ENDINGS, TASK_FLAGS, TASK_KINDS, TASK_ORIGINS, TASK_STATUSES,
  TEST_FIX_STATUSES, TRANSITIONS,
} from './task-fields.mjs'
export {
  awaitsApproval, dependencyState, dispatchCandidates, dispatchSkipped, indexTasks, isEligible,
  orderTasks, selectBatch, tasksOnCycles,
} from './task-graph.mjs'
export { admissionProblems, isTaskId, normalizeTaskInput, repoPathProblem } from './task-input.mjs'
export { countOutcome, decideOutcome, resetForRetry } from './task-outcomes.mjs'
export { gapItems, newAttemptRecord, nextAttemptNumber, reportGaps, validateTask, withAttempt } from './task-record.mjs'

const AUTO_ID = /^T(\d{4,9})$/

/**
 * The integration branch as a full ref name.
 * @param {{ integrationBranch: string }} config `ctx.config`
 * @returns {string} `refs/heads/<integrationBranch>`
 */
export function integrationRef(config) {
  return `refs/heads/${config.integrationBranch}`
}

/** FLOW.md F17.1, F17.5: where commits put on the integration branch outside ratchet are kept. */
export const FOREIGN_REF_PREFIX = 'refs/heads/ratchet/foreign/'

/**
 * FLOW.md F17.1, F17.5: a new branch name under `FOREIGN_REF_PREFIX`, from the time.
 * @param {object} ctx
 * @param {string} [suffix]
 * @returns {string}
 */
export function foreignRef(ctx, suffix = '') {
  return `${FOREIGN_REF_PREFIX}${ctx.clock.iso().replace(/[:.]/g, '-')}${suffix}`
}

/** Namespace of task refs, also used to ask Git which acceptances a batch covered. */
export const TASK_REF_PREFIX = 'refs/heads/ratchet/task/'

/**
 * The branch that marks the accepted commit of a task.
 * @param {string} taskId
 * @returns {string} `refs/heads/ratchet/task/<id>`
 */
export function taskRef(taskId) {
  return TASK_REF_PREFIX + taskId
}

/**
 * The branch that keeps the contract commit of a task.
 * @param {string} taskId
 * @returns {string} `refs/heads/ratchet/contract/<id>`
 */
export function contractRef(taskId) {
  return `refs/heads/ratchet/contract/${taskId}`
}

/**
 * The branch that holds the candidate of an attempt.
 * @param {string} taskId
 * @param {number} attempt
 * @returns {string} `refs/heads/ratchet/wip/<id>-a<n>`
 */
export function wipRef(taskId, attempt) {
  return `refs/heads/ratchet/wip/${taskId}-a${attempt}`
}

/**
 * The ids of every task in the ledger, sorted.
 * @param {{ paths: { tasksDir(): string } }} ctx
 * @returns {string[]}
 */
export function listTaskIds(ctx) {
  return listDir(ctx.paths.tasksDir())
    .filter((name) => name.endsWith('.json') && !isTempName(name))
    .map((name) => name.slice(0, -'.json'.length))
    .filter(isTaskId)
    .sort()
}

/**
 * Whether a task with this id exists.
 * @param {object} ctx
 * @param {string} id
 * @returns {boolean}
 */
export function taskExists(ctx, id) {
  return isTaskId(id) && readTextIfExists(ctx.paths.task(id)) !== null
}

/**
 * Read one task record, or null when there is none.
 * @param {object} ctx
 * @param {string} id
 * @returns {object | null}
 * @throws {RatchetError} `E_LEDGER_INVALID` when the file is not a task record
 */
export function readTask(ctx, id) {
  if (!isTaskId(id)) return null
  const file = ctx.paths.task(id)
  const text = readTextIfExists(file)
  if (text === null) return null
  let value
  try {
    value = parseJson(text, file)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    throw new RatchetError('E_LEDGER_INVALID', `${file} is not valid JSON`, { source: file, problems: ['not valid JSON'] }, { cause: error })
  }
  return assertTaskRecord(value, file)
}

/**
 * Read one task record.
 * @param {object} ctx
 * @param {string} id
 * @returns {object}
 * @throws {RatchetError} `E_NOT_FOUND_TASK` (exit 3) when there is no such task; `E_LEDGER_INVALID`
 */
export function loadTask(ctx, id) {
  const task = readTask(ctx, id)
  if (task === null) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
  return task
}

/**
 * Read every task record, sorted by id.
 * @param {object} ctx
 * @returns {object[]}
 * @throws {RatchetError} `E_LEDGER_INVALID`
 */
export function loadTasks(ctx) {
  return listTaskIds(ctx).map((id) => loadTask(ctx, id))
}

/**
 * The next id ratchet assigns: `T` plus at least four digits, one above the highest such id in use.
 * @param {object} ctx
 * @param {Iterable<string>} [reserved] ids that are spoken for although no file exists yet
 * @returns {string}
 */
export function allocateTaskId(ctx, reserved = []) {
  let highest = 0
  for (const id of [...listTaskIds(ctx), ...reserved]) {
    const match = AUTO_ID.exec(id)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return `T${String(highest + 1).padStart(4, '0')}`
}

/**
 * Create a task record with status `proposed` and journal `task.created`. The record is stored even when
 * the input has problems, because a task the contract gate refuses is "stored as rejected" (section
 * 7.1); the caller must hand `problems` to the contract gate (`contract.submitTasks` does).
 *
 * @param {object} ctx
 * @param {unknown} input partial record (see `normalizeTaskInput`)
 * @param {{ id?: string | null, origin?: string | null, flags?: string[] }} [options] `id`: use this id
 *   instead of the input's (default: the input's id, else the next `T0001`-style id)
 * @returns {{ task: object, problems: { path: string, message: string, soft: boolean }[] }}
 * @throws {RatchetError} `E_USAGE_TASK_ID` for an id that cannot be used, `E_USAGE_TASK_EXISTS` when the
 *   id is taken (both exit 3; nothing is written)
 */
export function createTask(ctx, input, { id = null, origin = null, flags = [] } = {}) {
  if (id !== null && !isTaskId(id)) throw new RatchetError('E_USAGE_TASK_ID', `not a usable task id: ${JSON.stringify(id)} (use [A-Za-z0-9_-]{1,32})`, { taskId: id })
  if (origin !== null && !TASK_ORIGINS.includes(origin)) throw new TypeError(`createTask: unknown origin ${JSON.stringify(origin)}`)
  if (id === null && isObject(input) && input.id !== undefined && !isTaskId(input.id)) {
    throw new RatchetError('E_USAGE_TASK_ID', `not a usable task id: ${JSON.stringify(input.id)} (use [A-Za-z0-9_-]{1,32})`, { taskId: input.id })
  }
  // FLOW.md F3.3: with areas on, a task of the supervisor's own roles gets the area its scope lies in, and an
  // empty scope in an area takes the area's paths, before the record is checked.
  const areas = areasOn(ctx.config) ? loadAreas(ctx) : null
  const placed = areas === null ? { input, scopeFrom: null } : placeInArea(areas, input, origin)
  const { record, problems } = normalizeTaskInput(placed.input, { id, origin, now: ctx.clock.iso() })
  if (record.id === null) record.id = allocateTaskId(ctx)
  const discovery = loadDiscovery(ctx)
  if (discovery && record.element) record.elementRevision = elementRevision(ctx, discovery, record.element)
  const admitted = areasOn(ctx.config) ? admitArea(areas, record) : null
  record.flags = withFlags(record, flags).flags
  assertTaskRecord(record, `task ${record.id}`)
  const file = ctx.paths.task(record.id)
  ctx.integrity.update(file, (current) => {
    if (current !== null) throw new RatchetError('E_USAGE_TASK_EXISTS', `a task with id ${record.id} already exists`, { taskId: record.id })
    return jsonText(record)
  })
  ctx.journal.append('task.created', { taskId: record.id, origin: record.origin })
  const warned = admitted !== null && admitted.problems.length > 0 && ctx.config.areas.enforce === 'warn'
  if (record.area !== undefined || warned) {
    ctx.journal.append('task.area', {
      taskId: record.id, area: record.area ?? null, by: record.origin,
      ...(placed.scopeFrom === 'area' ? { scopeFrom: 'area' } : {}),
      ...(placed.inferred ? { inferred: true } : {}),
      ...(warned ? { problems: admitted.problems } : {}),
    })
  }
  return { task: record, problems }
}

/**
 * Whether the status table allows a transition.
 * @param {string} from
 * @param {string} to
 * @param {{ by?: 'supervisor' | 'human' | 'split' | 'testfix' | 'check-review' | 'regression-batch' }} [options] who asks; leaving
 *   `blocked` or `failed` is for a human only, except supervisor transitions each reserved for one
 *   case (section 5.2): `split` (section 7.8) and `testfix` (section 7.9) may only take `blocked` to
 *   `ready`, `check-review` (section 7.9) may only take `failed` to `blocked`, and `regression-batch`
 *   (section 7.10) may only take `accepted` back to `ready`: a batched run of the full suite found that
 *   the task broke it and reverted it; nothing else leaves `accepted` but `merged`
 * @returns {boolean}
 */
export function canTransition(from, to, { by = 'supervisor' } = {}) {
  if (by === 'manager') return ['failed', 'blocked'].includes(from) && to === 'ready'
  if (by === 'regression-batch') return from === 'accepted' && to === 'ready'
  // Section 7.9: a failed task whose check a check review found broken waits for its test fix.
  if (by === 'check-review') return from === 'failed' && to === 'blocked'
  if (!Object.hasOwn(TRANSITIONS, from) || !TRANSITIONS[from].includes(to)) return false
  // Section 7.8: a task blocked as "needs-split" returns to ready once a split gave it its prerequisites;
  // section 7.9: a task blocked as "check-broken" returns to ready once its test fix was applied;
  // FLOW.md F15.3: a task blocked as "check-missing" returns to ready once the file its check names is there.
  if (by === 'split' || by === 'testfix' || by === 'check-found') return from === 'blocked' && to === 'ready'
  return !(HUMAN_ONLY_FROM.includes(from) && by !== 'human')
}

/**
 * Throw unless the status table allows a transition.
 * @param {string} from
 * @param {string} to
 * @param {{ by?: 'supervisor' | 'human' | 'split' | 'regression-batch', taskId?: string }} [options]
 * @returns {void}
 * @throws {RatchetError} `E_TRANSITION` (exit 3)
 */
export function assertTransition(from, to, { by = 'supervisor', taskId } = {}) {
  if (canTransition(from, to, { by })) return
  const humanOnly = Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to)
  throw new RatchetError(
    'E_TRANSITION',
    `illegal status transition${taskId ? ` of task ${taskId}` : ''}: ${from} -> ${to}${humanOnly ? ' (only a human action may do this)' : ''}`,
    { taskId, from, to, by },
  )
}

/**
 * Read, change and write one task record in one critical section. `change` receives a copy of the stored
 * record and returns the new record (or changes the copy in place and returns nothing). The status
 * cannot be changed here (use `transitionTask`); `updatedAt` is set.
 *
 * @param {object} ctx
 * @param {string} id
 * @param {(task: object) => object | void} change
 * @returns {object} the record as written
 * @throws {RatchetError} `E_NOT_FOUND_TASK`, `E_LEDGER_INVALID` (the result is not a task record),
 *   `E_INTEGRITY_VIOLATION` (the file was changed outside ratchet), `E_LOCK_LOST`
 */
export function updateTask(ctx, id, change) {
  return rewriteTask(ctx, id, (task) => {
    const { status } = task
    const next = change(task) ?? task
    if (next.status !== status) throw new TypeError('updateTask: the status is changed with transitionTask, not here')
    return next
  })
}

/** The statuses in which a human may change a task's fields (section 11.4). */
export const EDITABLE_STATUSES = Object.freeze(['proposed', 'ready', 'blocked', 'failed'])

/** The fields `task edit` may change (section 11.4). The check, the contract, the kind and the metric are not among them. */
export const EDITABLE_FIELDS = Object.freeze(['title', 'goal', 'acceptance', 'scope', 'protected', 'deps', 'requirements', 'priority', 'area', 'look'])

/** The status reason of a task the human put on hold (section 11.4). */
export const HUMAN_HOLD = 'human-hold'

/**
 * Whether something protects a task's check (section 7.1 rule 3), judged from the task and the
 * configuration alone: its protected globs, contract files and metric files, the project's protected globs
 * and the structured-check inputs.
 * @param {{ config: object }} ctx
 * @param {object} task
 * @returns {boolean}
 */
function protectsCheck(ctx, task) {
  return task.protected.length > 0 || ctx.config.project.protected.length > 0 || task.contract.files.length > 0
    || (task.metric !== null && !task.metric.heldout && task.metric.files.length > 0)
    || Object.values(ctx.config.checks ?? {}).some((policy) => (policy.inputs ?? []).length > 0)
}

/**
 * What would be wrong with the edited record that was not wrong with the stored one (section 11.4).
 * Called inside the manifest's critical section, so every other task is read as it is now.
 * @param {object} ctx
 * @param {object} stored
 * @param {object} next
 * @param {(task: object) => string[]} problemsOf further rule-1 problems of a record (mission, discovery)
 * @returns {string[]}
 */
function editProblems(ctx, stored, next, problemsOf) {
  const tasks = loadTasks(ctx)
  const before = new Set([...admissionProblems(stored, indexTasks(tasks)), ...problemsOf(stored)])
  const after = indexTasks(tasks.map((task) => (task.id === next.id ? next : task)))
  const problems = [...admissionProblems(next, after), ...problemsOf(next)].filter((problem) => !before.has(problem))
  for (const check of next.extraChecks) {
    if (Number.isInteger(check.acceptance) && check.acceptance >= next.acceptance.length) {
      problems.push(`acceptance: extra check ${check.id} refers to statement ${check.acceptance}, which the new list does not have`)
    }
  }
  if (protectsCheck(ctx, stored) && !protectsCheck(ctx, next) && !next.flags.includes('self-graded')) {
    problems.push('protected: nothing would protect the check any more (section 7.1 rule 3)')
  }
  return [...new Set(problems)]
}

/**
 * Change fields of a task that waits (section 11.4): `proposed`, `ready`, `blocked` or `failed`. The record
 * is read, checked and written in one critical section of the integrity manifest; an edit that changes no
 * field writes nothing. Journals nothing (the CLI journals the human action).
 *
 * @param {object} ctx
 * @param {string} id
 * @param {Record<string, unknown>} changes new values by field, each one of `EDITABLE_FIELDS`
 * @param {{ problemsOf?: (task: object) => string[] }} [options] further rule-1 problems of a record (the
 *   mission's and discovery's rules); only problems the stored record did not have refuse the edit
 * @returns {{ task: object, fields: string[], before: Record<string, unknown> }} `fields`: the fields whose
 *   value changed, empty when nothing was written; `before`: their previous values
 * @throws {RatchetError} `E_NOT_FOUND_TASK`; `E_TRANSITION` when the task is not waiting; `E_USAGE_TASK_EDIT`
 *   when no field is named or the edited record breaks a rule (all exit 3, nothing written)
 */
export function editTask(ctx, id, changes, { problemsOf = () => [] } = {}) {
  const names = Object.keys(changes)
  if (names.length === 0) throw new RatchetError('E_USAGE_TASK_EDIT', 'name at least one field to change', { taskId: id })
  for (const name of names) {
    if (!EDITABLE_FIELDS.includes(name)) throw new TypeError(`editTask: ${name} is not an editable field`)
  }
  if (!isTaskId(id)) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
  const file = ctx.paths.task(id)
  let result = null
  ctx.integrity.updateJson(file, (stored) => {
    if (stored === null) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
    assertTaskRecord(stored, file)
    if (!EDITABLE_STATUSES.includes(stored.status)) {
      throw new RatchetError('E_TRANSITION', `task ${id} is ${stored.status}; only a proposed, ready, blocked or failed task can be changed`, { taskId: id, from: stored.status })
    }
    const next = structuredClone(stored)
    for (const name of names) next[name] = structuredClone(changes[name])
    const fields = names.filter((name) => JSON.stringify(stored[name]) !== JSON.stringify(next[name]))
    if (fields.length === 0) {
      result = { task: stored, fields: [], before: {} }
      return undefined
    }
    const problems = editProblems(ctx, stored, next, problemsOf)
    if (problems.length > 0) {
      throw new RatchetError('E_USAGE_TASK_EDIT', `the change of task ${id} is refused: ${problems.join('; ')}`, { taskId: id, problems })
    }
    next.updatedAt = ctx.clock.iso()
    assertTaskRecord(next, `the new record of task ${id}`)
    result = { task: next, fields, before: Object.fromEntries(fields.map((name) => [name, stored[name]])) }
    return next
  })
  return result
}

/**
 * Add a guidance entry to a task (section 11.5): state `pending`, id `G` and the next number of the task.
 * One sealed write; takes no lock.
 * @param {object} ctx
 * @param {string} id
 * @param {{ text: string, by: string }} message
 * @returns {{ task: object, entry: object }}
 * @throws {RatchetError} `E_NOT_FOUND_TASK`; `E_TRANSITION` for a task in a final status; `E_USAGE_GUIDANCE`
 *   for an empty or long text or a task with the most entries already waiting (all exit 3, nothing written)
 */
export function addGuidance(ctx, id, { text, by }) {
  const body = String(text ?? '').trim()
  if (body === '') throw new RatchetError('E_USAGE_GUIDANCE', 'guidance needs some text', { taskId: id })
  if (body.length > GUIDANCE_MAX_CHARS) {
    throw new RatchetError('E_USAGE_GUIDANCE', `guidance is at most ${GUIDANCE_MAX_CHARS} characters (this has ${body.length})`, { taskId: id })
  }
  let entry = null
  const task = updateTask(ctx, id, (stored) => {
    if (GUIDANCE_CLOSED.includes(stored.status)) {
      throw new RatchetError('E_TRANSITION', `task ${id} is ${stored.status}; it takes no guidance`, { taskId: id, from: stored.status })
    }
    const list = stored.guidance ?? []
    if (list.filter((existing) => existing.state === 'pending').length >= GUIDANCE_MAX_PENDING) {
      throw new RatchetError('E_USAGE_GUIDANCE', `task ${id} already has ${GUIDANCE_MAX_PENDING} guidance entries waiting; clear one, or wait until a worker reads them`, { taskId: id })
    }
    const n = 1 + list.reduce((highest, existing) => Math.max(highest, Number(existing.id.slice(1)) || 0), 0)
    entry = { id: `G${n}`, text: body, by, at: ctx.clock.iso(), state: 'pending', attempt: null, deliveredAt: null }
    stored.guidance = [...list, entry]
  })
  return { task, entry }
}

/**
 * Clear guidance that waits: one entry, or every pending one (section 11.5). Writes nothing when nothing
 * waits.
 * @param {object} ctx
 * @param {string} id
 * @param {string | null} [guidanceId]
 * @returns {string[]} the ids cleared
 * @throws {RatchetError} `E_NOT_FOUND_TASK`; `E_USAGE_GUIDANCE` when the named entry is not waiting
 */
export function clearGuidance(ctx, id, guidanceId = null) {
  const task = loadTask(ctx, id)
  const waiting = (task.guidance ?? []).filter((entry) => entry.state === 'pending' && (guidanceId === null || entry.id === guidanceId)).map((entry) => entry.id)
  if (guidanceId !== null && waiting.length === 0) throw new RatchetError('E_USAGE_GUIDANCE', `task ${id} has no guidance ${guidanceId} waiting`, { taskId: id, guidanceId })
  if (waiting.length === 0) return []
  return markGuidance(ctx, id, waiting, { state: 'cleared', from: ['pending'] })
}

/**
 * Move guidance entries to a new state (section 11.5): `briefed` when a brief lists them, `delivered`
 * when a running worker read them, `cleared`. Changes only the entries named, and only those in one of
 * the `from` states; one sealed write, nothing when nothing changes.
 * @param {object} ctx
 * @param {string} id
 * @param {readonly string[]} ids
 * @param {{ state: string, from: readonly string[], attempt?: number | null, deliveredAt?: Record<string, string> }} change
 *   `deliveredAt`: the time of each delivered entry, by id
 * @returns {string[]} the ids whose state changed
 */
export function markGuidance(ctx, id, ids, { state, from, attempt = null, deliveredAt = {} }) {
  if (!GUIDANCE_STATES.includes(state)) throw new TypeError(`markGuidance: unknown state ${JSON.stringify(state)}`)
  let changed = []
  const file = ctx.paths.task(id)
  ctx.integrity.updateJson(file, (stored) => {
    if (stored === null) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
    assertTaskRecord(stored, file)
    changed = (stored.guidance ?? []).filter((entry) => ids.includes(entry.id) && from.includes(entry.state)).map((entry) => entry.id)
    if (changed.length === 0) return undefined
    for (const entry of stored.guidance) {
      if (!changed.includes(entry.id)) continue
      entry.state = state
      if (attempt !== null) entry.attempt = attempt
      if (Object.hasOwn(deliveredAt, entry.id)) entry.deliveredAt = deliveredAt[entry.id]
    }
    stored.updatedAt = ctx.clock.iso()
    return assertTaskRecord(stored, `the new record of task ${id}`)
  })
  return changed
}

/**
 * The read-modify-write every ledger change goes through.
 * @param {object} ctx
 * @param {string} id
 * @param {(task: object) => object} change returns the new record
 * @returns {object} the record as written
 */
function rewriteTask(ctx, id, change) {
  if (!isTaskId(id)) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
  const file = ctx.paths.task(id)
  return ctx.integrity.updateJson(file, (stored) => {
    if (stored === null) throw new RatchetError('E_NOT_FOUND_TASK', `no task with id ${JSON.stringify(id)}`, { taskId: id })
    assertTaskRecord(stored, file)
    const next = change(structuredClone(stored))
    if (next.id !== id) throw new TypeError('ledger: a task id cannot be changed')
    next.updatedAt = ctx.clock.iso()
    return assertTaskRecord(next, `the new record of task ${id}`)
  })
}

/**
 * Change a task's status. The transition must be allowed by section 5.2, otherwise nothing is written
 * and `E_TRANSITION` is thrown. Journals `task.status { taskId, from, to, reason }`.
 *
 * Entering a status the task never leaves (superseded, rejected, merged, satisfied) closes the open questions
 * about its fate (`settleMootQuestions`, RR-30).
 *
 * Entering `running` needs `lease`; leaving it clears the lease. `change` may edit other fields of the
 * record in the same write (counters, the attempt list), so a status never becomes visible without them.
 *
 * @param {object} ctx
 * @param {string} id
 * @param {string} to the new status
 * @param {{ reason?: string, by?: 'supervisor' | 'human' | 'split' | 'regression-batch', lease?: { lockToken: string, attempt: number, startedAt: string, guidanceCode?: string } | null, change?: ((task: object) => void) | null }} [options]
 * @returns {object} the record as written
 * @throws {RatchetError} `E_TRANSITION`, `E_NOT_FOUND_TASK`, `E_LEDGER_INVALID`
 */
export function transitionTask(ctx, id, to, { reason = '', by = 'supervisor', lease = null, change = null } = {}) {
  if (!TASK_STATUSES.includes(to)) throw new RatchetError('E_TRANSITION', `unknown task status: ${JSON.stringify(to)}`, { taskId: id, to })
  if (typeof reason !== 'string') throw new TypeError('transitionTask: reason must be a string')
  let from = null
  let cleared = []
  const written = rewriteTask(ctx, id, (task) => {
    from = task.status
    assertTransition(from, to, { by, taskId: id })
    if (change !== null) {
      change(task)
      if (task.status !== from) throw new TypeError('transitionTask: change must not set the status itself')
    }
    // Section 11.5: accepted work, and a task that will not run again, keeps no guidance waiting.
    cleared = GUIDANCE_CLEARED_BY.includes(to) ? (task.guidance ?? []).filter((entry) => entry.state === 'pending').map((entry) => entry.id) : []
    for (const entry of task.guidance ?? []) if (cleared.includes(entry.id)) entry.state = 'cleared'
    // FLOW.md F22: a park lives on a ready task only.
    delete task.parkedUntil
    task.status = to
    task.statusReason = reason
    if (to === 'running') {
      if (lease === null) throw new TypeError('transitionTask: entering running needs a lease')
      task.lease = { lockToken: lease.lockToken, attempt: lease.attempt, startedAt: lease.startedAt, ...(typeof lease.guidanceCode === 'string' ? { guidanceCode: lease.guidanceCode } : {}) }
    } else {
      task.lease = null
    }
    return task
  })
  ctx.journal.append('task.status', { taskId: id, from, to, reason })
  if (cleared.length > 0) ctx.journal.append('guidance.cleared', { taskId: id, guidanceIds: cleared, reason: to })
  // RR-30: a task that never changes again answers every open question about its fate.
  if (TRANSITIONS[to].length === 0) settleMootQuestions(ctx, { taskId: id, tasks: [written] })
  return written
}

/**
 * A copy of a task with flags added (no duplicates).
 * @param {object} task
 * @param {readonly string[]} flags each one of `TASK_FLAGS`
 * @returns {object}
 * @throws {TypeError} for a flag section 5.1 does not define
 */
export function withFlags(task, flags) {
  const next = [...task.flags]
  for (const flag of flags) {
    if (!TASK_FLAGS.includes(flag) && !FLOW_TASK_FLAGS.includes(flag)) throw new TypeError(`ledger: unknown task flag ${JSON.stringify(flag)}`)
    if (!next.includes(flag)) next.push(flag)
  }
  return { ...task, flags: next }
}

/**
 * Add flags to a stored task.
 * @param {object} ctx
 * @param {string} id
 * @param {readonly string[]} flags each one of `TASK_FLAGS`
 * @returns {object} the record as written (unchanged on disk when it already had every flag)
 */
export function addFlags(ctx, id, flags) {
  if (flags.length === 0) return loadTask(ctx, id)
  return updateTask(ctx, id, (task) => withFlags(task, flags))
}

/**
 * Apply section 6.2 to tasks whose dependency was rejected or superseded: a `ready` task becomes
 * `blocked` and a `proposed` task becomes `rejected`, both with reason `dependency-<status>`.
 * Repeats until nothing changes, so a chain settles in one call.
 *
 * @param {object} ctx
 * @returns {{ taskId: string, from: string, to: string, reason: string }[]} what changed; the caller
 *   opens one escalation for each task that became `blocked`
 */
export function settleDeadDependencies(ctx) {
  const changes = []
  for (;;) {
    const tasks = loadTasks(ctx)
    const byId = indexTasks(tasks)
    const due = tasks.filter((task) => (task.status === 'ready' || task.status === 'proposed') && dependencyState(task, byId).state === 'dead')
    if (due.length === 0) return changes
    for (const task of due) {
      const { reason } = dependencyState(task, byId)
      const to = task.status === 'ready' ? 'blocked' : 'rejected'
      transitionTask(ctx, task.id, to, { reason })
      changes.push({ taskId: task.id, from: task.status, to, reason })
    }
  }
}

/** FLOW.md F3: the area of each task by id, read once (`null` for a task without one). */
export function areaOfTaskId(ctx) {
  const byId = new Map(loadTasks(ctx).map((task) => [task.id, task.area ?? null]))
  return (id) => byId.get(id) ?? null
}

/**
 * Record an operator-confirmed replacement in one sealed task write. Dependents follow the
 * replacement's live status, including if later regression takes its change out of integration.
 * The caller holds the supervisor lock.
 */
export async function replaceTask(ctx, id, replacementId) {
  const tasks = indexTasks(loadTasks(ctx))
  const old = loadTask(ctx, id)
  const replacement = loadTask(ctx, replacementId)
  const refuse = (message) => { throw new RatchetError('E_USAGE_TASK_REPLACE', message, { taskId: id, replacementId }) }
  if (id === replacementId || !['blocked', 'failed', 'superseded'].includes(old.status)) refuse('Replace a blocked, failed or withdrawn task with a different task.')
  if (old.replacementTaskId && old.replacementTaskId !== replacementId) refuse('This task already points to a different replacement.')
  if (!['accepted', 'merged'].includes(replacement.status) || !replacement.accepted?.commit) refuse('The replacement must have an accepted change.')
  // FLOW.md F25.4: a revision stamped before the setup's time limit left the specification is the same one.
  const discovery = old.element ? loadDiscovery(ctx) : null
  const sameRevision = (old.elementRevision ?? null) === (replacement.elementRevision ?? null)
    || (discovery !== null && revisionCurrent(ctx, discovery, old.element, old.elementRevision) && revisionCurrent(ctx, discovery, old.element, replacement.elementRevision))
  if ((old.element ?? null) !== (replacement.element ?? null) || !sameRevision) refuse('Both tasks must belong to the same product element and revision.')
  if (!(old.requirements ?? []).every((id) => replacement.requirements?.includes(id))) refuse('The replacement must cover every requirement assigned to the old task.')
  if (dependsOn(replacement, id, tasks)) refuse('The replacement cannot depend on the task it replaces.')
  const tip = await ctx.git.resolveCommit(integrationRef(ctx.config))
  if (tip === null || !(await ctx.git.isAncestor(replacement.accepted.commit, tip))) refuse('The replacement change must be present in the current integration branch.')
  const link = (task) => { task.replacementTaskId = replacementId }
  const task = old.replacementTaskId
    ? old
    : old.status === 'superseded' ? updateTask(ctx, id, link)
      : transitionTask(ctx, id, 'superseded', { reason: 'operator-replaced', by: 'human', change: link })
  tasks.set(id, task)
  const resumed = []
  for (const dependent of tasks.values()) {
    if (dependent.status === 'blocked' && dependent.statusReason.startsWith('dependency-')
      && dependsOn(dependent, id, tasks) && dependencyState(dependent, tasks).state === 'met') {
      const ready = retryTask(ctx, dependent.id, { reason: 'dependency-replaced' })
      tasks.set(ready.id, ready)
      resumed.push(ready.id)
    }
  }
  return { task, replacement, resumed }
}

/**
 * A matcher for a protected set: globs, plus literal paths (contract and metric files), where a literal
 * path also covers everything below it.
 * @param {{ globs: readonly string[], paths: readonly string[] }} set
 * @returns {(path: string) => boolean}
 */
export function protectedMatcher({ globs, paths }) {
  const exact = new Set(paths)
  return (path) => {
    if (exact.has(path) || matchAny(globs, path)) return true
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
      if (exact.has(path.slice(0, at))) return true
    }
    return false
  }
}

/**
 * The effective protected set of a task (section 7.1 step 3): the union of `task.protected`,
 * `project.protected`, the task's contract files, its `metric.files` (those that live in the repository,
 * not held-out ones), and the contract files of every task whose `accepted.commit` is an ancestor of
 * `base`.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {{ base: string, tasks?: object[] | null }} options `base`: the commit the task is admitted or
 *   attempted on; `tasks`: every task of the ledger (default: read from disk)
 * @returns {Promise<{ globs: string[], paths: string[], empty: boolean, matches(path: string): boolean }>}
 * @throws {RatchetError} `E_GIT` when git cannot answer
 */
export async function effectiveProtected(ctx, task, { base, tasks = null }) {
  const globs = [...new Set([...task.protected, ...ctx.config.project.protected, ...Object.values(ctx.config.checks ?? {}).flatMap((policy) => policy.inputs ?? [])])]
  const paths = new Set(task.contract.files)
  if (task.metric !== null && !task.metric.heldout) {
    for (const file of task.metric.files) paths.add(file)
  }
  const others = (tasks ?? loadTasks(ctx)).filter((other) => other.id !== task.id && other.accepted !== null && other.contract.files.length > 0)
  if (others.length > 0) {
    // One command: the commits reachable from an accepted commit but not from the base. An accepted
    // commit that is not listed is the base or one of its ancestors.
    const commits = [...new Set(others.map((other) => other.accepted.commit))]
    const outside = new Set((await ctx.git.ok(['rev-list', '--stdin'], { stdin: `${commits.join('\n')}\n^${base}\n`, heavy: true })).split('\n').filter(Boolean))
    for (const other of others) {
      if (outside.has(other.accepted.commit)) continue
      for (const file of other.contract.files) paths.add(file)
    }
  }
  const set = { globs, paths: [...paths].sort() }
  return { ...set, empty: set.globs.length === 0 && set.paths.length === 0, matches: protectedMatcher(set) }
}

/**
 * Return a `failed` or `blocked` task to `ready` on a human's word, with the counters reset as section
 * 6.3 says.
 * @param {object} ctx
 * @param {string} id
 * @param {{ reason?: string }} [options]
 * @returns {object} the record as written
 * @throws {RatchetError} `E_TRANSITION` when the task is neither failed nor blocked
 */
export function retryTask(ctx, id, { reason = 'human-retry' } = {}) {
  const task = loadTask(ctx, id)
  if (task.status !== 'failed' && task.status !== 'blocked') {
    throw new RatchetError('E_TRANSITION', `task ${id} is ${task.status}; only a failed or blocked task can be retried`, { taskId: id, from: task.status, to: 'ready' })
  }
  return transitionTask(ctx, id, 'ready', { reason, by: 'human', change: (stored) => Object.assign(stored, resetForRetry(stored)) })
}

/**
 * The path of a task's evidence directory for one attempt, relative to the state directory, as stored in
 * an attempt record (`evidence/T0001/1`).
 * @param {object} ctx
 * @param {string} id
 * @param {number} attempt
 * @returns {string}
 */
export function evidenceRel(ctx, id, attempt) {
  return ctx.paths.stateRel(ctx.paths.evidenceDir(id, attempt))
}
