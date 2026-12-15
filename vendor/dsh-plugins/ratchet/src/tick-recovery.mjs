/** Integrity, interrupted attempts, missing escalations and failure cleanup under the supervisor lock. */
import { readFileSync } from 'node:fs'
import { recordLostAttempt, validateReport } from './attempt.mjs'
import { keptAdvice, putBackIntegration } from './batch.mjs'
import { settleOrphanCharges } from './budget.mjs'
import { protectedFilesOnly } from './contract.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { listEscalations, notify, openEscalation, openEscalations, taskEscalation } from './escalations.mjs'
import { createExclusive, jsonText, readJsonIfExists } from './fsx.mjs'
import { goalStatus, refreshApprovedCopy } from './goal.mjs'
import { checkRefs, reconcileIntegration } from './integrate.mjs'
import { journalFiles } from './journal.mjs'
import { HUMAN_HOLD, indexTasks, integrationRef, loadTasks, transitionTask } from './ledger.mjs'
import { integrityRecommendation } from './lessons.mjs'
import { addNote } from './notes.mjs'
import { isObject } from './records.mjs'
import { changeState } from './regression.mjs'
import { testFixesDue } from './testfix.mjs'
import { TickStop, syncState } from './tick-control.mjs'
import { dependencyEscalation } from './tick-housekeeping.mjs'
import { checkpointQuietly } from './tick-report.mjs'
import { disputeEscalation } from './verifier.mjs'

/** Consecutive crashed or failed ticks at which the supervisor halts itself (section 6.1). */
export const CRASH_LIMIT = 3

/**
 * Why the goal file is not the approved one, or null when it is (section 6.1 step 3).
 * @param {object} ctx
 * @returns {string | null}
 */
function goalProblem(ctx) {
  // With goal.onEdit "keep-approved" an edited GOAL.md is no problem while the approved copy is valid:
  // work goes on under the approved goal and the notice goal-edited says so (section 9.3).
  const status = goalStatus(ctx)
  return status.state === 'problem' ? status.reason : null
}

/**
 * Tick step 3: verify the integrity manifest, the goal hash and the refs.
 * @param {object} t the tick
 * @returns {Promise<void>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` with `details.paths` and `details.violations`
 */
export async function verifyState(t) {
  const { ctx, state } = t
  const manifest = ctx.integrity.verify()
  const violations = [...manifest.violations]
  const goal = goalProblem(ctx)
  if (goal !== null) violations.push({ path: 'GOAL.md', reason: goal })
  // The refs are judged against the ledger and the state, which must be what ratchet wrote.
  let hint = ''
  if (manifest.ok) {
    let refs = await checkRefs(ctx, { state, tasks: loadTasks(ctx) })
    // FLOW.md F17.1: the integration branch moved outside ratchet is put back to the sealed tip, when it can be.
    if (ctx.config.limits.onOutsideEdit === 'restore' && refs.violations.some((violation) => violation.ref === integrationRef(ctx.config))) {
      const integration = refs.violations.find((violation) => violation.ref === integrationRef(ctx.config))
      if (await restoreIntegration(ctx, { state, actual: integration.actual })) refs = await checkRefs(ctx, { state, tasks: loadTasks(ctx) })
    }
    for (const violation of refs.violations) {
      violations.push({ path: violation.ref, reason: `is ${violation.actual ?? 'missing'}, expected ${violation.expected ?? 'no such ref'}` })
      // FLOW.md F15.4: test files committed onto the integration branch by hand belong in tasks' contracts.
      if (violation.ref !== `refs/heads/${ctx.config.integrationBranch}`) continue
      const seeded = await protectedFilesOnly(ctx, { from: violation.expected, to: violation.actual })
      if (seeded !== null) {
        hint = ` The branch was moved by ${seeded.commits.length === 1 ? 'a commit' : 'commits'} that only add${seeded.commits.length === 1 ? 's' : ''} protected files (${seeded.files.join(', ')}): to give tasks their test files, run "ratchet restore" (it puts the branch back at ${violation.expected}), "ratchet unhalt", and "ratchet task contract <task> --contract-ref ${seeded.commits.at(-1)}" (or "ratchet task add ... --contract-ref ${seeded.commits.at(-1)}" for a new task).`
      }
    }
  }
  if (violations.length === 0) {
    // Section 9.6 and 6.1 step 3: projects sealed before the copies existed get them now.
    ctx.integrity.refreshCopies()
    refreshApprovedCopy(ctx)
    return
  }
  throw new RatchetError(
    'E_INTEGRITY_VIOLATION',
    `the state was changed outside ratchet: ${violations.map((violation) => `${violation.path} (${violation.reason})`).join(', ')}${hint}`,
    { paths: violations.map((violation) => violation.path), violations, ...(hint === '' ? {} : { hint: hint.trim() }) },
  )
}

