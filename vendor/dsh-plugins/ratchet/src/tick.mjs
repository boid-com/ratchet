/**
 * The supervisor cycle of DESIGN.md section 6.1: `ratchet tick` runs `runTick` once and exits with the
 * code it returns.
 *
 * One tick, in order: lock, sentinels, integrity, recover, housekeeping, pre-check, baseline, goal
 * check, holds, canary, verification of gated tasks, the dispatch loop, a batched run of the full suite
 * (section 7.10; beside the dispatch loop under the pipeline), audit and plan, close.
 *
 * How a tick ends:
 *
 * | Exit | When |
 * |---|---|
 * | 0 | it ran to Close, was idle, was held by a dispatch hold, or found the lock busy |
 * | 1 | an internal error: `tick.error { step, message }` is journaled, `consecutiveCrashes` grows, and at 3 the supervisor halts itself with a `crash-loop` escalation; or the supervisor lock was lost |
 * | 2 | `HALT` or `PAUSE` was found at the start (`tick.skipped`); `HALT` appeared during the tick; an integrity violation or a crash loop made the supervisor halt itself |
 * | 5 | SIGINT, SIGTERM or SIGHUP (or the caller's abort signal): children are killed, attempts in flight are recorded `aborted`, the lock is released |
 *
 * `runTick` throws only refusals that come before anything is changed (exit 3): `roles.worker` is
 * empty, there is no approved goal, or there is no integration branch.
 *
 * State: the tick keeps one state document in memory and changes it only through
 * `regression.changeState`, which applies every change to `state.json` in one critical section. The
 * file is therefore never older than the copy in memory, and the copy is refreshed from the file at
 * every step that decides something, so a `ratchet resume` or `ratchet unhalt` issued while the tick
 * runs is seen and never overwritten.
 */
import { activityTick, clearActivity, withActivity } from './activity.mjs'
import { auditDue, runAudit } from './auditor.mjs'
import { batchDue, dispatchBaseline } from './batch.mjs'
import { actOnBudgets, budgetsDue } from './budgets.mjs'
import { hasCommand } from './config.mjs'
import { discoveryComplete, loadDiscovery } from './discovery.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { notify, settleMootQuestions } from './escalations.mjs'
import { askForRaces, askToConfirm, flakyDue, flakyOn, flakyPending, settleFlaky } from './flaky.mjs'
import { exists, isFile, readTextIfExists, removeFile } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { RECORD_KINDS, evaluateConditions, hasHold, holdsActive, refreshHolds } from './holds.mjs'
import { checkInvariant, faultPoint } from './integrate.mjs'
import { startDueJobs } from './jobs.mjs'
import { dispatchCandidates, integrationRef, loadTasks, orderTasks } from './ledger.mjs'
import { acquireLock, waitForLock } from './lock.mjs'
import { managerDue, runManager } from './manager.mjs'
import { checkMission, missionEnabled, missionHash } from './mission.mjs'
import { addNote } from './notes.mjs'
import { pauseExpired, readPause } from './pause.mjs'
import { planDue, runPlan, runSplit, splitsDue } from './planner.mjs'
import { changeState, runStep } from './regression.mjs'
import { inboxTurns, pruneRequests } from './requests.mjs'
import { countActiveTick, countWords, noteFailedRun, requirementAuditDue, runRequirementAudit } from './requirement-audit.mjs'
import { completeTable } from './requirement-auditor.mjs'
import { checkReviewsDue, reviewCheck } from './sizer.mjs'
import { loadState } from './state.mjs'
import { runSteward, stewardDue } from './steward.mjs'
import { runTestFix, testFixesDue } from './testfix.mjs'
import { guard, mayStart, sentinelOf, syncState } from './tick-control.mjs'
import { batchStep, besideDispatch, dispatch } from './tick-dispatch.mjs'
import { housekeeping } from './tick-housekeeping.mjs'
import { drainMeanwhile, drainRequests, enterStep, inboxInUse, stepFault } from './tick-inbox.mjs'
import { failed, recover, repairEscalations, verifyState } from './tick-recovery.mjs'
import {
  checkpointQuietly, metricsFor, noticeStall, reportHalt, sentinelExplained, skipReport,
  writeCheckpoint,
} from './tick-report.mjs'
import { canaryDue, runCanary, verifyGated } from './verifier.mjs'

export { sentinelOf, windowAllows } from './tick-control.mjs'
export { budgetFits, failingLast } from './tick-dispatch.mjs'
export { EVIDENCE_KEPT_FOR, housekeeping, parseWipRef } from './tick-housekeeping.mjs'
export { CRASH_LIMIT } from './tick-recovery.mjs'
export { checkpointText, ledgerCounts, sentinelExplained, stalledSince, stalledWhile } from './tick-report.mjs'

/** Seconds a tick waits for a CLI command (not another tick) that holds the lock, before it gives up. */
export const TICK_CLI_WAIT_SECONDS = 120

/** The signals that interrupt a tick (section 6.1, "Signals"). */
export const TICK_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP'])

/** Holds the tick itself can clear by measuring or probing again; they do not make a due plan wait for ever. */
const SELF_CLEARING_HOLDS = Object.freeze(['baseline', 'infra'])

/**
 * What a paused cycle looks at again: the conditions a person changes while the run is paused (FLOW.md F25.1),
 * and the pause's own notice (F25.2).
 */
const PAUSED_KINDS = Object.freeze([...RECORD_KINDS, 'paused-long'])

/**
 * What an idle cycle may set (FLOW.md F25.4): it clears every condition that is gone, and sets only these, each
 * often the reason the cycle is idle (RR-9: a planner that cannot add work, a budget spent for the day).
 */
const IDLE_SETTABLE = Object.freeze(['dispatch-skipped', 'planning', 'frontier-budget'])

/**
 * Whether a goal check is due (section 6.1 step 6): `goal.doneCmd` is set, `goalMet` is null, and the
 * integration tip differs from `goalCheckedCommit`.
 * @param {object} ctx
 * @param {object} state
 * @returns {boolean}
 */
