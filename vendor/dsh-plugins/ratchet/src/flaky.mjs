/**
 * The flaky ledger (FLOW.md F8): a check that fails and then passes on the supervisor's one rerun is
 * neither a pass nor a failure but a recorded defect with an owner. One sealed record per check,
 * `flaky/<hash>.json`, keyed by the test catalogue's id; its count is never lowered by a pass. It is closed
 * when the task made for it is accepted, or when a person closes it.
 *
 * Off by default (`flaky.mode: "off"`): nothing here is called and nothing is written.
 */
import { createHash } from 'node:crypto'
import { loadavg } from 'node:os'
import { fileURLToPath } from 'node:url'
import { submitTasks } from './contract.mjs'
import { RatchetError } from './errors.mjs'
import { openEscalation, openEscalations, readEscalation, resolveEscalation } from './escalations.mjs'
import { listDir, parseJson, readTextIfExists } from './fsx.mjs'
import { mintRefusal } from './maintenance.mjs'
import { shellQuote } from './steward.mjs'

/** The command a race-finding task's check runs: the flaky check, `flaky.repeat` times in a row. */
const FLAKY_REPEAT = fileURLToPath(new URL('../bin/flaky-repeat.mjs', import.meta.url))
/** Characters of each occurrence's output a race-finding task's goal carries. */
const GOAL_OUTPUT_CHARS = 1500
/** How many occurrences a race-finding task's goal carries (the newest). */
const GOAL_OCCURRENCES = 3

/** Statuses of the task made for a record that settle the record. */
const SETTLED = Object.freeze(['accepted', 'merged'])

/**
 * @param {object} config
 * @returns {boolean} whether `flaky.mode` records flaky checks
 */
export function flakyOn(config) {
  return config.flaky?.mode === 'record'
}

/**
 * The file name of a record: ids hold colons and task ids, so a short hash names the file.
 * @param {string} id
 * @returns {string}
 */
export function flakyFileName(id) {
  return `${createHash('sha256').update(id).digest('hex').slice(0, 16)}.json`
}

/** The last `chars` characters of a run's output; none for 0. */
const tailOf = (text, chars) => (chars === 0 ? '' : String(text ?? '').slice(-chars))

/**
 * What a confirmation is tied to (FLOW.md F8.2): a check's command, hashed.
 * @param {string} cmd
 * @returns {string}
 */
export function commandHash(cmd) {
  return createHash('sha256').update(cmd).digest('hex')
}

/**
 * @param {string} id a catalogue id (`check:<taskId>:<checkId>`, `mission:…`, `suite:…`)
 * @returns {{ kind: string, a: string, b: string }} the id split on its first two colons
 */
export function splitId(id) {
  const first = id.indexOf(':')
  const second = id.indexOf(':', first + 1)
  if (first <= 0 || second <= first + 1 || second === id.length - 1) {
    throw new RatchetError('E_USAGE_FLAKY', `not a test id: ${id}`, { id })
  }
  return { kind: id.slice(0, first), a: id.slice(first + 1, second), b: id.slice(second + 1) }
}

/**
 * @param {object} ctx
 * @param {string} id
 * @returns {object | null} the record, or null when there is none
 */
export function loadFlaky(ctx, id) {
  const file = ctx.paths.flaky(flakyFileName(id))
  const text = readTextIfExists(file)
  return text === null ? null : parseJson(text, file)
}

/**
 * Every record, highest count first.
 * @param {object} ctx
 * @param {{ all?: boolean }} [options] with `all`, closed records too
 * @returns {object[]}
 */
export function listFlaky(ctx, { all = false } = {}) {
  const records = []
  for (const name of listDir(ctx.paths.flakyDir())) {
    if (!/^[0-9a-f]{16}\.json$/.test(name)) continue
    const file = ctx.paths.flaky(name)
    const record = parseJson(readTextIfExists(file) ?? 'null', file)
    // A record lives in the file named by the hash of its id; one elsewhere is not the supervisor's.
    if (record === null || typeof record.id !== 'string' || flakyFileName(record.id) !== name) continue
    if (all || record.state === 'open') records.push(record)
  }
  return records.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
}

/**
 * The open records (FLOW.md F8.1): what FL-4 and FL-11 read.
 * @param {object} ctx
 * @returns {Map<string, { count: number, firstAt: string, lastAt: string, owner: object, confirmed: boolean }>}
 *   `confirmed`: a person said the check is flaky (`ratchet flaky confirm`), the only thing that lets a try of
 *   it be judged on its rerun (FLOW.md F8.2)
 */
