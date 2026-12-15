/**
 * Escalations and decisions (DESIGN.md section 9.7).
 *
 * An escalation is one question for the human, stored as `escalations/<id>.json`:
 *
 *   { id: "E0001", kind, taskId, question, recommendation, context, createdAt,
 *     status: "open" | "resolved", answer, resolvedAt }
 *
 * - `openEscalation` writes the record (sealed, like every file under `escalations/`), journals
 *   `escalation.open` and runs `notify.cmd` once.
 * - `resolveEscalation` closes it and journals `escalation.resolved`.
 * - `decide` is `ratchet decide`: it appends a dated entry to `DECISIONS.md`, resolves the escalation and,
 *   with `retry` or `supersede`, returns the task to `ready` or withdraws it. Nothing is written unless
 *   the whole command can succeed. `decide --apply` (a `test-fix` escalation, section 7.9) is
 *   `testfix.decideApply`, which applies the test fix and then records the ruling here.
 * - `notify` runs `notify.cmd` through the command executor with `RATCHET_EVENT` and `RATCHET_MESSAGE`.
 * - `settleMootQuestions` (RR-30) closes, as ratchet, a question about a task's fate once that task reached a
 *   status it never leaves (superseded, rejected, merged, satisfied): `transitionTask` calls it at that moment,
 *   and every tick sweeps for ones left open by an older ratchet.
 *
 * `DECISIONS.md` is included whole in every worker brief, so an entry holds the human's own words and
 * nothing of the escalation's question or context (which may quote a verifier, an auditor or a path inside
 * the state directory).
 */
import { isObject } from './records.mjs'
import { utcDay } from './clock.mjs'
import { hasCommand } from './config.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { runProjectCommand } from './exec.mjs'
import { isTempName, jsonText, listDir, parseJson, readTextIfExists } from './fsx.mjs'
import { TRANSITIONS, canTransition, dependencyState, indexTasks, loadTask, loadTasks, retryTask, transitionTask, updateTask } from './ledger.mjs'
import { decisionEntry, makeRuling, normalScope, rulingsOn } from './rulings.mjs'

export { decisionEntry }

/**
 * RR-30: the kinds of question about a task that only the task's fate answers (retry it, withdraw it, drop a
 * check, split it, apply its test fix, run it again after a crash loop). Once the task reached a status it never
 * leaves, nothing is left to decide and ratchet closes them. Questions that outlive the task stay open: a
 * reviewer's `ambiguity` (its answer is a ruling), a `flaky` test, and `infra`, `integrity`, `audit` and the
 * other questions about the run rather than one task.
 */
export const TASK_FATE_KINDS = Object.freeze([
  'task-failed', 'task-blocked', 'verify-disputed', 'contract-conflict', 'task-too-large', 'test-fix', 'check-missing', 'crash-loop',
])

/** RR-30: the final statuses in which the task was withdrawn (not done), for `decide --supersede`. */
const WITHDRAWN = Object.freeze(['superseded', 'rejected'])

/**
 * @param {string} status
 * @returns {boolean} whether a task in this status never leaves it (section 5.2)
 */
function isFinalStatus(status) {
  return Object.hasOwn(TRANSITIONS, status) && TRANSITIONS[status].length === 0
}

/** Every escalation kind of section 9.7. */
export const ESCALATION_KINDS = Object.freeze([
  'task-failed', 'task-blocked', 'verify-disputed', 'infra', 'audit', 'plan', 'canary', 'integrity', 'crash-loop', 'no-progress',
  'contract-conflict', 'sync', 'task-too-large', 'test-fix',
  // FLOW.md F8.3: a flaky check whose race does not show on demand, for a person.
  'flaky',
])

/**
 * The escalation kinds of the flow packages (FLOW.md), kept apart from section 9.7's as their journal events
 * are: `ambiguity`, a reviewer's doubt about a task put to a person, which holds nothing back (F6.5);
 * `goal-claim`, a planner's claim that the goal is met, put to the owner with what the audit says (F12.3);
 * `check-missing`, a task held because its check names a protected file that exists nowhere (F15.3);
 * `plan-refused`, plans in a row whose tasks the contract gate all refused, put to the owner (F16.3).
 */
export const FLOW_ESCALATION_KINDS = Object.freeze(['ambiguity', 'goal-claim', 'check-missing', 'plan-refused', 'foreign-set-aside'])

/** The most characters of a test fix's diff an escalation carries (section 7.9). */
export const MAX_ESCALATION_DIFF_CHARS = 20000

/** How long `notify.cmd` may run. */
export const NOTIFY_TIMEOUT_SEC = 60

/** Characters of `RATCHET_MESSAGE`; a longer message is cut. */
export const MAX_NOTIFY_MESSAGE_CHARS = 2000

const ESCALATION_ID = /^E(\d{4,9})$/
const STATUSES = Object.freeze(['open', 'resolved'])
const CREATE_TRIES = 5

/**
 * Whether a string has the form of an escalation id (`E` plus at least four digits).
 * @param {unknown} id
 * @returns {boolean}
 */
export function isEscalationId(id) {
  return typeof id === 'string' && ESCALATION_ID.test(id)
}