/**
 * FLOW.md F17.1: with `limits.onOutsideEdit: "restore"`, put the integration branch, moved outside ratchet,
 * back to the tip the sealed state names (`putBackIntegration`), and say so in a note and through
 * `notify.cmd`. Nothing is done, and the caller halts as before, when it cannot be put back.
 * @param {object} ctx holding the supervisor lock
 * @param {{ state: object, actual: string | null }} moved
 * @returns {Promise<boolean>} whether the branch was put back
 */
async function restoreIntegration(ctx, { state, actual }) {
  const put = await putBackIntegration(ctx, { state, actual })
  if (!put.done) return false
  const { to: sealed, kept } = put
  const apply = await keptAdvice(ctx, put)
  const where = put.inFlight ? 'the end of the integration in flight that it held, where ratchet\'s recovery finishes it' : 'the tip its own record names'
  const text = `The integration branch ${ctx.config.integrationBranch} was moved outside ratchet, to ${actual ?? 'nothing'}. Work goes on; nothing was stopped: ratchet put the branch back to ${sealed}, ${where}.${kept === null ? '' : ` The commits it was moved to are kept under ${kept} (ratchet never deletes it).`} ${apply}`
  try {
    addNote(ctx, { from: 'ratchet', text })
  } catch (error) {
    ctx.log('warn', `the note about the integration branch could not be written: ${error.message}`)
  }
  await notify(ctx, { event: 'operator-edit', message: text })
  return true
}

/**
 * Halt the supervisor (section 6.1): create `HALT`, journal `halt`, record `state.halted`, and open one
 * escalation, which notifies. Nothing here depends on the tick's abort signals.
 *
 * @param {object} t the tick
 * @param {object} options
 * @param {string} options.reason why, in one phrase; stored in `HALT`, `state.halted` and the `halt` event
 * @param {(() => void) | null} [options.journal] further journal entries, written right after `halt`
 * @param {{ kind: string, taskId?: string | null, question: string, recommendation: string, context: object }} options.escalation
 * @param {((open: object) => boolean) | null} [options.duplicate] an open escalation for which no second
 *   one is opened
 * @returns {Promise<object | null>} the escalation that was opened, or null when one was already open
 */
async function haltSupervisor(t, { reason, journal = null, escalation, duplicate = null }) {
  const { ctx } = t
  const at = ctx.clock.iso()
  createExclusive(ctx.paths.halt(), jsonText({ reason, at }))
  ctx.journal.append('halt', { reason })
  if (journal !== null) journal()
  try {
    changeState(ctx, t.state, (state) => {
      state.halted = { reason, at }
    })
  } catch (error) {
    // `state.json` may be the very file that was tampered with; the sentinel and the journal stand.
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION') && !isRatchetError(error, 'E_STATE_INVALID')) throw error
    ctx.log('warn', `state.halted could not be recorded: ${error.message}`)
  }
  if (duplicate !== null && openEscalations(ctx).some(duplicate)) return null
  return openEscalation(ctx, { taskId: null, ...escalation })
}