export function openFlaky(ctx) {
  return new Map(
    listFlaky(ctx).map((record) => [
      record.id,
      {
        count: record.count,
        firstAt: record.firstAt,
        lastAt: record.lastAt,
        owner: record.owner,
        confirmed: (record.confirmedBy ?? null) !== null,
        confirmedCmd: record.confirmedCmd ?? null,
      },
    ]),
  )
}

/**
 * Add one occurrence (FLOW.md F8.1). Lock holder only. A closed record is opened again by a new
 * occurrence: the race is back.
 * @param {object} ctx
 * @param {{ id: string, taskId?: string | null, attempt?: number | null, output: string, load?: number[] | null, area?: string | null }} occurrence
 * @returns {{ count: number, created: boolean }}
 */
export function recordFlaky(ctx, { id, taskId = null, attempt = null, output, rerunOutput = null, load = null, area = null }) {
  const { kind, a } = splitId(id)
  const { keep, outputChars } = ctx.config.flaky
  const at = ctx.clock.iso()
  const occurrence = {
    at,
    taskId,
    attempt,
    load: load ?? loadavg().map((n) => Math.round(n * 100) / 100),
    output: tailOf(output, outputChars),
    ...(rerunOutput === null ? {} : { rerunOutput: tailOf(rerunOutput, outputChars) }),
  }
  let created = false
  const record = ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(id)), (current) => {
    if (current === null) {
      created = true
      return {
        id,
        state: 'open',
        count: 1,
        firstAt: at,
        lastAt: at,
        owner: { area, taskId: kind === 'check' ? a : taskId },
        occurrences: [occurrence],
        task: null,
        escalation: null,
        confirmAsk: null,
        confirmedAt: null,
        confirmedBy: null,
        closedAt: null,
        closedBy: null,
        reason: null,
      }
    }
    return {
      ...current,
      state: 'open',
      count: current.count + 1,
      lastAt: at,
      occurrences: [...current.occurrences, occurrence].slice(-keep),
      // A record opened again starts over: no task, no escalation, and no confirmation (FLOW.md F8.2).
      ...(current.state === 'closed' ? { task: null, escalation: null, confirmAsk: null, confirmedAt: null, confirmedBy: null, confirmReason: null, confirmedCmd: null, closedAt: null, closedBy: null, reason: null } : {}),
    }
  })
  ctx.journal.append('flaky.recorded', { id, count: record.count, ...(taskId === null ? {} : { taskId }), ...(attempt === null ? {} : { attempt }), load: occurrence.load })
  return { count: record.count, created }
}

/** A person's words as the end of a sentence: one full stop, whatever they typed. */
const sentence = (text) => `${text.trim().replace(/\.+$/, '')}.`

/**
 * Resolve the questions a record asked that are still open, by ratchet (T1-1): the command a question
 * recommends answers it. A question a person already answered stays as the person left it.
 * @param {object} ctx holding the lock
 * @param {(string | null | undefined)[]} ids the escalations the record names
 * @param {string} answer
 * @returns {string[]} the ids resolved
 */
function settleQuestions(ctx, ids, answer) {
  const settled = []
  for (const id of ids) {
    if (typeof id !== 'string' || readEscalation(ctx, id)?.status !== 'open') continue
    resolveEscalation(ctx, id, { answer, by: 'ratchet' })
    settled.push(id)
  }
  return settled
}

/**
 * Close a record (FLOW.md F8.1), and settle the questions it asked that are still open: the one that asked to
 * confirm it (F8.2) and the one that asked for its race (F8.3). Lock holder only.
 * @param {object} ctx
 * @param {{ id: string, by: string, reason?: string | null }} close
 * @returns {{ record: object, settled: string[] }} the record as written; the escalations resolved
 * @throws {RatchetError} `E_USAGE_FLAKY` when there is no such record or it is closed
 */
export function closeFlaky(ctx, { id, by, reason = null }) {
  let found = false
  const record = ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(id)), (current) => {
    if (current === null || current.state !== 'open') return undefined
    found = true
    return { ...current, state: 'closed', closedAt: ctx.clock.iso(), closedBy: by, reason }
  })
  if (!found) throw new RatchetError('E_USAGE_FLAKY', record === null ? `no flaky record ${id}` : `flaky record ${id} is already closed`, { id })
  ctx.journal.append('flaky.closed', { id, by, ...(reason === null ? {} : { reason }) })
  const answer = reason === null || reason.trim() === '' ? `Closed by ${by}.` : `Closed by ${by}: ${sentence(reason)}`
  return { record, settled: settleQuestions(ctx, [record.confirmAsk, record.escalation], answer) }
}