function goalCheckDue(ctx, state) {
  const enabled = hasCommand(ctx.config.goal.doneCmd) || missionEnabled(ctx) || Boolean(loadDiscovery(ctx)?.approved)
  const horizon = ctx.config.mission.minimumHours * 3600000
  const horizonReached = state.goalSatisfied && horizon > 0
    && ctx.clock.now().getTime() - Date.parse(state.missionStartedAt) >= horizon
  const policyChanged = missionEnabled(ctx) && state.missionEvidence?.policyHash !== missionHash(ctx.config)
  return enabled && state.goalMet === null && state.integration !== null
    && (state.integration !== state.goalCheckedCommit || horizonReached || policyChanged)
}

/**
 * Tick step 6: what is due. Reads only; starts no runner and no configured command.
 *
 * A plan counts as due also when only a hold the tick itself can clear (`baseline`, `infra`) or a hold
 * whose condition is gone stands in its way, so that such a hold cannot keep the planner from ever
 * running on a project without eligible tasks.
 *
 * @param {object} t the tick
 * @param {readonly object[]} tasks
 * @returns {Promise<{ due: string[], conditions: { kind: string, reason: string }[] | null }>} `due` holds
 *   any of `eligible`, `gated`, `audit`, `plan`, `testfix`, `goal`, `batch` (a batched run of the full suite,
 *   section 7.10), `steward`, `budget` and `flaky` (FLOW.md F8); `conditions`: the holds whose condition holds
 *   now, when they were looked at
 */
async function whatIsDue(t, tasks) {
  const { ctx, state } = t
  const due = []
  if (dispatchCandidates(tasks, ctx).length > 0) due.push('eligible')
  if (tasks.some((task) => task.status === 'gated')) due.push('gated')
  if (auditDue(ctx, { state })) due.push('audit')
  if (managerDue(ctx, state)) due.push('manager')
  const planning = ctx.config.plan.auto && ctx.config.roles.planner !== null
  const recorded = state.holds.length > 0 || (state.notices ?? []).length > 0
  // FLOW.md F25.4: ready tasks of which none can start may be what makes this cycle idle; the notice says why.
  const stuck = !due.includes('eligible') && tasks.some((task) => task.status === 'ready')
  const evaluated = recorded || planning || stuck ? await evaluateConditions(ctx, { state, tasks }) : null
  const conditions = evaluated === null ? null : evaluated.holds
  const standing = (conditions ?? []).filter((hold) => !SELF_CLEARING_HOLDS.includes(hold.kind))
  if (planDue(ctx, { state: { ...state, holds: standing }, tasks })) due.push('plan')
  if (checkReviewsDue(ctx, tasks).length > 0 || (await testFixesDue(ctx, tasks, { state })).length > 0) due.push('testfix')
  if (goalCheckDue(ctx, state)) due.push('goal')
  if (batchDue(ctx, { state })) due.push('batch')
  // QUALITY.md Q6: the steward has findings to look at on a new integration tip.
  if (stewardDue(ctx, { state, tasks })) due.push('steward')
  // FLOW.md F8: a budget run to act on; a flaky record to ask a person about, to ask a race for, or to close.
  if (budgetsDue(ctx)) due.push('budget')
  if (flakyOn(ctx.config) && flakyPending(ctx, tasks)) due.push('flaky')
  return { due, conditions, notices: evaluated === null ? null : evaluated.notices }
}

/**
 * FLOW.md F25.2: a pause given a time limit (`pause --for`) ends at the first cycle after it. The cycle removes
 * `PAUSE`, journals the resume as ratchet's (`human.action { action: "resume", by: "ratchet", reason:
 * "pause-expired", pause }`), leaves a note for the operator, notifies (`pause.expired`) and runs as any cycle.
 * Unlike `ratchet resume` it clears no counter and no retry cap: nobody has looked at the run. A pause without a
 * time limit never ends here, and none does while `HALT` stands.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
async function endExpiredPause(t) {
  const { ctx } = t
  if (exists(ctx.paths.halt())) return
  const file = ctx.paths.pause()
  const text = readTextIfExists(file)
  const pause = readPause(ctx)
  if (!pauseExpired(pause, ctx.clock.now().getTime())) return
  // A pause a person changed a moment ago ("pause --for" again) is theirs, not this one.
  if (readTextIfExists(file) !== text || !removeFile(file)) return
  const words = `the pause by ${pause.by ?? 'someone ratchet has no name for'} since ${pause.at ?? 'an unknown time'} (${pause.reason ?? 'no reason given'}) reached its time limit at ${pause.until}`
  ctx.journal.append('human.action', { action: 'resume', by: 'ratchet', reason: 'pause-expired', pause })
  ctx.log('info', `PAUSE removed: ${words}`)
  t.events.push(`resumed by itself: ${words}`)
  try {
    addNote(ctx, { from: 'ratchet', text: `Ratchet resumed by itself: ${words}. Work starts again. The no-progress counter and the role retry caps are as they were; "ratchet resume" is the command that clears them.` })
  } catch (error) {
    ctx.log('warn', `the note about the ended pause could not be written: ${error?.message ?? error}`)
  }
  await notify(ctx, { event: 'pause.expired', message: `ratchet resumed by itself: ${words}.`, signal: t.interrupt.signal })
}

/**
 * FLOW.md F25.1: a paused cycle starts nothing, but a person goes on answering questions and reviewing work
 * meanwhile. It looks again at the holds and notices read from those records alone (`RECORD_KINDS`), and
 * records only what changed (`hold.cleared`, `notice.cleared`, a count reworded). Every other hold and notice is
 * kept as the last running cycle recorded it. A paused cycle that cannot look leaves the records as they are.
 * @param {object} t the tick
 * @returns {Promise<boolean>} whether a hold or a notice changed
 */