/**
 * The problems of a stored escalation record.
 * @param {unknown} record
 * @returns {string[]} empty when the record is sound
 */
function escalationProblems(record) {
  if (!isObject(record)) return ['an escalation must be a JSON object']
  const out = []
  if (!isEscalationId(record.id)) out.push('id must be "E" plus at least four digits')
  if (typeof record.kind !== 'string' || record.kind === '') out.push('kind must be a non-empty string')
  if (record.taskId !== null && (typeof record.taskId !== 'string' || record.taskId === '')) out.push('taskId must be null or a task id')
  if (typeof record.question !== 'string') out.push('question must be a string')
  if (typeof record.recommendation !== 'string') out.push('recommendation must be a string')
  if (typeof record.createdAt !== 'string' || record.createdAt === '') out.push('createdAt must be a timestamp')
  if (!STATUSES.includes(record.status)) out.push('status must be "open" or "resolved"')
  if (record.answer !== null && typeof record.answer !== 'string') out.push('answer must be null or a string')
  if (record.resolvedAt !== null && typeof record.resolvedAt !== 'string') out.push('resolvedAt must be null or a timestamp')
  return out
}

/**
 * @param {unknown} value a parsed escalation file
 * @param {string} source what it is, for the error message
 * @returns {object} `value`
 * @throws {RatchetError} `E_ESCALATION_INVALID`
 */
function assertEscalation(value, source) {
  const problems = escalationProblems(value)
  if (problems.length > 0) {
    throw new RatchetError('E_ESCALATION_INVALID', `${source} is not a valid escalation record: ${problems.join('; ')}`, { source, problems })
  }
  return value
}

/**
 * @param {string} a an escalation id
 * @param {string} b an escalation id
 * @returns {number} order by number, so E10000 follows E9999
 */
function byNumber(a, b) {
  return Number(a.slice(1)) - Number(b.slice(1))
}

/**
 * The ids of every escalation, oldest first.
 * @param {{ paths: { escalationsDir(): string } }} ctx
 * @returns {string[]}
 */
export function listEscalationIds(ctx) {
  return listDir(ctx.paths.escalationsDir())
    .filter((name) => name.endsWith('.json') && !isTempName(name))
    .map((name) => name.slice(0, -'.json'.length))
    .filter(isEscalationId)
    .sort(byNumber)
}

/**
 * Read one escalation, or null when there is none with that id.
 * @param {object} ctx
 * @param {string} id
 * @returns {object | null}
 * @throws {RatchetError} `E_ESCALATION_INVALID` when the file is not an escalation record
 */
export function readEscalation(ctx, id) {
  if (!isEscalationId(id)) return null
  const file = ctx.paths.escalation(id)
  const text = readTextIfExists(file)
  if (text === null) return null
  let value
  try {
    value = parseJson(text, file)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    throw new RatchetError('E_ESCALATION_INVALID', `${file} is not valid JSON`, { source: file, problems: ['not valid JSON'] }, { cause: error })
  }
  return assertEscalation(value, file)
}

/**
 * Read one escalation.
 * @param {object} ctx
 * @param {string} id
 * @returns {object}
 * @throws {RatchetError} `E_NOT_FOUND_ESCALATION` (exit 3) when there is no such escalation
 */
export function loadEscalation(ctx, id) {
  const record = readEscalation(ctx, id)
  if (record === null) throw new RatchetError('E_NOT_FOUND_ESCALATION', `no escalation with id ${JSON.stringify(id)}`, { id })
  return record
}

/**
 * List escalations, oldest first.
 * @param {object} ctx
 * @param {{ status?: 'open' | 'resolved' | 'all', kind?: string | null, taskId?: string | null }} [filter]
 *   default: every escalation
 * @returns {object[]}
 */
export function listEscalations(ctx, { status = 'all', kind = null, taskId = undefined } = {}) {
  if (status !== 'all' && !STATUSES.includes(status)) throw new TypeError(`listEscalations: unknown status ${JSON.stringify(status)}`)
  return listEscalationIds(ctx)
    .map((id) => loadEscalation(ctx, id))
    .filter((record) => (status === 'all' || record.status === status)
      && (kind === null || record.kind === kind)
      && (taskId === undefined || record.taskId === taskId))
}

/**
 * The open escalations, oldest first.
 * @param {object} ctx
 * @param {{ kind?: string | null, taskId?: string | null }} [filter]
 * @returns {object[]}
 */
export function openEscalations(ctx, filter = {}) {
  return listEscalations(ctx, { ...filter, status: 'open' })
}

/**
 * Open records relevant to current work. Keep the full history available to operators.
 * @param {object} ctx
 * @param {readonly object[]} [tasks] every task (default: read from disk)
 * @param {readonly object[]} [open] the open escalations, when the caller has read them already
 * @returns {object[]}
 */
export function activeEscalations(ctx, tasks = loadTasks(ctx), open = openEscalations(ctx)) {
  const statusById = new Map(tasks.map((task) => [task.id, task.status]))
  return open.filter(({ taskId }) => {
    const status = statusById.get(taskId)
    return status === undefined || status === 'blocked' || status === 'failed' || status === 'gated'
  })
}