/**
 * A person confirms that a check is flaky (FLOW.md F8.2): from then on a try of it that fails and passes on
 * the rerun may be judged on the rerun. Only `ratchet flaky confirm` calls this: no occurrence, no task and
 * no step of the cycle confirms a record, so a worker cannot make its own check pass on a second run.
 * The question that asked to confirm it (F8.2) is settled if still open; the one that asked for its race (F8.3)
 * is not: a confirmation lets tries pass meanwhile, and the race is still to be found. Lock holder only.
 * @param {object} ctx
 * @param {{ id: string, by: string, reason: string, cmdHash: string }} confirmation `cmdHash`: the hash of
 *   the check's command as the person saw it; a later command is not confirmed
 * @returns {{ record: object, settled: string[] }} the record as written; the escalations resolved
 * @throws {RatchetError} `E_USAGE_FLAKY` when there is no open record with this id
 */
export function confirmFlaky(ctx, { id, by, reason, cmdHash }) {
  let found = false
  const record = ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(id)), (current) => {
    if (current === null || current.state !== 'open') return undefined
    found = true
    return { ...current, confirmedAt: ctx.clock.iso(), confirmedBy: by, confirmReason: reason, confirmedCmd: cmdHash }
  })
  if (!found) throw new RatchetError('E_USAGE_FLAKY', record === null ? `no flaky record ${id}` : `flaky record ${id} is closed`, { id })
  ctx.journal.append('flaky.confirmed', { id, by, reason })
  return { record, settled: settleQuestions(ctx, [record.confirmAsk], `Confirmed flaky by ${by}: ${sentence(reason)}`) }
}

/**
 * Records whose task was accepted are closed (FLOW.md F8.3). Lock holder only.
 * @param {object} ctx
 * @param {readonly object[]} tasks every task of the ledger
 * @returns {string[]} the ids closed
 */
export function settleFlaky(ctx, tasks) {
  const status = new Map(tasks.map((task) => [task.id, task.status]))
  const closed = []
  for (const record of listFlaky(ctx)) {
    if (record.task !== null && SETTLED.includes(status.get(record.task))) {
      closeFlaky(ctx, { id: record.id, by: `task:${record.task}`, reason: 'the task made for it was accepted' })
      closed.push(record.id)
    }
  }
  return closed
}

/**
 * Open records that have reached `flaky.taskAt` occurrences and have neither a task nor an escalation.
 * @param {object} ctx
 * @returns {object[]}
 */
export function flakyDue(ctx) {
  return listFlaky(ctx).filter((record) => record.count >= ctx.config.flaky.taskAt && record.task === null && record.escalation === null)
}

/**
 * The check a record names, when it is a task's own or extra check whose command is known.
 * @param {object} record
 * @param {readonly object[]} tasks
 * @returns {{ task: object, cmd: string, timeoutSec: number, hidden: boolean } | null} `hidden`: a reviewer's
 *   check, whose command and held-out files no worker may see
 */
function checkOf(record, tasks) {
  const { kind, a: taskId, b: checkId } = splitId(record.id)
  if (kind !== 'check') return null
  const task = tasks.find((candidate) => candidate.id === taskId)
  if (task === undefined) return null
  const check = checkId === 'main' ? task.check : task.extraChecks.find((extra) => extra.id === checkId)
  if (check === undefined || typeof check.cmd !== 'string' || check.cmd.trim() === '') return null
  return { task, cmd: check.cmd, timeoutSec: check.timeoutSec, hidden: check.origin === 'verifier' }
}

/** The outputs a goal or an escalation carries: the newest occurrences, each cut to its end. */
function outputsOf(record) {
  return record.occurrences
    .slice(-GOAL_OCCURRENCES)
    .map((o) => `--- ${o.at}${o.attempt === null ? '' : `, try ${o.attempt}`}${o.load === null ? '' : `, load ${o.load.join(' ')}`}\n${o.output.slice(-GOAL_OUTPUT_CHARS)}`)
    .join('\n\n')
}