/**
 * Close every attempt this supervisor still holds a lease on.
 * @param {object} t the tick
 * @param {{ outcome: 'crashed' | 'aborted' | 'infra', cause?: string | null }} how
 * @returns {Promise<object[]>} what `attempt.recordLostAttempt` returned for each
 */
async function abandonLeases(t, { outcome, cause = null }) {
  const { ctx } = t
  if (ctx.lock === null) return []
  const token = ctx.lock.token
  const closed = []
  for (const task of loadTasks(ctx)) {
    if (task.status !== 'running' || task.lease?.lockToken !== token) continue
    const done = await recordLostAttempt(ctx, { taskId: task.id, outcome, cause, state: t.state })
    if (done !== null) closed.push(done)
  }
  return closed
}

/**
 * Kill every child process group the lock still records; never throws.
 * @param {object} ctx
 * @returns {Promise<void>}
 */
async function killChildrenQuietly(ctx) {
  try {
    await ctx.lock?.killChildren()
  } catch (error) {
    ctx.log('warn', `the supervisor's child processes could not all be killed: ${error?.message ?? error}`)
  }
}

/**
 * Tick step 4: reconcile an interrupted integration (an acceptance it completes gets its `attempt.end`),
 * charge the frontier runs of a supervisor that is gone by their run time (section 9.5), then record
 * every attempt whose supervisor is gone as `crashed`. At `CRASH_LIMIT` consecutive ticks that recovered
 * a crash the supervisor halts. The missing escalations are repaired after this (`repairEscalations`).
 * @param {object} t the tick
 * @returns {Promise<boolean>} true when the supervisor halted itself (crash loop)
 */
export async function recover(t) {
  const { ctx, state } = t
  const reconciled = await reconcileIntegration(ctx, { state })
  if (reconciled.action === 'completed' && reconciled.taskId !== null) {
    const record = reconciled.task.attempts.find((entry) => entry.n === reconciled.attempt) ?? null
    ctx.journal.append('attempt.end', {
      taskId: reconciled.taskId, attempt: reconciled.attempt, outcome: 'accepted', ended: record?.ended ?? null, claimedDone: record?.claimedDone ?? false,
      cause: null, killReason: record?.killReason ?? null, tier: record?.tier ?? reconciled.task.tier, runner: record?.runner ?? null, ms: 0, toolCalls: 0, reconciled: true,
    })
    t.events.push(`completed the interrupted integration of ${reconciled.taskId} attempt ${reconciled.attempt}: accepted`)
  }
  // Section 9.5: the frontier runs of a supervisor that died were charged before they started; the
  // charge is replaced by their run time here, since the dead supervisor never settled it.
  const orphans = settleOrphanCharges(ctx, { state, replaced: ctx.lock.replaced ?? null })
  for (const charge of orphans.settled) {
    ctx.journal.append('budget.settle', { role: charge.role, runner: charge.runner, day: charge.day, usd: charge.usd, ms: charge.ms, applied: charge.applied, orphaned: true })
  }
  if (orphans.settled.length > 0) t.events.push(`charged ${orphans.settled.length} frontier run(s) of a supervisor that died by their run time`)
  const token = ctx.lock.token
  const recovered = []
  for (const task of loadTasks(ctx)) {
    if (task.status !== 'running' || task.lease?.lockToken === token) continue
    const done = await recordLostAttempt(ctx, { taskId: task.id, outcome: 'crashed', recovered: true, state })
    if (done !== null) recovered.push({ taskId: done.taskId, attempt: done.attempt })
  }
  if (recovered.length === 0) return false
  t.events.push(`recovered ${recovered.map((entry) => `${entry.taskId} attempt ${entry.attempt}`).join(', ')}: recorded as crashed`)
  // Once per tick that recovered at least one crashed attempt; the count is the one on disk, which a
  // `ratchet unhalt` may have reset since this tick read the state.
  const crashes = changeState(ctx, state, (stored) => {
    stored.consecutiveCrashes += 1
  }).consecutiveCrashes
  syncState(ctx, state)
  if (crashes < CRASH_LIMIT) return false
  if (ctx.config.limits.onCrashLoop === 'hold-task' && await holdCrashingTasks(t, { crashes, recovered })) return false
  await haltSupervisor(t, {
    reason: 'crash-loop',
    escalation: {
      kind: 'crash-loop',
      question: `The supervisor died ${crashes} ticks in a row while an attempt was running (last: ${recovered.map((entry) => `${entry.taskId} attempt ${entry.attempt}`).join(', ')}). It has halted itself. What keeps killing it?`,
      recommendation: 'Look for the cause outside ratchet (out of memory, a killed process, a full disk, a machine going to sleep) and at the journal (tick.start without tick.end, recover.crash). Then run "ratchet unhalt", which also resets the crash counter.',
      context: { consecutiveCrashes: crashes, recovered, message: null },
    },
  })
  await checkpointQuietly(t, `the supervisor halted itself: ${crashes} ticks in a row recovered a crashed attempt`)
  return true
}