/**
 * The next escalation id: `E` plus at least four digits, one above the highest in use.
 * @param {object} ctx
 * @returns {string}
 */
export function allocateEscalationId(ctx) {
  const highest = listEscalationIds(ctx).reduce((max, id) => Math.max(max, Number(id.slice(1))), 0)
  return `E${String(highest + 1).padStart(4, '0')}`
}

/**
 * One line of text for a notification: whitespace collapsed, cut to the message limit.
 * @param {unknown} text
 * @returns {string}
 */
function oneLine(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > MAX_NOTIFY_MESSAGE_CHARS ? `${flat.slice(0, MAX_NOTIFY_MESSAGE_CHARS - 3)}...` : flat
}

/**
 * Run `notify.cmd` once for one event (section 4: "run with RATCHET_EVENT and RATCHET_MESSAGE in env").
 * The command runs through the command executor, in the project repository's root, with a timeout of
 * `NOTIFY_TIMEOUT_SEC`. A notifier that fails never stops the supervisor: the result says so and a
 * warning is logged. Nothing happens when no command is configured.
 *
 * @param {object} ctx
 * @param {{ event: string, message: string, signal?: AbortSignal | null }} notification `event`: what
 *   happened, named like the journal event (`hold`, `escalation.open`, `halt`, `goal.met`, ...);
 *   `message`: one sentence for the human
 * @returns {Promise<{ configured: boolean, state: 'skipped' | 'pass' | 'fail' | 'undetermined', event: string, message: string, detail: string }>}
 * @throws {RatchetError} `E_LOCK_LOST` when the supervisor lock was lost
 */
export async function notify(ctx, { event, message, signal = null }) {
  if (typeof event !== 'string' || event === '') throw new TypeError('notify: event must be a non-empty string')
  const text = oneLine(message)
  const { cmd } = ctx.config.notify
  if (!hasCommand(cmd)) return { configured: false, state: 'skipped', event, message: text, detail: 'notify.cmd is not configured' }
  const result = await runProjectCommand(ctx, {
    cmd,
    cwd: ctx.repo,
    timeoutSec: NOTIFY_TIMEOUT_SEC,
    env: { RATCHET_EVENT: event, RATCHET_MESSAGE: text },
    signal,
  })
  if (result.state !== 'pass') ctx.log('warn', `notify.cmd did not pass for ${event} (${result.detail}): ${result.tail.trim().slice(-400)}`)
  ctx.journal.append('notify', { event, state: result.state })
  return { configured: true, state: result.state, event, message: text, detail: result.detail }
}

/**
 * Open an escalation: store the record, journal `escalation.open { id, kind, taskId }` and run
 * `notify.cmd`.
 *
 * @param {object} ctx
 * @param {object} escalation
 * @param {string} escalation.kind one of `ESCALATION_KINDS`
 * @param {string | null} [escalation.taskId] the task the question is about, if any
 * @param {string} escalation.question the one question for the human
 * @param {string} [escalation.recommendation] what the supervisor suggests, including the command to run
 * @param {unknown} [escalation.context] anything JSON that helps answer (output tails, paths, findings)
 * @param {boolean} [escalation.notify] run `notify.cmd` (default true; false when the caller notifies
 *   once for a larger event that this escalation is part of, such as a hold being set)
 * @param {AbortSignal | null} [escalation.signal]
 * @returns {Promise<object>} the stored record
 */
export async function openEscalation(ctx, { kind, taskId = null, question, recommendation = '', context = null, notify: wantNotify = true, signal = null }) {
  if (!ESCALATION_KINDS.includes(kind) && !FLOW_ESCALATION_KINDS.includes(kind)) throw new TypeError(`openEscalation: unknown kind ${JSON.stringify(kind)}`)
  if (typeof question !== 'string' || question.trim() === '') throw new TypeError('openEscalation: question must be a non-empty string')
  if (typeof recommendation !== 'string') throw new TypeError('openEscalation: recommendation must be a string')
  if (taskId !== null && (typeof taskId !== 'string' || taskId === '')) throw new TypeError('openEscalation: taskId must be null or a task id')
  if (context !== null) jsonText(context)

  let record = null
  for (let tries = 0; record === null && tries < CREATE_TRIES; tries += 1) {
    const candidate = {
      id: allocateEscalationId(ctx),
      kind,
      taskId,
      question,
      recommendation,
      context,
      createdAt: ctx.clock.iso(),
      status: 'open',
      answer: null,
      resolvedAt: null,
    }
    // Another command may have taken the id between the listing and the write: never overwrite.
    let taken = false
    ctx.integrity.update(ctx.paths.escalation(candidate.id), (current) => {
      taken = current !== null
      return taken ? undefined : jsonText(candidate)
    })
    if (!taken) record = candidate
  }
  if (record === null) throw new RatchetError('E_ESCALATION_ID', 'no free escalation id could be allocated', { kind, taskId })

  ctx.journal.append('escalation.open', { id: record.id, kind, taskId })
  if (wantNotify) {
    await notify(ctx, { event: 'escalation.open', message: `${record.id} (${kind}${taskId === null ? '' : `, task ${taskId}`}): ${question}`, signal })
  }
  return record
}