async function refreshPaused(t) {
  const { ctx } = t
  try {
    if (t.state === null) {
      t.state = loadState(ctx)
      t.number ??= t.state.tick
    }
    const refreshed = await refreshHolds(ctx, { state: t.state, only: PAUSED_KINDS, signal: t.interrupt.signal })
    const changes = [
      ...[...refreshed.cleared, ...refreshed.noticesCleared].map((kind) => `${kind} cleared`),
      ...[...refreshed.set, ...refreshed.noticesSet].map((kind) => `${kind} set`),
    ]
    if (changes.length > 0) t.events.push(`while paused: ${changes.join(', ')}`)
    return refreshed.changed
  } catch (error) {
    if (isRatchetError(error, 'E_LOCK_LOST')) throw error
    ctx.log('warn', `a paused cycle could not look at its holds and notices again: ${error?.message ?? error}`)
    return false
  }
}

/**
 * Tick step 2 when a sentinel exists: journal `tick.skipped`, and run `notify.cmd` once for a sentinel
 * that no journaled event explains, and again each period a halt lasts (FLOW.md F17.4).
 * @param {object} t the tick
 * @param {'halt' | 'pause'} sentinel
 * @param {{ repeat?: boolean }} [report] from `skipReport`
 * @returns {Promise<number>} exit code 2
 */
async function skip(t, sentinel, { repeat = false } = {}) {
  const { ctx } = t
  ctx.journal.append('tick.skipped', { reason: sentinel, tick: t.number, ...(repeat ? { repeat: true } : {}) })
  // FLOW.md F1.3: a queued command is applied as it would have run after this cycle (a stoppable one is
  // refused); FLOW.md F17.4: not while a halt stands, since none of them can end it.
  if (sentinel !== 'halt') await drainRequests(t, 'end')
  if (sentinel === 'pause') await refreshPaused(t)
  if (!sentinelExplained(ctx, sentinel)) {
    const name = sentinel === 'halt' ? 'HALT' : 'PAUSE'
    // Journaled first, so the next skipped tick finds the sentinel reported and does not notify again.
    ctx.journal.append('sentinel.unexplained', { sentinel: name })
    await notify(ctx, {
      event: 'sentinel.unexplained',
      message: `the sentinel file ${name} exists in the ratchet state directory, but no "ratchet ${sentinel === 'halt' ? 'halt' : 'pause'}" is on record; the supervisor does nothing until it is removed (ratchet ${sentinel === 'halt' ? 'unhalt' : 'resume'})`,
      signal: t.interrupt.signal,
    })
  }
  await checkpointQuietly(t, `the tick was skipped: ${sentinel === 'halt' ? 'HALT' : 'PAUSE'} exists`)
  return EXIT.STOPPED
}

/**
 * Tick step 6 when nothing is due: journal `tick.idle`, write the checkpoint, and leave. A recorded hold
 * whose condition is gone is cleared on the way (that runs no command).
 * @param {object} t the tick
 * @param {readonly object[]} tasks
 * @param {{ kind: string }[] | null} conditions from `whatIsDue`
 * @returns {Promise<number>} exit code 0
 */
async function idle(t, tasks, conditions, notices = null) {
  const { ctx, state } = t
  await drainRequests(t, 'end')
  ctx.journal.append('tick.idle', { tick: t.number })
  if (ctx.config.notify.stallMinutes > 0) await noticeStall(t, tasks)
  if (conditions !== null) {
    // Only clearing is recorded on an idle tick: setting a hold or a notice notifies, and an idle tick
    // starts no command. The exceptions are the notices that are often why the tick is idle, so that no
    // running tick would ever set them (IDLE_SETTABLE): ready tasks that will not start as they stand
    // (FLOW.md F25.4), planning that cannot add work and a spent budget (RR-9).
    const gone = (recordedList, wantedList) => recordedList.some((entry) => !wantedList.some((wanted) => wanted.kind === entry.kind))
    const settableChanged = IDLE_SETTABLE.some((kind) => {
      const now = (notices ?? []).find((notice) => notice.kind === kind)
      const before = (state.notices ?? []).find((notice) => notice.kind === kind)
      return now !== undefined && now.reason !== before?.reason
    })
    if (gone(state.holds, conditions) || gone(state.notices ?? [], notices ?? []) || settableChanged) await refreshHolds(ctx, { state, tasks, settable: IDLE_SETTABLE, signal: t.signal })
  }
  // A cycle that ends in good order breaks a series of crashes, as a tick that reaches Close does.
  if (state.consecutiveCrashes !== 0) {
    changeState(ctx, state, (stored) => {
      stored.consecutiveCrashes = 0
    })
  }
  await writeCheckpoint(t, { idle: true })
  ctx.lock.release()
  return EXIT.OK
}