/**
 * FLOW.md F17.5: the tasks running at each of the last `count` crashes (`recover.crash` of consecutive ticks
 * that recovered one), back to the last cycle that ended in good order.
 * @param {object} ctx
 * @param {number} count
 * @returns {string[]} the task ids in all of them
 */
function crashedEveryTime(ctx, count) {
  const groups = []
  let group = new Set()
  for (const event of ctx.journal.read().reverse()) {
    if (event.type === 'recover.crash') group.add(event.taskId)
    else if (event.type === 'tick.start') {
      if (group.size > 0) groups.push(group)
      group = new Set()
      if (groups.length === count) break
    } else if (event.type === 'tick.end' || event.type === 'tick.idle') break
  }
  if (groups.length < count) return []
  return [...groups[0]].filter((taskId) => groups.every((seen) => seen.has(taskId))).sort()
}

/**
 * FLOW.md F17.5, `limits.onCrashLoop: "hold-task"`: at the crash limit, when the same tasks were running at
 * every crash, they are held (`blocked`, reason `crash-loop`) with one question each, the count starts again,
 * and the rest of the run goes on. When no task was running every time, nothing is held (the caller halts).
 * @param {object} t the tick
 * @param {{ crashes: number, recovered: { taskId: string, attempt: number }[] }} facts
 * @returns {Promise<boolean>} whether tasks were held
 */
async function holdCrashingTasks(t, { crashes, recovered }) {
  const { ctx, state } = t
  const held = crashedEveryTime(ctx, CRASH_LIMIT)
  if (held.length === 0) return false
  for (const taskId of held) {
    transitionTask(ctx, taskId, 'blocked', { reason: 'crash-loop' })
    await openEscalation(ctx, { ...heldTaskQuestion(taskId, { consecutiveCrashes: crashes, recovered, held }), signal: t.signal })
  }
  changeState(ctx, state, (stored) => {
    stored.consecutiveCrashes = 0
  })
  t.events.push(`held ${held.join(', ')}: the supervisor died ${crashes} ticks in a row while ${held.length === 1 ? 'it was' : 'they were'} running`)
  return true
}

/**
 * FLOW.md F17.5: the question about a task a crash loop holds.
 * @param {string} taskId
 * @param {{ consecutiveCrashes: number }} context
 * @returns {{ kind: 'crash-loop', taskId: string, question: string, recommendation: string, context: object }}
 */