/**
 * Resolve an open escalation: `status: "resolved"`, the answer and `resolvedAt`; journals
 * `escalation.resolved { id, kind, taskId }`. Does not touch `DECISIONS.md` (that is `decide`).
 *
 * @param {object} ctx
 * @param {string} id
 * @param {{ answer: string, by?: string | null, reason?: string | null }} resolution `by`: the actor who resolved
 *   it (section 11.2), recorded as `resolvedBy`; `reason`: why ratchet closed it by itself (RR-30), journaled
 *   with `by` on `escalation.resolved`
 * @returns {object} the record as written
 * @throws {RatchetError} `E_NOT_FOUND_ESCALATION`; `E_USAGE_ESCALATION_RESOLVED` when it is already
 *   resolved (both exit 3, nothing written)
 */
export function resolveEscalation(ctx, id, { answer, by = null, reason = null }) {
  if (typeof answer !== 'string' || answer.trim() === '') throw new RatchetError('E_USAGE_ANSWER', 'an escalation is resolved with a non-empty answer', { id })
  if (!isEscalationId(id)) throw new RatchetError('E_NOT_FOUND_ESCALATION', `no escalation with id ${JSON.stringify(id)}`, { id })
  const file = ctx.paths.escalation(id)
  const written = ctx.integrity.updateJson(file, (stored) => {
    if (stored === null) throw new RatchetError('E_NOT_FOUND_ESCALATION', `no escalation with id ${JSON.stringify(id)}`, { id })
    assertEscalation(stored, file)
    if (stored.status !== 'open') {
      throw new RatchetError('E_USAGE_ESCALATION_RESOLVED', `escalation ${id} was already resolved at ${stored.resolvedAt}`, { id })
    }
    return { ...stored, status: 'resolved', answer, resolvedAt: ctx.clock.iso(), ...(by === null ? {} : { resolvedBy: by }) }
  })
  ctx.journal.append('escalation.resolved', { id, kind: written.kind, taskId: written.taskId, ...(reason === null ? {} : { by, reason }) })
  return written
}

/**
 * RR-30: what a task's final status settled, for the answer of a question it made moot.
 * @param {object} task
 * @returns {string}
 */
function settledWords(task) {
  const reason = task.statusReason ? ` (${task.statusReason})` : ''
  const replaced = task.replacementTaskId ? `, replaced by ${task.replacementTaskId}` : ''
  return `task ${task.id} was ${task.status}${reason}${replaced}`
}

/**
 * RR-30: close every open question about a task's fate (`TASK_FATE_KINDS`) whose task reached a status it never
 * leaves: superseded or rejected (withdrawn, by `task reject`, `task replace`, `decide --supersede`, the planner
 * or the steward), merged or satisfied (done). Each is resolved by ratchet (`resolvedBy: "ratchet"`, like every
 * question ratchet closes itself) with an answer naming what settled it, and journaled `escalation.resolved` with
 * `by: "ratchet"` and `reason: "task-<status>"`; a `test-fix` question's waiting test fix is declined. Nothing is
 * added to `DECISIONS.md`: nobody ruled. Questions about a task that does not exist, and every other kind, stay.
 *
 * `transitionTask` calls it with the task that just became final; each tick calls it for all (step 4), so a
 * question opened just after its task was withdrawn, or left open by an older ratchet, closes too.
 *
 * @param {object} ctx holding the supervisor lock
 * @param {{ taskId?: string | null, tasks?: readonly object[] | null }} [options] `taskId`: only that task's
 *   questions; `tasks`: the tasks as the caller has them (default: read from disk as needed)
 * @returns {string[]} the ids of the questions closed
 */
export function settleMootQuestions(ctx, { taskId = null, tasks = null } = {}) {
  const open = openEscalations(ctx, taskId === null ? {} : { taskId })
    .filter((question) => question.taskId !== null && TASK_FATE_KINDS.includes(question.kind))
  if (open.length === 0) return []
  const known = new Map((tasks ?? []).map((task) => [task.id, task]))
  const closed = []
  for (const question of open) {
    let task = known.get(question.taskId)
    if (task === undefined) {
      try {
        task = loadTask(ctx, question.taskId)
      } catch (error) {
        if (!isRatchetError(error, 'E_NOT_FOUND_TASK')) throw error
        continue
      }
      known.set(task.id, task)
    }
    if (!isFinalStatus(task.status)) continue
    const settled = settledWords(task)
    if (question.kind === 'test-fix') declineTestFix(ctx, question, `${settled} before the test fix was approved`)
    resolveEscalation(ctx, question.id, {
      answer: `Settled by ratchet: ${settled}, so nothing is left to decide.`,
      by: 'ratchet',
      reason: `task-${task.status}`,
    })
    closed.push(question.id)
  }
  return closed
}

/**
 * Replace the question, context and optional recommendation of an open escalation, for a question that newer facts restate (FLOW.md
 * F12.3: a later claim that the goal is met joins the question already open). Journals
 * `escalation.amended { id, kind }` and records `amendedAt`; notifies no one, as the question stays the same one.
 *
 * @param {object} ctx
 * @param {string} id
 * @param {{ question: string, context: unknown, recommendation?: string }} amendment
 * @returns {object} the record as written
 * @throws {RatchetError} `E_NOT_FOUND_ESCALATION`; `E_USAGE_ESCALATION_RESOLVED` when it is no longer open
 */