/**
 * Tick step 8: run `goal.doneCmd` in a scratch repository of integration after setup, and record
 * `goalCheckedCommit`. On `pass`: `goalMet` and `goal.met`; the hold `goal-met` follows at step 9, and
 * setting it notifies.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
async function goalCheck(t) {
  const { ctx, state } = t
  if (!goalCheckDue(ctx, state)) return
  const tip = state.integration
  const { doneCmd, timeoutSec } = ctx.config.goal
  let result
  try {
    if (!discoveryComplete(ctx)) {
      result = { state: 'fail', detail: 'client element reviews are incomplete', aborted: false }
    } else result = await ctx.git.withScratch({ commit: tip, dir: ctx.paths.scratch({ purpose: 'goal' }) }, async (cwd) => {
      const setup = await runSetup(ctx, { cwd, signal: t.signal })
      if (setup.state !== 'skipped' && setup.state !== 'pass') return { state: 'undetermined', detail: `project.setup did not pass: ${setup.detail}`, aborted: setup.aborted === true }
      if (missionEnabled(ctx)) {
        const proof = await checkMission(ctx, { cwd, commit: tip, state, signal: t.signal })
        if (!proof.passed) return { state: 'fail', detail: 'required mission evidence is missing or failed', aborted: t.signal?.aborted === true }
        if (!hasCommand(doneCmd)) return { state: 'pass', detail: 'all required behaviors passed', aborted: false }
      }
      if (!hasCommand(doneCmd) && loadDiscovery(ctx)?.approved) return { state: 'pass', detail: 'all required client reviews and declared checks passed', aborted: false }
      const run = await runStep(ctx, { cmd: doneCmd, timeoutSec, cwd, signal: t.signal })
      return { state: run.state, detail: run.detail, aborted: run.aborted === true }
    })
  } catch (error) {
    // A scratch repository that cannot be made is a check that could not be run: undetermined, never a pass.
    if (!isRatchetError(error, 'E_GIT')) throw error
    result = { state: 'undetermined', detail: error.message, aborted: false }
  }
  guard(t)
  // A check the supervisor itself cut short says nothing about the commit.
  if (result.aborted) return
  const horizon = ctx.config.mission.minimumHours * 3600000
  const durationMet = !horizon || ctx.clock.now().getTime() - Date.parse(state.missionStartedAt ?? ctx.clock.iso()) >= horizon
  const met = result.state === 'pass' && durationMet
  const at = ctx.clock.iso()
  changeState(ctx, state, (stored) => {
    stored.goalCheckedCommit = tip
    stored.goalSatisfied = result.state === 'pass' ? { at, commit: tip } : null
    if (met) stored.goalMet = { at, commit: tip }
  })
  ctx.journal.append('goal.check', { commit: tip, state: result.state, detail: result.detail })
  if (met) ctx.journal.append('goal.met', { commit: tip })
  t.events.push(`goal check on ${tip}: ${result.state}${met ? ' (the goal is met)' : ''}`)
}

/**
 * Tick step 14: Close. Write `CHECKPOINT.md`, `state.json` and `tick.end`; verify the manifest and the
 * invariant of section 7.5; release the lock.
 * @param {object} t the tick
 * @returns {Promise<number>} exit code 0
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` when the manifest or the invariant does not hold
 */
async function close(t) {
  const { ctx, state } = t
  // FLOW.md F1.3: what was queued and is still open is applied now, the deferred requests included.
  await drainRequests(t, 'end')
  guard(t)
  if (inboxInUse(ctx)) pruneRequests(ctx)
  faultPoint(ctx, 'before-close')
  syncState(ctx, state)
  changeState(ctx, state, (stored) => {
    stored.activeTicksSinceAudit += 1
    stored.consecutiveCrashes = 0
  })
  // FLOW.md F4.5: a cycle that started a try counts toward requirementAudit.everyTicks (only when that is set).
  countActiveTick(ctx, state, t.started)
  // The tip may have moved in this cycle: a job it makes due starts now, not a cycle later (FLOW.md F9).
  await startDueJobs(ctx, state)
  await writeCheckpoint(t, { idle: false })
  ctx.journal.append('tick.end', { tick: t.number, attempts: t.started, paused: t.paused, holds: state.holds.map((hold) => hold.kind), phases: t.phases })
  if (ctx.config.notify.stallMinutes > 0) await noticeStall(t, loadTasks(ctx))

  const sealed = ctx.integrity.verify()
  if (!sealed.ok) {
    throw new RatchetError('E_INTEGRITY_VIOLATION', `files in the state directory were changed outside ratchet (found at Close): ${sealed.paths.join(', ')}`, { paths: sealed.paths, violations: sealed.violations })
  }
  const invariant = await checkInvariant(ctx)
  if (!invariant.ok) {
    const violations = invariant.violations.map((violation) => ({ path: `tasks/${violation.taskId}.json`, reason: violation.problem }))
    throw new RatchetError(
      'E_INTEGRITY_VIOLATION',
      `accepted work is not what its receipt vouches for: ${invariant.violations.map((violation) => `${violation.taskId}: ${violation.problem}`).join('; ')}`,
      { paths: violations.map((violation) => violation.path), violations },
    )
  }
  ctx.lock.release()
  return EXIT.OK
}

/**
 * Run the locked cycle in order. Each phase owns its stop checks and records the step
 * for crash recovery. Only a cycle that actually starts reaches the closing phase.
 * @param {object} t the tick
 * @returns {Promise<number>} the exit code
 */
async function locked(t) {
  const stopped = await startCycle(t)
  if (stopped !== null) return stopped
  if (await recoverAndMaintain(t)) return EXIT.STOPPED

  // Step 6: pre-check.
  await enterStep(t, 'pre-check')
  const { ctx, state } = t
  const staleMission = missionEnabled(ctx) && (
    state.missionEvidence?.policyHash !== missionHash(ctx.config)
    || (state.goalMet && state.goalMet.commit !== state.integration)
  )
  if (staleMission || (state.goalMet && !discoveryComplete(ctx))) {
    changeState(ctx, state, (s) => { s.goalMet = null; s.goalCheckedCommit = null })
  }
  const tasks = loadTasks(ctx)
  const { due, conditions, notices } = await whatIsDue(t, tasks)
  guard(t)
  if (due.length === 0) return idle(t, tasks, conditions, notices)

  const current = await refreshReadiness(t, tasks)
  await verifyWaiting(t, current)
  await dispatchAndTest(t)
  const audit = await auditWork(t)
  await repairAndSplit(t)
  await planNext(t, audit)
  await runMaintenance(t)

  // Step 14: close.
  t.step = 'close'
  await stepFault(t, 'close')
  return close(t)
}