function heldTaskQuestion(taskId, context) {
  return {
    kind: 'crash-loop',
    taskId,
    question: `The supervisor died ${context.consecutiveCrashes} ticks in a row while ${taskId} was running. ${taskId} is held; the rest of the run goes on. What kills the supervisor when this task runs?`,
    recommendation: `Look at what the task runs (memory, a process that kills its parent, a full disk) and at the journal (recover.crash). When the cause is found, "ratchet task retry ${taskId}" runs it again.`,
    context,
  }
}

/**
 * For tasks that need it, whether an `escalation.open` about the task was journaled after the task
 * entered its current status. Reads the journal from the newest event backwards and stops once every
 * task is settled.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @param {{ ignoring?: ReadonlySet<string> }} [options] escalation ids whose opening does not count
 * @returns {Map<string, boolean>} task id to the answer; a task whose status change is no longer in the
 *   journal (rotated away) is absent
 */
function escalatedSinceStatus(ctx, tasks, { ignoring = new Set() } = {}) {
  const wanted = new Map(tasks.map((task) => [task.id, task.status]))
  const escalated = new Set()
  const answers = new Map()
  for (const file of [...journalFiles(ctx.paths)].reverse()) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    const lines = text.split('\n')
    for (let index = lines.length - 1; index >= 0 && answers.size < wanted.size; index -= 1) {
      if (lines[index] === '') continue
      let event
      try {
        event = JSON.parse(lines[index])
      } catch {
        continue
      }
      if (!isObject(event) || !wanted.has(event.taskId) || answers.has(event.taskId)) continue
      if (event.type === 'escalation.open' && !ignoring.has(event.id)) escalated.add(event.taskId)
      else if (event.type === 'task.status' && event.to === wanted.get(event.taskId)) answers.set(event.taskId, escalated.has(event.taskId))
    }
    if (answers.size === wanted.size) break
  }
  return answers
}

/**
 * The worker's valid blocked report of an attempt, from its evidence (shown to the human only).
 * @param {object} ctx
 * @param {string} taskId
 * @param {number | null} attempt
 * @returns {object | null}
 */
function storedReport(ctx, taskId, attempt) {
  if (attempt === null) return null
  let value = null
  try {
    value = readJsonIfExists(ctx.paths.evidence(taskId, attempt, 'report.json'), null)
  } catch (error) {
    if (!isRatchetError(error)) throw error
    return null
  }
  const checked = validateReport(value)
  return checked.ok && checked.blocked ? checked.report : null
}

/**
 * The escalation a `blocked` or `failed` task should have, from what its status reason says.
 * @param {object} ctx
 * @param {object} task
 * @param {Map<string, object>} byId every task
 * @returns {{ kind: string, taskId: string, question: string, recommendation: string, context: object }}
 */
function owedEscalation(ctx, task, byId) {
  const last = task.attempts.at(-1) ?? null
  const attempt = last?.n ?? null
  const reason = task.statusReason
  const detail = last?.feedback ?? `the task became ${task.status} (${reason || 'no reason recorded'})`
  if (task.status === 'failed') return taskEscalation({ kind: 'task-failed', task, attempt, detail })
  if (reason.startsWith('dependency-')) return dependencyEscalation(task, byId)
  if (reason === 'verify-disputed' && attempt !== null) {
    return disputeEscalation(ctx, { task, attempt, reason: last.outcome === 'verify-fail' ? 'rounds' : 'objection', feedback: last.feedback ?? null })
  }
  if (reason === 'verify-undetermined' && attempt !== null) return disputeEscalation(ctx, { task, attempt, reason: 'undetermined' })
  if (reason === 'contract-conflict') return taskEscalation({ kind: 'contract-conflict', task, attempt, detail })
  if (reason === 'check-missing') return taskEscalation({ kind: 'check-missing', task, attempt, detail, paths: task.checkMissing?.paths ?? [] })
  if (reason.startsWith('infra-')) return taskEscalation({ kind: 'infra', task, attempt, detail })
  if (reason === 'crash-loop') return heldTaskQuestion(task.id, { consecutiveCrashes: CRASH_LIMIT })
  return taskEscalation({ kind: 'task-blocked', task, attempt, detail, report: reason === 'blocked-report' ? storedReport(ctx, task.id, attempt) : null })
}