export function amendEscalation(ctx, id, { question, context, recommendation = undefined }) {
  if (typeof question !== 'string' || question.trim() === '') throw new TypeError('amendEscalation: question must be a non-empty string')
  if (recommendation !== undefined && typeof recommendation !== 'string') throw new TypeError('amendEscalation: recommendation must be a string')
  if (context !== null) jsonText(context)
  if (!isEscalationId(id)) throw new RatchetError('E_NOT_FOUND_ESCALATION', `no escalation with id ${JSON.stringify(id)}`, { id })
  const file = ctx.paths.escalation(id)
  const written = ctx.integrity.updateJson(file, (stored) => {
    if (stored === null) throw new RatchetError('E_NOT_FOUND_ESCALATION', `no escalation with id ${JSON.stringify(id)}`, { id })
    assertEscalation(stored, file)
    if (stored.status !== 'open') {
      throw new RatchetError('E_USAGE_ESCALATION_RESOLVED', `escalation ${id} was already resolved at ${stored.resolvedAt}`, { id })
    }
    return { ...stored, question, context, ...(recommendation === undefined ? {} : { recommendation }), amendedAt: ctx.clock.iso() }
  })
  ctx.journal.append('escalation.amended', { id, kind: written.kind })
  return written
}

/**
 * `ratchet decide <id> "<answer>" [--retry | --supersede | --apply]`: resolve an escalation and append a
 * dated entry to `DECISIONS.md` (section 9.7).
 *
 * With `retry` the escalation's task returns to `ready` with its counters reset (section 6.3); a task
 * blocked by a dead dependency (`dependency-rejected` / `dependency-superseded`) also loses every
 * dependency that is rejected or superseded, since it could never run with them (section 6.2). With
 * `supersede` it is withdrawn; a task already withdrawn (superseded or rejected) is left as it is and the
 * question closes with the ruling (RR-30). Everything is checked before anything is written: an unknown or already
 * resolved escalation, an empty answer, or a task that cannot make the transition refuses the whole
 * command (exit 3) and changes no file.
 *
 * `apply` only records the ruling on a `test-fix` escalation whose test fix the caller has just applied
 * (`testfix.decideApply`); it changes no task. Resolving a `test-fix` escalation any other way declines
 * the test fix waiting on it (section 7.9).
 *
 * When `DECISIONS.md` then exceeds `brief.decisionsMaxChars` the ruling is still recorded; the result
 * carries a `warning`, which is also logged (section 8.1).
 *
 * With `rulings.scoped` on (FLOW.md F7) the answer becomes an adopted ruling instead of an appended entry, and
 * `DECISIONS.md` is generated from the rulings (for unscoped rulings, the same text). Its scope is `scope`;
 * without one it concerns everyone, except for an escalation of kind `ambiguity` about a task, whose ruling
 * concerns that task.
 *
 * @param {object} ctx
 * @param {string} id escalation id
 * @param {string} answer the human's ruling
 * @param {{ retry?: boolean, supersede?: boolean, apply?: boolean, by?: string | null, scope?: object | null }} [options]
 *   `by`: the actor who decided (section 11.2), recorded on the escalation as `resolvedBy`; `scope`: the ruling's
 *   scope (only with `rulings.scoped` on)
 * @returns {{ escalation: object, task: object | null, action: 'retry' | 'supersede' | 'apply' | null, unchanged: boolean, droppedDeps: string[],
 *   decisions: { chars: number, limit: number, overLimit: boolean }, warning: string | null, ruling: number | null }}
 *   `ruling`: the ruling's number with `rulings.scoped` on, else null; `unchanged`: `supersede` found the task
 *   already withdrawn and left it as it was
 * @throws {RatchetError} `E_USAGE_DECIDE`, `E_USAGE_ANSWER`, `E_NOT_FOUND_ESCALATION`,
 *   `E_USAGE_ESCALATION_RESOLVED`, `E_NOT_FOUND_TASK`, `E_TRANSITION` (all exit 3)
 */