/**
 * The third occurrence (FLOW.md F8.3): for each due record, a task through the contract gate to find the
 * race, or, when no such task can be admitted, an escalation of kind `flaky` for a person. Lock holder only.
 * The task is maintenance (`maintenance.mjs`): while `stewardship.maxPending` maintenance tasks are queued, a
 * record whose check could have one waits, neither asked for nor escalated, for a later cycle.
 * @param {object} ctx
 * @param {{ tasks: readonly object[], signal?: AbortSignal | null }} options
 * @returns {Promise<{ id: string, taskId: string | null, escalation: string | null }[]>}
 */
export async function askForRaces(ctx, { tasks, signal = null }) {
  const asked = []
  const ledger = [...tasks]
  for (const record of flakyDue(ctx)) {
    const check = checkOf(record, ledger)
    let refused = null
    // NX-9: a reviewer's hidden check is never a worker's task: its command and files would reach the worker.
    if (check !== null && !check.hidden) {
      const input = raceTask(ctx.config, record, check)
      if (mintRefusal(ctx.config, ledger, input.finding.key) !== null) continue
      const [result] = await submitTasks(ctx, [input], { origin: 'steward', signal })
      ledger.push(result.task)
      if (result.admitted) {
        ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(record.id)), (current) => ({ ...current, task: result.taskId }))
        ctx.journal.append('flaky.escalated', { id: record.id, count: record.count, taskId: result.taskId })
        asked.push({ id: record.id, taskId: result.taskId, escalation: null })
        continue
      }
      refused = result.result
    }
    const owner = record.owner.taskId
    const escalation = await openEscalation(ctx, {
      kind: 'flaky',
      taskId: owner !== null && ledger.some((task) => task.id === owner) ? owner : null,
      question: `The check ${record.id} failed and then passed ${record.count} times. ${
        check?.hidden ? 'It is a reviewer\'s hidden check, which no worker may see, so no task can be made to find the race.'
          : refused === null ? 'Its command is not one the supervisor can repeat on its own.'
            : `A task to find the race could not be admitted (${refused}): the race does not show on demand.`
      } Find what makes it fail now and then.`,
      recommendation:
        `If the check is flaky through no fault of the work, "ratchet flaky confirm ${record.id} <why>" lets a try of it ` +
        `be judged on its rerun meanwhile. When it is fixed, or the check is gone: ratchet flaky close "${record.id}" "<what was found>".`,
      context: { id: record.id, count: record.count, outputs: outputsOf(record) },
      signal,
    })
    ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(record.id)), (current) => ({ ...current, escalation: escalation.id }))
    ctx.journal.append('flaky.escalated', { id: record.id, count: record.count, escalation: escalation.id })
    asked.push({ id: record.id, taskId: null, escalation: escalation.id })
  }
  return asked
}

/**
 * The task that asks for a flaky check's race (FLOW.md F8.3): a builder, because the race may be in the
 * code the check tests as much as in the test; scoped to its task's scope and the protected test folders.
 */
function raceTask(config, record, { task, cmd, timeoutSec }) {
  const { repeat } = config.flaky
  const which = splitId(record.id).b === 'main' ? 'check' : `check ${splitId(record.id).b}`
  const tests = config.project.protected.filter((glob) => glob.endsWith('/**'))
  return {
    title: `Find why ${task.id}'s ${which} fails now and then`,
    goal:
      `The ${which} of task ${task.id} ("${task.title}"), \`${cmd}\`, failed and then passed on the supervisor's rerun ` +
      `${record.count} times. Find the race that makes it fail now and then, in the test or in the code it tests, ` +
      `and remove it, so that it passes every time without being made weaker. The ends of its failing runs:\n\n${outputsOf(record)}`,
    acceptance: [`The ${which} of ${task.id} passes ${repeat} times in a row.`, 'What made it fail now and then is removed; the check asserts what it asserted before.'],
    check: {
      cmd: `node ${shellQuote(FLAKY_REPEAT)} --times ${repeat} --cmd ${Buffer.from(cmd).toString('base64')}`,
      timeoutSec: repeat * timeoutSec + 30,
    },
    // An unscoped task's race task is unscoped too: the race may be anywhere its work could be.
    scope: (task.scope ?? []).length === 0 ? [] : [...new Set([...task.scope, ...tests])],
    finding: { kind: 'flaky', key: `flaky:${record.id}`, paths: [] },
  }
}