/**
 * Tick step 4, last part: every `blocked` or `failed` task has the escalation section 5.2 says is open.
 * The status is written before its escalation is opened, so a supervisor that dies or fails in between
 * leaves a task parked with nobody asked. A task is owed one when no escalation about it is open and none
 * was opened since it entered its status (an escalation the human resolved without moving the task is
 * not opened again; one ratchet closed itself is no answer, NX-6). The escalation is the one the status reason
 * implies, marked as a repair.
 * @param {object} t the tick
 * @returns {Promise<object[]>} the escalations opened
 */
export async function repairEscalations(t) {
  const { ctx } = t
  const tasks = loadTasks(ctx)
  // Section 11.4: a task the human put on hold is blocked by choice and is owed no question.
  const parked = tasks.filter((task) => (task.status === 'blocked' || task.status === 'failed') && task.statusReason !== HUMAN_HOLD)
  if (parked.length === 0) return []
  // NX-6: a question ratchet closed itself (`resolvedBy: "ratchet"`) answered nobody; before NX-6, `unhalt`
  // closed a held task's crash-loop question as its own, leaving the task blocked with no question.
  const listed = listEscalations(ctx)
  const closedByRatchet = new Set(listed.filter((escalation) => escalation.status === 'resolved' && escalation.resolvedBy === 'ratchet').map((escalation) => escalation.id))
  const all = listed.filter((escalation) => !closedByRatchet.has(escalation.id))
  // An open escalation, or one created after the task was last written (so after its status), answers it.
  // FLOW.md F6.5: a reviewer's ambiguity is not the question a parked task is owed.
  const unanswered = parked.filter((task) => !all.some((escalation) => escalation.taskId === task.id && escalation.kind !== 'ambiguity' && (escalation.status === 'open' || escalation.createdAt >= task.updatedAt)))
  if (unanswered.length === 0) return []
  // Runnable test repairs own their approval and failure notifications at step 13.
  const repairing = new Set((await testFixesDue(ctx, unanswered, { state: t.state })).map((task) => task.id))
  const answers = escalatedSinceStatus(ctx, unanswered, { ignoring: closedByRatchet })
  const byId = indexTasks(tasks)
  const opened = []
  for (const task of unanswered) {
    if (repairing.has(task.id) || answers.get(task.id) !== false) continue
    const content = owedEscalation(ctx, task, byId)
    const context = { ...(isObject(content.context) ? content.context : {}), repaired: `the escalation was due when the task became ${task.status}, but it was not opened then` }
    opened.push(await openEscalation(ctx, { ...content, context, signal: t.signal }))
  }
  if (opened.length > 0) t.events.push(`opened the missing escalation of ${opened.map((escalation) => `${escalation.taskId} (${escalation.id})`).join(', ')}`)
  return opened
}

/**
 * Leave a tick that was interrupted by a signal or stopped by `HALT`: kill the children, record the
 * attempts still in flight as `aborted`, journal `tick.stopped`.
 * @param {object} t the tick
 * @param {TickStop} stop
 * @returns {Promise<number>} 5 for a signal, 2 for `HALT`
 */
async function stopTick(t, stop) {
  const { ctx } = t
  await killChildrenQuietly(ctx)
  await abandonLeases(t, { outcome: 'aborted' })
  ctx.journal.append('tick.stopped', { tick: t.number, reason: stop.kind === 'signal' ? `signal:${stop.detail ?? 'unknown'}` : 'halt', step: t.step, phases: t.phases })
  ctx.log('info', `tick ${t.number ?? '?'} stopped at step ${t.step}: ${stop.message}`)
  return stop.kind === 'signal' ? EXIT.INTERRUPTED : EXIT.STOPPED
}