export function decide(ctx, id, answer, { retry = false, supersede = false, apply = false, by = null, scope = null } = {}) {
  if ([retry, supersede, apply].filter(Boolean).length > 1) throw new RatchetError('E_USAGE_DECIDE', 'decide takes one of --retry, --supersede and --apply', { id })
  if (typeof answer !== 'string' || answer.trim() === '') throw new RatchetError('E_USAGE_ANSWER', 'decide needs a non-empty answer', { id })
  const escalation = loadEscalation(ctx, id)
  if (escalation.status !== 'open') {
    throw new RatchetError('E_USAGE_ESCALATION_RESOLVED', `escalation ${id} was already resolved at ${escalation.resolvedAt}`, { id })
  }
  if (apply && escalation.kind !== 'test-fix') {
    throw new RatchetError('E_USAGE_DECIDE', `escalation ${id} is of kind ${escalation.kind}; --apply is only for a test-fix escalation`, { id })
  }
  const action = retry ? 'retry' : supersede ? 'supersede' : apply ? 'apply' : null
  // FLOW.md F7: with rulings as records the answer is a ruling, its scope checked before anything is written.
  const records = rulingsOn(ctx)
  if (!records && scope !== null) {
    throw new RatchetError('E_USAGE_RULINGS', 'a scoped ruling needs rulings as records: set rulings.scoped to true ("ratchet config set rulings.scoped true")', { id })
  }
  const defaultScope = escalation.kind === 'ambiguity' && escalation.taskId !== null ? { tasks: [escalation.taskId] } : null
  const rulingScope = records ? normalScope(scope ?? defaultScope) : null
  let alreadyWithdrawn = false
  if (action === 'retry' || action === 'supersede') {
    if (escalation.taskId === null) {
      throw new RatchetError('E_USAGE_DECIDE', `escalation ${id} is not about a task, so --${action} does not apply`, { id })
    }
    const task = loadTask(ctx, escalation.taskId)
    // RR-30: withdrawing a task that is already withdrawn changes nothing, and the question closes as asked.
    alreadyWithdrawn = supersede && WITHDRAWN.includes(task.status)
    const allowed = retry ? task.status === 'failed' || task.status === 'blocked' : alreadyWithdrawn || canTransition(task.status, 'superseded', { by: 'human' })
    if (!allowed) {
      // RR-30: a task that never changes again leaves its question nothing to act on, but it can still be closed.
      const close = isFinalStatus(task.status) ? `. To close ${id} with your ruling, run ratchet decide ${id} "<your ruling>" without --${action}` : ''
      throw new RatchetError(
        'E_TRANSITION',
        retry
          ? `task ${task.id} is ${task.status}; only a failed or blocked task can be retried${close}`
          : `task ${task.id} is ${task.status}; it cannot be withdrawn${close}`,
        { taskId: task.id, from: task.status, to: retry ? 'ready' : 'superseded' },
      )
    }
  }

  // A retry of a task blocked by a dead dependency drops the dead dependencies; otherwise the next tick
  // would block it again and reopen the same question.
  let droppedDeps = []
  if (retry) {
    const task = loadTask(ctx, escalation.taskId)
    if (String(task.statusReason ?? '').startsWith('dependency-')) {
      const tasks = indexTasks(loadTasks(ctx))
      droppedDeps = task.deps.filter((dep) => !tasks.has(dep) || dependencyState({ deps: [dep] }, tasks).state === 'dead')
    }
  }

  // The ruling first: if anything later fails, the human's words are already on file.
  let chars = 0
  let ruling = null
  if (records) {
    const source = { escalation: escalation.id, kind: escalation.kind, taskId: escalation.taskId, action }
    ruling = makeRuling(ctx, { text: answer, scope: rulingScope, source, by: by ?? 'human', state: 'adopted' }).n
    chars = (readTextIfExists(ctx.paths.decisions()) ?? '').length
  } else {
    const entry = decisionEntry({ date: utcDay(ctx.clock.now()), escalation, answer, action })
    ctx.integrity.update(ctx.paths.decisions(), (current) => {
      const before = current === null ? '' : current.toString('utf8')
      const head = before.trim() === '' ? '# Decisions\n' : before.endsWith('\n') ? before : `${before}\n`
      const next = `${head}${entry}`
      chars = next.length
      return next
    })
  }
  const resolved = resolveEscalation(ctx, id, { answer, by })
  let task = null
  if (retry) task = retryTask(ctx, escalation.taskId, { reason: 'human-retry' })
  if (retry && droppedDeps.length > 0) {
    task = updateTask(ctx, escalation.taskId, (stored) => {
      stored.deps = stored.deps.filter((dep) => !droppedDeps.includes(dep))
    })
  }
  if (supersede) {
    task = alreadyWithdrawn
      ? loadTask(ctx, escalation.taskId)
      : transitionTask(ctx, escalation.taskId, 'superseded', { reason: 'human-supersede', by: 'human' })
  }
  if (escalation.kind === 'test-fix' && !apply && escalation.taskId !== null) task = declineTestFix(ctx, escalation) ?? task

  const limit = ctx.config.brief.decisionsMaxChars
  const overLimit = chars > limit
  const warning = overLimit
    ? `DECISIONS.md is now ${chars} characters, more than brief.decisionsMaxChars (${limit}). The ruling was recorded. Consolidate it into a shorter file and apply it with "ratchet decisions set --file <path>" (safe while a tick runs; an edit made by hand is set aside, not applied).`
    : null
  if (warning !== null) ctx.log('warn', warning)
  return { escalation: resolved, task, action, unchanged: alreadyWithdrawn, droppedDeps, decisions: { chars, limit, overLimit }, warning, ruling }
}

/**
 * Decline the test fix a `test-fix` escalation asked about (section 7.9): the task's test fix that names
 * this escalation and still waits for approval becomes `declined`.
 * @param {object} ctx
 * @param {{ id: string, taskId: string }} escalation
 * @param {string} [detail] why it was declined
 * @returns {object | null} the task as written, or null when no test fix waited on this escalation
 */