/** Steps 1–2. A quiet sentinel can stop the cycle before the counter advances. */
async function startCycle(t) {
  const { ctx } = t
  t.startedMono = ctx.clock.mono()
  t.restartSteps('lock')
  await stepFault(t, 'lock')
  // FLOW.md F25.2: a pause whose time is up ends before the sentinels are read; the cycle then runs as any.
  await endExpiredPause(t)
  const sentinel = sentinelOf(ctx)
  // FLOW.md F17.4: a halted or paused supervisor does not spin; between its reports it only applies the
  // commands queued for it.
  // FLOW.md F17.1 (a): with limits.onOutsideEdit "restore", the records edited outside are put back before
  // anything reads or writes them, so the state the refs are judged against is the sealed one.
  if (sentinel === null && ctx.config.limits.onOutsideEdit === 'restore') ctx.integrity.verify()
  // FLOW.md F19: a halted cycle applies a queued "ratchet restore" all the same (it ends no halt), and only
  // that; a power-off between the queueing and the next cycle does not lose it.
  if (sentinel === 'halt') await drainRequests(t, 'halted')
  const report = sentinel === null ? null : skipReport(ctx, sentinel)
  if (report?.quiet || (report?.repeat && sentinel === 'halt')) {
    // While a halt stands nothing is applied: no queued command can end it (FLOW.md F17.4). A pause applies
    // them, as before, and looks again at what a person may have changed meanwhile (F25.1); only a change is
    // recorded, with the checkpoint that shows it.
    if (sentinel === 'halt' && !report.quiet) await reportHalt(ctx, t.interrupt.signal)
    if (sentinel === 'pause') {
      await drainRequests(t, 'end')
      if (await refreshPaused(t)) await checkpointQuietly(t, 'the tick was skipped: PAUSE exists')
    }
    return EXIT.STOPPED
  }
  try {
    t.state = loadState(ctx)
    changeState(ctx, t.state, (state) => {
      state.tick += 1
      state.missionStartedAt ??= ctx.clock.iso()
    })
    t.number = t.state.tick
  } catch (error) {
    // A halted or paused supervisor does nothing else, whatever became of the state file meanwhile.
    if (sentinel === null || isRatchetError(error, 'E_LOCK_LOST')) throw error
    ctx.log('warn', `the tick number could not be recorded: ${error.message}`)
  }
  ctx.journal.append('tick.start', { tick: t.number })
  activityTick(ctx, t.number)

  // Step 2: sentinels.
  t.step = 'sentinels'
  await stepFault(t, 'sentinels')
  if (sentinel !== null) return skip(t, sentinel, report)
  const everyMs = Math.max(50, ctx.config.monitor.pollSeconds * 1000)
  t.watch = setInterval(() => {
    if (exists(ctx.paths.halt())) t.halt.abort()
  }, everyMs)
  t.watch.unref()
  return null
}

/** Steps 3–5. Return true when recovery has stopped the cycle. */
async function recoverAndMaintain(t) {
  const { ctx } = t
  // Step 3: integrity.
  t.step = 'integrity'
  await stepFault(t, 'integrity')
  await verifyState(t)
  guard(t)

  // Step 4: recover.
  t.step = 'recover'
  await stepFault(t, 'recover')
  if (await recover(t)) return true
  await repairEscalations(t)
  // RR-30: a question about the fate of a task that is already final (one asked just after the task was
  // withdrawn, or left open by an older ratchet) has nothing left to decide.
  const moot = settleMootQuestions(ctx)
  if (moot.length > 0) t.events.push(`closed ${moot.join(', ')}: their tasks were already withdrawn or done`)
  guard(t)

  // Step 5: housekeeping.
  t.step = 'housekeeping'
  await stepFault(t, 'housekeeping')
  const swept = await housekeeping(ctx, { state: t.state, signal: t.signal })
  if (swept.merged.length > 0) t.events.push(`marked as merged (reachable from ${ctx.config.mainBranch}): ${swept.merged.join(', ')}`)
  if (swept.blocked.length > 0) t.events.push(`blocked, a dependency was rejected or withdrawn: ${swept.blocked.join(', ')}`)
  guard(t)

  // Hourly manager also runs while ordinary work is held, but never through user sentinels.
  if (mayStart(t) && managerDue(ctx, t.state)) await runManager(ctx, { state: t.state, signal: t.signal })
  guard(t)

  // FLOW.md F9: start the standing jobs that are due. They run outside this cycle, in their own sessions.
  if (mayStart(t)) await startDueJobs(ctx, t.state)
  guard(t)
  return false
}

/** Steps 7–9. Holds and later checks need a fresh ledger after queued commands run. */
async function refreshReadiness(t, tasks) {
  const { ctx, state } = t
  // Step 7: baseline.
  await enterStep(t, 'baseline')
  let baseline = null
  if (state.integration !== null && (dispatchCandidates(tasks, ctx).length > 0 || hasHold(state, 'baseline'))) {
    baseline = await dispatchBaseline(ctx, { commit: state.integration, state, remeasure: 'unacceptable', signal: t.signal })
    guard(t)
    if (baseline.configured && !baseline.acceptable) t.events.push(`the regression baseline of ${state.integration} is ${baseline.entry?.state ?? 'unusable'}: no attempt starts`)
  }

  // Step 8: goal check.
  await enterStep(t, 'goal-check')
  if (goalCheckDue(ctx, state)) await withActivity(ctx, { kind: 'goal-check', detail: 'checking whether the whole goal is met' }, () => goalCheck(t))
  else await goalCheck(t)

  // Step 9: holds.
  await enterStep(t, 'holds')
  syncState(ctx, state)
  tasks = loadTasks(ctx)
  const holds = await refreshHolds(ctx, { state, tasks, baseline, probe: true, signal: t.signal })
  guard(t)
  if (holds.active) t.events.push(`dispatch is held: ${holds.holds.map((hold) => hold.kind).join(', ')}`)
  return tasks
}