/**
 * What a person confirming a record should see first (FLOW.md F8.2): which tasks' tries its occurrences came
 * from, and a plain warning when all of them come from the tries of the one task whose check it is, the
 * task that would gain: the pattern of flakiness its own worker made.
 * @param {object} record
 * @returns {{ tasks: string[], warning: string | null }}
 */
export function confirmationNotes(record) {
  const tasks = [...new Set(record.occurrences.map((o) => o.taskId).filter((t) => t !== null))]
  const owner = record.owner?.taskId ?? null
  const alone = owner !== null && tasks.length === 1 && tasks[0] === owner
  return {
    tasks,
    warning: alone
      ? `all ${record.count === 1 ? 'occurrences' : `${record.count} occurrences`} come from tries of ${owner}, the task that would gain: ` +
        'a worker can make its own check fail once and pass on a second run. Confirm only if the check is flaky through no fault of the work.'
      : null,
  }
}

/**
 * The first occurrence of a task check's record asks a person (FLOW.md F8.2): until the record is confirmed,
 * every try of that check is judged on its first run, so without the question the task could only fail. One
 * escalation of kind `flaky` per record, noted as `confirmAsk`. Lock holder only.
 * @param {object} ctx
 * @param {{ tasks: readonly object[], signal?: AbortSignal | null }} options
 * @returns {Promise<{ id: string, escalation: string }[]>}
 */
export async function askToConfirm(ctx, { tasks, signal = null }) {
  const asked = []
  for (const record of listFlaky(ctx)) {
    if (splitId(record.id).kind !== 'check' || (record.confirmedBy ?? null) !== null || (record.confirmAsk ?? null) !== null) continue
    const taskId = record.owner?.taskId ?? null
    const notes = confirmationNotes(record)
    const failed = tasks.find((task) => task.id === taskId && task.status === 'failed')
    const retryQuestion = failed === undefined ? null : openEscalations(ctx, { kind: 'task-failed' }).find((question) => question.taskId === failed.id)
    const retry = failed === undefined ? '' : retryQuestion
      ? ` After confirming, review why task ${failed.id} failed; if retrying is appropriate: ratchet decide ${retryQuestion.id} "<why retrying is appropriate>" --retry. Confirmation alone does not retry the task.`
      : ` After confirming, review why task ${failed.id} failed; if retrying is appropriate: ratchet task retry ${failed.id}. Confirmation alone does not retry the task.`
    const escalation = await openEscalation(ctx, {
      kind: 'flaky',
      taskId: taskId !== null && tasks.some((task) => task.id === taskId) ? taskId : null,
      question:
        `The check ${record.id} failed and then passed when the supervisor ran it again in a fresh copy (${record.count} ` +
        `time${record.count === 1 ? '' : 's'}). Until a person confirms that it is flaky through no fault of the work, ` +
        `every try of it is judged on its first run.${failed === undefined ? '' : ` Task ${failed.id} is already failed and will stay failed after confirmation until it is retried.`}${notes.warning === null ? '' : ` Note: ${notes.warning}`}`,
      recommendation:
        `Read both runs with "ratchet flaky show ${record.id}". If the check is flaky through no fault of the work: ` +
        `ratchet flaky confirm ${record.id} "<why>". Otherwise leave it: the work must pass it on the first run.${retry}`,
      context: { id: record.id, count: record.count, tasks: notes.tasks, outputs: outputsOf(record) },
      signal,
    })
    ctx.integrity.updateJson(ctx.paths.flaky(flakyFileName(record.id)), (current) => ({ ...current, confirmAsk: escalation.id }))
    ctx.journal.append('flaky.escalated', { id: record.id, count: record.count, escalation: escalation.id, ask: 'confirm' })
    asked.push({ id: record.id, escalation: escalation.id })
  }
  return asked
}

/**
 * Whether the cycle has ledger work between cycles (FLOW.md F8.2, F8.3): a task check's record to ask a person
 * about, a record due for its race, or one whose task was accepted. So that an otherwise idle cycle does it.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {boolean}
 */
export function flakyPending(ctx, tasks) {
  const status = new Map(tasks.map((task) => [task.id, task.status]))
  return listFlaky(ctx).some(
    (record) =>
      (splitId(record.id).kind === 'check' && (record.confirmedBy ?? null) === null && (record.confirmAsk ?? null) === null) ||
      (record.count >= ctx.config.flaky.taskAt && record.task === null && record.escalation === null) ||
      (record.task !== null && SETTLED.includes(status.get(record.task))),
  )
}