function declineTestFix(ctx, escalation, detail = 'the human answered the question without --apply') {
  let task
  try {
    task = loadTask(ctx, escalation.taskId)
  } catch (error) {
    if (isRatchetError(error, 'E_NOT_FOUND_TASK')) return null
    throw error
  }
  const waiting = (fix) => fix.escalation === escalation.id && fix.status === 'awaiting-approval'
  if (!(task.testFixes ?? []).some(waiting)) return null
  return updateTask(ctx, task.id, (stored) => {
    for (const fix of stored.testFixes) {
      if (waiting(fix)) Object.assign(fix, { status: 'declined', detail })
    }
  })
}

/**
 * Throw unless the integrity manifest still describes the state directory. Called after a runner exits
 * and before anything it produced is used (section 9.6); the error is the one that makes the supervisor
 * halt and open the `integrity` escalation.
 *
 * @param {object} ctx
 * @param {string} when what just happened, for the message ("the verifier ran")
 * @returns {void}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` with `details.paths` and `details.violations`
 */
export function assertSealed(ctx, when) {
  const check = ctx.integrity.verify()
  // Section 9.6: an operator file edited outside ratchet was put back, but this check follows agent or
  // candidate code, which may have made the edit. The step it checks counts for nothing, as after a
  // violation; the supervisor does not halt (`details.restored`).
  if (check.ok && (check.restored ?? []).length > 0) {
    const paths = check.restored.map((entry) => entry.path)
    throw new RatchetError(
      'E_INTEGRITY_VIOLATION',
      `operator files were changed outside ratchet (found after ${when}) and put back: ${paths.join(', ')}; what ran before this check counts for nothing`,
      { paths, violations: paths.map((path) => ({ path, reason: 'restored' })), restored: true },
    )
  }
  if (check.ok) return
  throw new RatchetError(
    'E_INTEGRITY_VIOLATION',
    `files in the state directory were changed outside ratchet (found after ${when}): ${check.paths.join(', ')}`,
    { paths: check.paths, violations: check.violations },
  )
}

/**
 * The content of an escalation about one task, for the kinds an attempt outcome can ask for
 * (`ledger.decideOutcome(...).escalation`): `task-failed`, `task-blocked`, `contract-conflict` and
 * `infra`. Pass the result to `openEscalation`.
 *
 * @param {object} facts
 * @param {'task-failed' | 'task-blocked' | 'contract-conflict' | 'check-missing' | 'infra'} facts.kind
 * @param {object} facts.task the task record
 * @param {number | null} [facts.attempt] the attempt that led here
 * @param {string} [facts.detail] what happened, in one or two sentences (the last feedback, the infra detail)
 * @param {{ blocker?: string, request?: string, resumeCondition?: string } | null} [facts.report] the
 *   worker's valid blocked report (`task-blocked`)
 * @param {string[]} [facts.paths] the colliding contract paths (`contract-conflict`), the missing check files
 *   (`check-missing`)
 * @param {object | null} [facts.testFix] `test-fix`: the test-fix record (section 7.9), with `diff` (the
 *   patch) when it waits for approval
 * @returns {{ kind: string, taskId: string, question: string, recommendation: string, context: object }}
 */