/** Steps 10–11. Leave each gated task in flight until its review and inbox drain finish. */
async function verifyWaiting(t, tasks) {
  const { ctx, state } = t
  // Step 10: canary.
  await enterStep(t, 'canary')
  if (mayStart(t)) {
    const dispatching = !holdsActive(state) && dispatchCandidates(tasks, ctx).length > 0
    if (canaryDue(ctx, { state, tasks, dispatching })) {
      const canary = await withActivity(ctx, { kind: 'canary', runner: ctx.config.roles.verifier, detail: 'testing the reviewer on a known mistake' }, () => runCanary(ctx, { state, signal: t.signal }))
      guard(t)
      t.events.push(`canary: ${canary.detail}`)
    }
  }

  // Step 11: verification of gated tasks.
  await enterStep(t, 'verify')
  for (const gated of orderTasks(tasks.filter((task) => task.status === 'gated'))) {
    if (!mayStart(t)) break
    // FLOW.md F1.3: while the reviewer works, queued commands are applied; a command on this task waits.
    t.inFlight = new Set([gated.id])
    const stopVerifyDrains = drainMeanwhile(t, 'boundary')
    let verified
    try {
      verified = await withActivity(ctx, { kind: 'verify', taskId: gated.id, runner: ctx.config.roles.verifier, detail: gated.title }, () => verifyGated(ctx, { taskId: gated.id, state, signal: t.signal }))
    } finally {
      await stopVerifyDrains()
      t.inFlight = new Set()
    }
    guard(t)
    t.events.push(`late verification of ${gated.id}: ${verified.action}`)
    await refreshHolds(ctx, { state, signal: t.signal })
    guard(t)
    await drainRequests(t, 'boundary')
  }
}

/** Step 12. The batched suite overlaps work only when pipelining is enabled. */
async function dispatchAndTest(t) {
  const { ctx } = t
  await enterStep(t, 'dispatch')
  const stopDraining = drainMeanwhile(t, 'dispatch')
  try {
    if (ctx.config.parallel.pipeline === true) {
      await besideDispatch(t)
    } else {
      await dispatch(t)
      await stopDraining()
      await enterStep(t, 'batch')
      await batchStep(t, t.signal)
    }
  } finally {
    await stopDraining()
  }
}

/** Step 13. Audit findings can ask the planner for another pass on this cycle. */
async function auditWork(t) {
  const { ctx, state } = t
  await enterStep(t, 'audit')
  syncState(ctx, state)
  let planRequested = false
  let findings = null
  if (auditDue(ctx, { state }) && mayStart(t)) {
    const tasks = loadTasks(ctx)
    const audit = await withActivity(ctx, { kind: 'audit', runner: ctx.config.roles.auditor, detail: 'reviewing the whole project against the goal' }, async () => runAudit(ctx, { state, tasks, metrics: await metricsFor(t, tasks), signal: t.signal }))
    guard(t)
    planRequested = audit.planDue === true
    // Section 7.6: a critical finding is planning input under audit.onCritical "replan".
    findings = audit.replan ?? null
    t.events.push(`audit${audit.n === null ? '' : ` ${audit.n}`}: ${audit.result}`)
  }
  // FLOW.md F4: the requirement audit, when its schedule says so, in a cycle that does other work (it never
  // makes a cycle busy by itself). It holds nothing: a run that fails is logged and the cycle goes on.
  const tasks = loadTasks(ctx)
  if (requirementAuditDue(ctx, { state, tasks }) && mayStart(t)) {
    try {
      const audited = await withActivity(ctx, { kind: 'audit', runner: ctx.config.requirementAudit.auditor ? ctx.config.roles.auditor : null, detail: 'auditing the requirements against their proofs' }, () => runRequirementAudit(ctx, {
        trigger: 'schedule', state, tasks, auditor: (input) => completeTable(ctx, input), signal: t.signal,
      }))
      if (audited.ran) t.events.push(`requirement audit ${audited.run.n}: ${countWords(audited.run.counts)}`)
    } catch (error) {
      if (isRatchetError(error, 'E_INTEGRITY_VIOLATION') || isRatchetError(error, 'E_LOCK_LOST') || isRatchetError(error, 'E_ABORTED')) throw error
      noteFailedRun(ctx, { state, tasks: loadTasks(ctx) })
      ctx.log('warn', `the requirement audit failed and was skipped: ${error?.message ?? error}`)
      t.events.push(`requirement audit failed: ${String(error?.message ?? error).slice(0, 200)}`)
    }
    guard(t)
  }
  return { planRequested, findings }
}

/** Repair broken checks and split oversized work before asking for new work. */
async function repairAndSplit(t) {
  const { ctx, state } = t
  // Section 7.9: repeated failures and concrete blocked-check reports can trigger a check review.
  // Confirmed broken checks get a test fix before splits and general planning.
  await enterStep(t, 'testfix')
  for (const suspect of checkReviewsDue(ctx, loadTasks(ctx))) {
    if (!mayStart(t)) break
    const reviewed = await withActivity(ctx, { kind: 'sizing', taskId: suspect.id, runner: ctx.config.roles.planner, detail: `checking the test of ${suspect.title}` }, () => reviewCheck(ctx, { task: suspect, state, signal: t.signal }))
    guard(t)
    t.events.push(`check review of ${suspect.id}: ${reviewed.verdict}${reviewed.checkBroken ? ` (${reviewed.detail})` : ''}`)
    if (reviewed.aborted) break
  }
  for (const broken of await testFixesDue(ctx, loadTasks(ctx), { state })) {
    if (!mayStart(t)) break
    const fixed = await withActivity(ctx, { kind: 'plan', taskId: broken.id, runner: ctx.config.roles.planner, detail: `fixing the test of ${broken.title}` }, () => runTestFix(ctx, { taskId: broken.id, state, signal: t.signal }))
    guard(t)
    if (fixed.result !== 'not-due') t.events.push(`test fix of ${broken.id}: ${fixed.result}${fixed.detail ? ` (${fixed.detail})` : ''}`)
    if (fixed.aborted) break
  }
  // Section 7.8: tasks that did not fit in one attempt are split before any other planning.
  await enterStep(t, 'split')
  for (const blocked of splitsDue(ctx, loadTasks(ctx), state)) {
    if (!mayStart(t)) break
    const split = await withActivity(ctx, { kind: 'split', taskId: blocked.id, runner: ctx.config.roles.planner, detail: blocked.title }, () => runSplit(ctx, { taskId: blocked.id, state, signal: t.signal }))
    guard(t)
    t.events.push(`split of ${blocked.id}: ${split.result}${split.admitted > 0 ? `, ${split.admitted} admitted (${split.deps.join(', ')})` : ''}`)
    if (split.aborted) break
  }
}