/**
 * Leave a tick whose lock is no longer this process's (section 9.1): kill the children and exit 1
 * without writing anything but the journal entry that says so.
 * @param {object} t the tick
 * @param {unknown} error
 * @returns {Promise<number>} exit code 1
 */
async function lockLost(t, error) {
  const { ctx } = t
  const message = error?.message ?? String(error)
  await killChildrenQuietly(ctx)
  try {
    ctx.journal.append('tick.error', { step: t.step, message, tick: t.number, phases: t.phases })
  } catch (journalError) {
    ctx.log('warn', `tick.error could not be journaled: ${journalError?.message ?? journalError}`)
  }
  ctx.log('error', `tick ${t.number ?? '?'} lost the supervisor lock at step ${t.step}: ${message}`)
  return EXIT.INTERNAL
}

/**
 * Halt for an integrity violation (sections 6.1 step 3 and 9.6): create `HALT`, journal
 * `integrity.violation`, open an `integrity` escalation (which notifies), exit 2. Attempts still in
 * flight are recorded `infra`; nothing of them is integrated.
 * @param {object} t the tick
 * @param {{ message: string, paths: string[], violations: object[] }} violation
 * @returns {Promise<number>} exit code 2
 */
async function haltForIntegrity(t, violation) {
  const { ctx } = t
  await killChildrenQuietly(ctx)
  try {
    await abandonLeases(t, { outcome: 'infra', cause: 'gate' })
  } catch (error) {
    if (isRatchetError(error, 'E_LOCK_LOST')) throw error
    ctx.log('warn', `an attempt in flight could not be recorded: ${error?.message ?? error}`)
  }
  const paths = [...new Set(violation.paths)]
  if (violation.restored === true) {
    // Section 9.6: operator files were only put back. What ran before the check counts for nothing (an
    // attempt is infra); the tick ends here and the next one carries on. Nothing halts.
    ctx.journal.append('tick.stopped', { tick: t.number, reason: 'operator-edit', step: t.step, paths, phases: t.phases })
    ctx.log('warn', `tick ${t.number ?? '?'} ended early at step ${t.step}: ${violation.message}`)
    await checkpointQuietly(t, `the tick ended early: ${paths.join(', ')} changed outside ratchet and put back`)
    return EXIT.OK
  }
  const same = (other) => Array.isArray(other) && other.length === paths.length && paths.every((path) => other.includes(path))
  await haltSupervisor(t, {
    reason: `integrity: ${paths.join(', ')}`,
    journal: () => ctx.journal.append('integrity.violation', { paths, violations: violation.violations, step: t.step }),
    duplicate: (open) => open.kind === 'integrity' && isObject(open.context) && same(open.context.paths),
    escalation: {
      kind: 'integrity',
      question: `Files or branches that only ratchet writes were changed outside it: ${paths.join(', ')}. The supervisor has halted. Who changed them, and is the content right?`,
      recommendation: `${integrityRecommendation(paths, { branch: integrationRef(ctx.config), tip: t.state?.integration ?? null })}${violation.hint ? ` ${violation.hint}` : ''}`,
      context: { paths, violations: violation.violations, detail: violation.message, step: t.step, tick: t.number },
    },
  })
  ctx.journal.append('tick.stopped', { tick: t.number, reason: 'integrity', step: t.step, phases: t.phases })
  ctx.log('error', `tick ${t.number ?? '?'} halted at step ${t.step}: ${violation.message}`)
  await checkpointQuietly(t, `the supervisor halted itself: changed outside ratchet: ${paths.join(', ')}`)
  return EXIT.STOPPED
}

/**
 * Leave a tick after an internal error (section 6.1): journal `tick.error { step, message }`, close the
 * attempts still in flight so that no lease looks live, increment `consecutiveCrashes`, and at
 * `CRASH_LIMIT` create `HALT` with a `crash-loop` escalation carrying the message.
 * @param {object} t the tick
 * @param {unknown} error
 * @returns {Promise<number>} exit code 1
 */