export function taskEscalation({ kind, task, attempt = null, detail = '', report = null, paths = [], testFix = null }) {
  const name = `Task ${task.id} ("${task.title}")`
  const decideWith = (flags) => `ratchet decide <this escalation's id> "<your ruling>" ${flags}`
  const context = { attempt, detail, evidence: attempt === null ? null : `evidence/${task.id}/${attempt}`, attempts: task.attempts.length, tier: task.tier }
  switch (kind) {
    case 'task-failed':
      return {
        kind,
        taskId: task.id,
        question: `${name} failed on every tier after ${task.attempts.length} attempts. Should it be retried, changed or withdrawn?`,
        recommendation: `Read the feedback of the last attempts in the evidence directory. Then ${decideWith('--retry')} to try again with your ruling in every brief, or ${decideWith('--supersede')} to withdraw the task.`,
        context,
      }
    case 'task-blocked': {
      // A ruling is prose in the next brief; a reviewer-added check is a command the gate runs. When the
      // block is about such a check, only removing the check settles it, so the person is told how.
      const hidden = (task.extraChecks ?? []).filter((extra) => extra.origin === 'verifier')
      const drop = hidden.map((extra) => `ratchet task drop-check ${task.id} ${extra.id}`)
      const hiddenNote = hidden.length === 0
        ? ''
        : ` This task carries ${hidden.length === 1 ? 'a hidden check' : `${hidden.length} hidden checks`} that a reviewer added (${hidden.map((extra) => extra.id).join(', ')}): the worker cannot see ${hidden.length === 1 ? 'it' : 'them'}, and your ruling does not change ${hidden.length === 1 ? 'it' : 'them'}. If the block is about such a check and the check is wrong, remove it first with "${drop.join('" or "')}".`
      return {
        kind,
        taskId: task.id,
        question: `${name} is blocked. The worker reports: ${report?.blocker ?? detail}`,
        recommendation: `Answer what the worker asks for.${hiddenNote} ${decideWith('--retry')} puts your answer into the next brief and returns the task to ready; ${decideWith('--supersede')} withdraws it.`,
        context: {
          ...context,
          blocker: report?.blocker ?? null,
          request: report?.request ?? null,
          resumeCondition: report?.resumeCondition ?? null,
          ...(hidden.length === 0 ? {} : { checks: hidden.map((extra) => ({ id: extra.id, acceptance: extra.acceptance, statement: extra.acceptance === null ? null : task.acceptance?.[extra.acceptance] ?? null, cmd: extra.cmd })) }),
        },
      }
    }
    case 'contract-conflict':
      return {
        kind,
        taskId: task.id,
        question: `${name} cannot start: its contract files collide with different content on the integration branch (${paths.join(', ') || detail}). Which content is right?`,
        recommendation: `Contract files must be new paths. Withdraw the task with ${decideWith('--supersede')} and add it again with other file names, or remove the colliding files on the main branch, run "ratchet sync", then ${decideWith('--retry')}.`,
        context: { ...context, paths },
      }
    case 'check-missing':
      return {
        kind,
        taskId: task.id,
        question: `${name} cannot start: its check names ${paths.join(', ')}, which exists nowhere: not on the integration branch, not in the task's contract files. The path is protected, so no worker may write it. Where is it?`,
        recommendation: `Give the task its test files: commit them on a branch of their own (not the integration branch) and run "ratchet task contract ${task.id} --contract-ref <that commit>"; they arrive with the task's contract base, and on the integration branch only when the task is accepted. Or commit them on the main branch and run "ratchet sync". Either way the task is released by itself; no try was spent. The task's check cannot be edited, so "--retry" changes nothing it reads and is refused while the file is missing; if the check should run another file, withdraw the task (${decideWith('--supersede')}) and add a replacement with the new check.`,
        context: { ...context, paths },
      }
    case 'task-too-large':
      return {
        kind,
        taskId: task.id,
        question: `${name} does not fit in one worker attempt: its attempts kept running out of time, and it could not be split automatically (${detail || 'no planner is configured'}). How should it be divided?`,
        recommendation: `Add smaller tasks that build its pieces first and make this task depend on them (or withdraw it with ${decideWith('--supersede')}). ${decideWith('--retry')} returns it to ready unchanged.`,
        context,
      }
    case 'test-fix':
      return testFixEscalation({ task, name, decideWith, context, detail, testFix })
    case 'infra':
      return {
        kind,
        taskId: task.id,
        question: `${name} was stopped twice in a row by a problem that is not the worker's doing: ${detail}`,
        recommendation: `Repair what the detail names (a command that cannot run, git, the environment). Then ${decideWith('--retry')}.`,
        context,
      }
    default:
      throw new TypeError(`taskEscalation: no template for kind ${JSON.stringify(kind)}`)
  }
}

/**
 * The `test-fix` escalation (section 7.9): a test fix that waits for the human's approval, or a broken
 * check that could not be fixed automatically.
 * @param {{ task: object, name: string, decideWith: (flags: string) => string, context: object, detail: string, testFix: object | null }} facts
 * @returns {{ kind: 'test-fix', taskId: string, question: string, recommendation: string, context: object }}
 */
function testFixEscalation({ task, name, decideWith, context, detail, testFix }) {
  const fix = testFix ?? {}
  const claims = (fix.problems ?? []).map((problem) => problem.claim)
  const about = claims.length === 0 ? 'its test files cannot do what the check asks' : claims.join('; ')
  const shown = {
    ...context,
    testFix: fix.n ?? null,
    status: fix.status ?? null,
    problems: (fix.problems ?? []).map((problem) => ({ claim: problem.claim, files: problem.files, violations: problem.violations })),
    summary: fix.summary ?? '',
    files: [...(fix.files ?? []), ...(fix.contractFiles ?? [])],
    review: fix.review ?? null,
    receipt: fix.receipt ?? null,
  }
  if (fix.status === 'awaiting-approval') {
    const diff = typeof fix.diff === 'string' ? fix.diff : ''
    const weakened = fix.review?.verdict === 'weakened' ? ' The independent review thinks it weakens a test: read its findings first.' : ''
    return {
      kind: 'test-fix',
      taskId: task.id,
      question: `${name} cannot pass its check however it is done, because its test files are wrong (${about}). ratchet has a fix for the test: ${fix.summary || 'see the diff'}. Should it be applied?`,
      recommendation: `"ratchet task show ${task.id}" shows the diff; the full test suite passes with it, and the task's check still fails on it, now for the right reason.${weakened} ${decideWith('--apply')} applies it and the task runs again; ${decideWith('--retry')} runs the task with its test unchanged; ${decideWith('--supersede')} withdraws the task.`,
      context: { ...shown, diff: diff.length > MAX_ESCALATION_DIFF_CHARS ? `${diff.slice(0, MAX_ESCALATION_DIFF_CHARS)}\n[the diff is longer; it was cut here]` : diff },
    }
  }
  return {
    kind: 'test-fix',
    taskId: task.id,
    question: `${name} cannot pass its check however it is done, because its test files are wrong (${about}), and ratchet could not fix the test automatically: ${detail || fix.detail || 'no reason was recorded'}. How should the test be fixed?`,
    recommendation: `Fix the protected test files on the main branch and run "ratchet sync", then ${decideWith('--retry')}; or ${decideWith('--supersede')} withdraws the task.`,
    context: shown,
  }
}