/** A replan requested by the audit is distinct from routine queue refill. */
async function planNext(t, { planRequested, findings }) {
  const { ctx, state } = t
  await enterStep(t, 'plan')
  const queue = loadTasks(ctx)
  if (!planDue(ctx, { state, tasks: queue, requested: planRequested }) || !mayStart(t)) return

  const planOnce = async (tasks) => {
    const plan = await withActivity(ctx, { kind: 'plan', runner: ctx.config.roles.planner, detail: 'planning the next tasks' }, () => runPlan(ctx, { state, tasks, signal: t.signal, findings, refill: !planRequested }))
    guard(t)
    t.events.push(`plan${plan.n === null ? '' : ` ${plan.n}`}: ${plan.result}${plan.admitted > 0 ? `, ${plan.admitted} admitted` : ''}`)
    return plan
  }
  const first = await planOnce(queue)
  // Finishing interrupted admissions consumes the first call. An audit's request still needs a fresh plan.
  const resumed = first.ran === false && first.n === null && ['admitted', 'none-admitted'].includes(first.result)
  if (resumed && planRequested && mayStart(t)) await planOnce(loadTasks(ctx))
}

/** Apply automatic upkeep only after the planner has updated the ledger. */
async function runMaintenance(t) {
  const { ctx, state } = t
  // QUALITY.md Q6: the steward turns the findings on the integration tip into maintenance tasks. It
  // starts no agent; the commands it runs (health sensors, a protection measurement) are the supervisor's.
  await enterStep(t, 'steward')
  syncState(ctx, state)
  const tasks = loadTasks(ctx)
  if (stewardDue(ctx, { state, tasks }) && mayStart(t)) {
    const steward = await runSteward(ctx, { state, tasks, signal: t.signal })
    guard(t)
    if (steward.ran) t.events.push(`steward: ${steward.minted.length} maintenance task${steward.minted.length === 1 ? '' : 's'} made${steward.skipped.length > 0 ? `, ${steward.skipped.length} findings left` : ''}`)
  }

  // FLOW.md F8.5: the budgets' runs the cycle has not acted on: their results, and a task for a measurement
  // over its bound `budgets.overRuns` times in a row.
  if ((ctx.config.project.budgets ?? []).length > 0 && mayStart(t)) {
    const budgets = await actOnBudgets(ctx, { tasks: loadTasks(ctx), signal: t.signal })
    guard(t)
    for (const asked of budgets.tasks) t.events.push(`budget ${asked.budget} ${asked.measurement}: ${asked.taskId === null ? 'a task was refused' : `task ${asked.taskId}`}`)
  }
  // FLOW.md F8.3: a flaky record whose task was accepted closes; one at its `flaky.taskAt`-th occurrence asks
  // for its race to be found (a task through the contract gate, or an escalation). Off: nothing runs.
  if (flakyOn(ctx.config)) {
    const tasks = loadTasks(ctx)
    settleFlaky(ctx, tasks)
    for (const ask of await askToConfirm(ctx, { tasks, signal: t.signal })) t.events.push(`flaky ${ask.id}: asked to confirm, escalation ${ask.escalation}`)
    guard(t)
    if (flakyDue(ctx).length > 0 && mayStart(t)) {
      const asked = await askForRaces(ctx, { tasks, signal: t.signal })
      guard(t)
      for (const ask of asked) t.events.push(`flaky ${ask.id}: ${ask.taskId === null ? `escalation ${ask.escalation}` : `task ${ask.taskId}`}`)
    }
  }
}

/**
 * The refusals that come before anything is changed (section 11, exit 3).
 * @param {object} ctx
 * @returns {Promise<void>}
 * @throws {RatchetError} `E_PRECONDITION_NO_WORKER`, `E_PRECONDITION_NO_GOAL`, `E_PRECONDITION_NO_INTEGRATION`
 */
async function preflight(ctx) {
  if (ctx.config.roles.worker.length === 0) {
    throw new RatchetError('E_PRECONDITION_NO_WORKER', 'roles.worker is empty: name at least one worker runner in config.json (roles.worker) before running a tick', {})
  }
  if (!isFile(ctx.paths.goalLock())) {
    throw new RatchetError('E_PRECONDITION_NO_GOAL', 'there is no approved goal (goal.lock.json is missing): write GOAL.md and run "ratchet goal approve"', {})
  }
  // Only a project that never had an integration branch is refused here (SPEC-ISSUES E1-17). Once the
  // state records a tip, a missing branch is a ref that differs from `state.integration`: the ref check
  // of step 3 halts for it, with the journal entry, the escalation and the notification of section 6.1.
  if ((await ctx.git.resolveRef(integrationRef(ctx.config))) === null && recordedTip(ctx) === null) {
    throw new RatchetError('E_PRECONDITION_NO_INTEGRATION', `the integration branch ${ctx.config.integrationBranch} does not exist; run "ratchet init"`, { branch: ctx.config.integrationBranch })
  }
}

/**
 * The integration tip `state.json` records, for the refusal before the lock.
 * @param {object} ctx
 * @returns {string | null | undefined} undefined when `state.json` cannot be read (step 3 reports that)
 */
function recordedTip(ctx) {
  try {
    return loadState(ctx).integration
  } catch (error) {
    if (!isRatchetError(error, 'E_STATE_INVALID')) throw error
    return undefined
  }
}

/**
 * Make `t.step` a clock (FLOW.md F2): setting it ends the step it named and starts the next, and the time each
 * step took is kept in `t.phases` (milliseconds, summed when a step is entered again). The steps are the ones
 * the cycle already names for its journal events and its log.
 * @param {object} t the tick
 * @param {string} first the step the cycle starts in
 * @returns {void}
 */