async function internalError(t, error) {
  const { ctx } = t
  const message = error?.message ?? String(error)
  ctx.log('error', `tick ${t.number ?? '?'}: internal error at step ${t.step}: ${error?.stack ?? message}`)
  await killChildrenQuietly(ctx)
  const quietly = async (what, work) => {
    try {
      return await work()
    } catch (again) {
      if (isRatchetError(again, 'E_LOCK_LOST')) throw again
      ctx.log('warn', `${what} failed after the internal error: ${again?.message ?? again}`)
      return null
    }
  }
  await quietly('journaling tick.error', () => ctx.journal.append('tick.error', { step: t.step, message, tick: t.number, phases: t.phases }))
  await quietly('recording the attempts in flight', () => abandonLeases(t, { outcome: 'crashed' }))
  const written = await quietly('counting the crash', () => changeState(ctx, t.state, (state) => {
    state.consecutiveCrashes += 1
  }))
  if (written !== null && written.consecutiveCrashes >= CRASH_LIMIT) {
    await quietly('halting after repeated errors', () => haltSupervisor(t, {
      reason: 'crash-loop',
      escalation: {
        kind: 'crash-loop',
        question: `The supervisor failed with an internal error ${written.consecutiveCrashes} ticks in a row and has halted itself. The last error, at step ${t.step}: ${message}`,
        recommendation: 'Read the message and the tick.error entries of the journal. Repair the cause (a broken configuration, a full disk, a bug in ratchet), then run "ratchet unhalt", which also resets the crash counter.',
        context: { consecutiveCrashes: written.consecutiveCrashes, step: t.step, message, tick: t.number },
      },
    }))
  }
  return EXIT.INTERNAL
}

/**
 * Decide how a tick that threw ends, and end it.
 * @param {object} t the tick
 * @param {unknown} thrown
 * @returns {Promise<number>} the exit code
 */
export async function failed(t, thrown) {
  const { ctx } = t
  try {
    if (t.lockLost !== null || isRatchetError(thrown, 'E_LOCK_LOST')) return await lockLost(t, t.lockLost ?? thrown)
    if (thrown instanceof TickStop) return await stopTick(t, thrown)
    let violation = null
    if (isRatchetError(thrown, 'E_INTEGRITY_VIOLATION')) {
      violation = { message: thrown.message, paths: thrown.details?.paths ?? [], violations: thrown.details?.violations ?? [], restored: thrown.details?.restored === true, hint: thrown.details?.hint ?? '' }
    } else {
      // An error that follows from a file changed outside ratchet is a violation, not a crash.
      let check = null
      try {
        check = ctx.integrity.verify()
      } catch (verifyError) {
        ctx.log('warn', `the integrity manifest could not be verified after an error: ${verifyError?.message ?? verifyError}`)
      }
      if (check !== null && !check.ok) {
        violation = { message: `files in the state directory were changed outside ratchet: ${check.paths.join(', ')} (found after: ${thrown?.message ?? thrown})`, paths: check.paths, violations: check.violations }
      }
    }
    if (violation !== null) {
      try {
        return await haltForIntegrity(t, violation)
      } catch (again) {
        if (isRatchetError(again, 'E_LOCK_LOST')) throw again
        return await internalError(t, again)
      }
    }
    return await internalError(t, thrown)
  } catch (again) {
    if (isRatchetError(again, 'E_LOCK_LOST')) {
      try {
        return await lockLost(t, again)
      } catch (last) {
        ctx.log('error', `the tick could not end in good order: ${last?.message ?? last}`)
        return EXIT.INTERNAL
      }
    }
    ctx.log('error', `the tick could not end in good order: ${again?.stack ?? again}`)
    return EXIT.INTERNAL
  }
}