function timeSteps(t, first) {
  const phases = {}
  let step = first
  let since = t.ctx.clock.mono()
  const settle = () => {
    const now = t.ctx.clock.mono()
    phases[step] = (phases[step] ?? 0) + Math.max(0, Math.round(now - since))
    since = now
  }
  Object.defineProperty(t, 'step', {
    enumerable: true,
    get: () => step,
    set: (next) => {
      settle()
      step = next
    },
  })
  Object.defineProperty(t, 'phases', {
    enumerable: true,
    get: () => {
      settle()
      return { ...phases }
    },
  })
  // FLOW.md F2.1: once the lock is held the steps start again, so the wait for it is in no step.
  Object.defineProperty(t, 'restartSteps', {
    value: (next) => {
      for (const key of Object.keys(phases)) delete phases[key]
      step = next
      since = t.ctx.clock.mono()
    },
  })
}

/** Make `[name, handler]` signal handlers listen. */
function listenTo(handlers) {
  for (const [name, handler] of handlers) process.on(name, handler)
}

/**
 * Run one supervisor cycle (section 6.1) and return the exit code of `ratchet tick`.
 *
 * @param {object} ctx the project context (`context.openProject`); the lock must not be held
 * @param {object} [options]
 * @param {AbortSignal | null} [options.signal] aborting it interrupts the tick like a signal does (exit 5)
 * @param {boolean} [options.handleSignals] install handlers for SIGINT, SIGTERM and SIGHUP for the
 *   duration of the tick (default true)
 * @param {(handlers: Array<[string, () => void]>) => void} [options.listen] makes those handlers listen
 *   (default: `process.on`); `ratchet tick` passes its own, which then removes the CLI's default handler
 *   (NX-20: a signal that arrives meanwhile reaches the tick)
 * @param {((ctx: object, facts: { tick: number | null, at: string, idle: boolean, paused: boolean, state: object, tasks: object[], escalations: object[], events: string[] }) => string | Promise<string>) | null} [options.checkpoint]
 *   renders `CHECKPOINT.md` (default: `checkpointText`); the tick caps the text at `checkpoint.maxChars`
 * @param {((ctx: object, facts: { state: object, tasks: object[] }) => unknown) | null} [options.metrics]
 *   computes the metrics of section 10 for the auditor's prompt (default: `ledgerCounts`)
 * @returns {Promise<number>} 0 (ran, idle, held or lock busy), 1 (internal error), 2 (halted or paused),
 *   5 (interrupted)
 * @throws {RatchetError} exit-3 refusals, before anything is changed: `E_PRECONDITION_NO_WORKER`
 *   (`roles.worker` is empty), `E_PRECONDITION_NO_GOAL` (no `goal.lock.json`),
 *   `E_PRECONDITION_NO_INTEGRATION` (no integration branch)
 */
export async function runTick(ctx, { signal = null, handleSignals = true, listen = listenTo, checkpoint = null, metrics = null } = {}) {
  if (ctx.lock !== null) throw new TypeError('runTick: this context already holds the supervisor lock')
  await preflight(ctx)

  const interrupt = new AbortController()
  const halt = new AbortController()
  const t = {
    ctx,
    options: { checkpoint, metrics },
    interrupt,
    halt,
    signal: AbortSignal.any([interrupt.signal, halt.signal]),
    signalName: null,
    lockLost: null,
    state: null,
    number: null,
    startedMono: ctx.clock.mono(),
    started: 0,
    paused: false,
    events: [],
    watch: null,
    // FLOW.md F1.3: what the command inbox needs to know of the cycle; `leaveChoosing` while the dispatcher
    // chooses (a section of `turns`).
    turns: inboxTurns(),
    leaveChoosing: null,
    suiteRunning: false,
    inFlight: new Set(),
  }
  timeSteps(t, 'lock')
  const interrupted = (name) => {
    t.signalName ??= name
    interrupt.abort()
  }
  const handlers = handleSignals ? TICK_SIGNALS.map((name) => [name, () => interrupted(name)]) : []
  listen(handlers)
  const onAbort = () => interrupted('abort')
  if (signal !== null) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    // Step 1, first half: the lock.
    if (interrupt.signal.aborted) return EXIT.INTERRUPTED
    const got = await acquireLock(ctx, {
      mode: 'tick',
      signal: interrupt.signal,
      onLost: (error) => {
        t.lockLost = error
        interrupt.abort()
      },
    })
    if (!got.acquired && !interrupt.signal.aborted && got.holder?.mode !== 'tick') {
      // A CLI command (not another tick) holds the lock: it is short, so wait for it instead of
      // skipping, or a busy operator can starve the loop (section 6.1 step 1).
      try {
        const lock = await waitForLock(ctx, { waitSeconds: TICK_CLI_WAIT_SECONDS, mode: 'tick', signal: interrupt.signal, onLost: (error) => { t.lockLost = error; interrupt.abort() } })
        Object.assign(got, { acquired: true, lock })
      } catch (error) {
        if (!isRatchetError(error, 'E_LOCK_BUSY')) throw error
        got.holder = error.details?.holder ?? got.holder
      }
    }
    if (!got.acquired) {
      if (interrupt.signal.aborted) return EXIT.INTERRUPTED
      ctx.journal.append('lock.busy', { holderPid: got.holder?.pid ?? null })
      return EXIT.OK
    }
    try {
      return await locked(t)
    } catch (thrown) {
      return await failed(t, thrown)
    }
  } finally {
    if (t.watch !== null) clearInterval(t.watch)
    clearActivity(ctx)
    for (const [name, handler] of handlers) process.removeListener(name, handler)
    if (signal !== null) signal.removeEventListener('abort', onAbort)
    if (ctx.lock !== null) {
      try {
        ctx.lock.release()
      } catch (error) {
        if (!isRatchetError(error, 'E_LOCK_LOST')) ctx.log('warn', `the supervisor lock could not be released: ${error?.message ?? error}`)
      }
    }
  }
}
