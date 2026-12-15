/** Choose and finish attempts in serial or pipelined mode and coordinate the batched suite. */
import { withActivity } from './activity.mjs'
import { serializedPaths } from './append-only.mjs'
import { areaWait, areasOn, loadAreas, runsAlone } from './areas.mjs'
import { beginAttempt, finishAttempt } from './attempt.mjs'
import { batchDue, dispatchBaseline, runBatch } from './batch.mjs'
import { budgetStatus, journalBudgetBlock } from './budget.mjs'
import { measuring } from './budgets.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { runSetup } from './gate.mjs'
import { matchAny } from './globs.mjs'
import { hasNotice, holdsActive, refreshHolds } from './holds.mjs'
import { dispatchCandidates, indexTasks, loadTasks, selectBatch } from './ledger.mjs'
import { managerDue, runManager, unparkDue } from './manager.mjs'
import { chooseRunner } from './providers.mjs'
import { runStep } from './regression.mjs'
import { reviewSize, sizingDue } from './sizer.mjs'
import { stewardOrder, withdrawStaleRewrites } from './steward.mjs'
import { guard, mayStart, syncState, windowAllows } from './tick-control.mjs'
import { startChoosing, stopChoosing } from './tick-inbox.mjs'

const USD_EPSILON = 1e-9

/**
 * Whether the frontier budget allows one more call after `reserved` calls that are about to start (the
 * other tasks of a batch).
 * @param {{ frontier: boolean, available: boolean, reason: string | null, frontierCalls: number, frontierUsd: number, maxCallsPerDay: number, maxUsdPerDay: number }} status
 *   from `budget.budgetStatus`
 * @param {number} reserved frontier calls already promised in this batch
 * @param {number} usdPerCall `budget.frontier.assumeUsdPerCall`
 * @returns {{ fits: boolean, reason: 'calls' | 'usd' | null, own: boolean }} `own`: the budget refuses
 *   the call by itself, without the reserved ones
 */
export function budgetFits(status, reserved, usdPerCall) {
  if (!status.frontier) return { fits: true, reason: null, own: false }
  if (!status.available) return { fits: false, reason: status.reason, own: true }
  if (status.frontierCalls + reserved + 1 > status.maxCallsPerDay) return { fits: false, reason: 'calls', own: false }
  if (status.frontierUsd + (reserved + 1) * usdPerCall > status.maxUsdPerDay + USD_EPSILON) return { fits: false, reason: 'usd', own: false }
  return { fits: true, reason: null, own: false }
}

/**
 * The state of a task's entry command on integration (section 6.2): run in a fresh scratch repository of
 * the tip, after setup. Anything but `pass` leaves the task ineligible.
 * @param {object} t the tick
 * @param {object} task a task with an `entry`
 * @param {string} tip the integration tip
 * @returns {Promise<'pass' | 'fail' | 'undetermined'>}
 */
async function entryState(t, task, tip) {
  const { ctx } = t
  let outcome
  try {
    outcome = await ctx.git.withScratch({ commit: tip, dir: ctx.paths.scratch({ purpose: 'entry' }) }, async (cwd) => {
      const setup = await runSetup(ctx, { cwd, signal: t.signal })
      if (setup.state !== 'skipped' && setup.state !== 'pass') return { state: 'undetermined', detail: `project.setup did not pass: ${setup.detail}` }
      const run = await runStep(ctx, { cmd: task.entry.cmd, timeoutSec: task.entry.timeoutSec, cwd, signal: t.signal })
      return { state: run.configured ? run.state : 'undetermined', detail: run.configured ? run.detail : 'the entry has no command' }
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    outcome = { state: 'undetermined', detail: error.message }
  }
  ctx.journal.append('task.entry', { taskId: task.id, commit: tip, state: outcome.state, detail: outcome.detail })
  return outcome.state
}

/** The cycle's note when a measurement held new tries back (FLOW.md F8.5). */
const MEASURING_EVENT = 'a budget is measuring: no try was started'

/** The cycle's note when no runner of a worker's chain could serve (FLOW.md F21.2). */
const PROVIDER_EVENT = 'a worker runner\'s provider is unavailable: its tasks wait'

/**
 * Pick the next batch (section 6.2): the first eligible task, and with `parallel.max` above 1 further
 * eligible tasks whose scopes are disjoint from, and that do not depend on, the ones already chosen.
 * A candidate becomes eligible here: its worker runner has frontier budget (section 9.5; otherwise it
 * waits and `budget.block` is journaled) and its entry command passes on integration.
 *
 * @param {object} t the tick
 * @param {{ candidates: object[], tasks: object[], tip: string, waiting: Set<string>, max: number }} options
 *   `waiting`: tasks that cannot start in this tick; candidates found ineligible are added
 * @returns {Promise<object[]>} the batch, empty when no candidate is eligible
 */
async function pickBatch(t, { candidates, tasks, tip, waiting, max }) {
  const { ctx, state } = t
  // FLOW.md F8.5: while a budget measures (it holds the measure lease), no try starts; running ones go on.
  if (measuring(ctx)) {
    if (!t.events.includes(MEASURING_EVENT)) t.events.push(MEASURING_EVENT)
    return []
  }
  const byId = indexTasks(tasks)
  // FLOW.md F3.4: with areas, a task joins a batch when its areas are free (not by disjoint scopes alone).
  const record = areasOn(ctx.config) ? loadAreas(ctx) : null
  const wait = areasOn(ctx.config) ? (task, batch) => areaWait(ctx, record, task, batch) : null
  const ladder = ctx.config.roles.worker
  const usdPerCall = ctx.config.budget.frontier.assumeUsdPerCall
  const batch = []
  let reserved = 0
  for (const task of candidates) {
    if (batch.length >= max) break
    if (wait !== null && batch.length === 0 && wait(task, []) !== null) continue
    if (batch.length > 0 && !selectBatch([...batch, task], { max, byId, wait }).includes(task)) continue
    const tierRunner = ladder[Math.min(task.tier, ladder.length - 1)]
    // FLOW.md F21: the tier's runner, or while its provider is out the first of its fallbacks that can serve;
    // with none, the task waits, uncharged, until one can.
    const runner = chooseRunner(ctx, state, tierRunner).runner
    if (runner === null) {
      waiting.add(task.id)
      if (!t.events.includes(PROVIDER_EVENT)) t.events.push(PROVIDER_EVENT)
      continue
    }
    const budget = budgetStatus(ctx, { runner, role: 'worker', state })
    const room = budgetFits(budget, reserved, usdPerCall)
    if (!room.fits) {
      // Out of budget by itself: the task waits for the day to roll. Out of room only because of the
      // other tasks of this batch: it runs in a later round.
      if (room.own) {
        journalBudgetBlock(ctx, { role: 'worker', runner, reason: room.reason })
        waiting.add(task.id)
      }
      continue
    }
    if (task.entry !== null) {
      const entry = await entryState(t, task, tip)
      guard(t)
      if (entry !== 'pass') {
        waiting.add(task.id)
        continue
      }
    }
    batch.push(task)
    if (budget.frontier) reserved += 1
    if (max <= 1 || runsAlone(batch[0], wait !== null)) break
  }
  return batch
}

/**
 * Section 6.2: while the notice `no-progress` is set, the tasks that failed since the last progress come
 * after every other eligible task, in the same order among themselves.
 * @param {object} state
 * @param {object[]} candidates in dispatch order
 * @returns {object[]}
 */
export function failingLast(state, candidates) {
  if (!hasNotice(state, 'no-progress') || !Array.isArray(state.failedTasksSinceProgress)) return candidates
  const failing = new Set(state.failedTasksSinceProgress)
  return [...candidates.filter((task) => !failing.has(task.id)), ...candidates.filter((task) => failing.has(task.id))]
}

// Both scheduling modes use the same admission and settlement rules. Only the
// pipeline has a second cancellation source for failures in sibling flows.
function dispatchWindowOpen(t) {
  const { tick, limits } = t.ctx.config
  return !holdsActive(t.state) && windowAllows({
    elapsedSeconds: (t.ctx.clock.mono() - t.startedMono) / 1000,
    started: t.started,
    maxSeconds: tick.maxSeconds,
    attemptSeconds: limits.attemptSeconds,
    maxAttempts: tick.maxAttempts,
  })
}

/** Check the integration baseline before spending a worker slot or running a size review. */
async function baselineReady(t, tasks, tip, signal) {
  const { ctx, state } = t
  const baseline = await dispatchBaseline(ctx, { commit: tip, state, signal })
  guard(t)
  if (baseline.acceptable) return true
  await refreshHolds(ctx, { state, tasks, baseline, signal })
  guard(t)
  return false
}

/** Sizing may block the task, so a successful review goes back through selection. */
async function sizeBeforeDispatch(t, task, signal) {
  const { ctx, state } = t
  const activity = { kind: 'sizing', taskId: task.id, runner: ctx.config.roles.planner, detail: task.title }
  const sized = await withActivity(ctx, activity, () => reviewSize(ctx, { task, state, signal }))
  guard(t)
  t.events.push(`sizing of ${task.id}: ${sized.verdict}${sized.blocked ? ` (blocked for a split: ${sized.detail})` : ''}`)
  return !sized.aborted
}

/** Record an attempt even during shutdown, but only refresh holds while we own the lock. */
async function finishDispatched(t, draft, waiting, signal) {
  const { ctx, state } = t
  const result = await finishAttempt(ctx, draft, { state, signal })
  t.events.push(`${result.taskId} attempt ${result.attempt} (tier ${result.tier}, ${result.runner}): ${result.outcome}${result.cause === null ? '' : ` (${result.cause})`}; the task is ${result.status}`)
  if (result.waiting) waiting.add(result.taskId)
  if (result.halt !== null) {
    const { message, paths, violations, restored } = result.halt
    throw new RatchetError('E_INTEGRITY_VIOLATION', message, { paths, violations, restored: restored === true })
  }
  if (t.lockLost === null && !signal.aborted) await t.turns.exclusive(() => refreshHolds(ctx, { state, signal }))
}

/**
 * Tick step 12: the dispatch loop. While no hold is active, the tick window has room and fewer than
 * `tick.maxAttempts` attempts have started: pick the next eligible task or batch, run each attempt,
 * integrate one at a time, recompute the holds.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
export async function dispatch(t) {
  if (t.ctx.config.parallel.pipeline === true) return dispatchPipelined(t)
  try {
    await dispatchSerial(t, new Set())
  } finally {
    stopChoosing(t)
    t.inFlight = new Set()
  }
}

/**
 * The loop of `dispatch` without the pipeline: choose a batch, run it, conclude it. While it chooses, and
 * while it recomputes the holds after a try, the command inbox waits; while its attempts run, their tasks are
 * in flight (FLOW.md F1.3).
 * @param {object} t the tick
 * @param {Set<string>} waiting tasks that wait for a person after an attempt of this tick
 * @returns {Promise<void>}
 */
async function dispatchSerial(t, waiting) {
  const { ctx, state } = t
  const { tick: window, parallel } = ctx.config
  for (;;) {
    await startChoosing(t)
    if (!mayStart(t)) return
    syncState(ctx, state)
    if (managerDue(ctx, state)) await runManager(ctx, { state, signal: t.signal })
    if (!dispatchWindowOpen(t)) return
    // QUALITY.md Q11: a steward's rewrite whose kill set the code moved away from is made again, not tried.
    // FLOW.md F22: a park whose time came during the cycle ends before the choice.
    const tasks = await withdrawStaleRewrites(ctx, { tasks: unparkDue(ctx, loadTasks(ctx)), commit: state.integration })
    // QUALITY.md Q6: maintenance tasks get the slot when it would be empty, plus a capped share.
    const candidates = stewardOrder(ctx.config, failingLast(state, dispatchCandidates(tasks, ctx).filter((task) => !waiting.has(task.id))), tasks)
    if (candidates.length === 0) return
    const tip = state.integration

    if (!(await baselineReady(t, tasks, tip, t.signal))) {
      if (!holdsActive(state)) return
      continue
    }
    if (sizingDue(ctx, candidates[0])) {
      if (!(await sizeBeforeDispatch(t, candidates[0], t.signal))) return
      continue
    }

    const batch = await pickBatch(t, { candidates, tasks, tip, waiting, max: Math.min(parallel.max, window.maxAttempts - t.started) })
    guard(t)
    if (batch.length === 0) return

    t.started += batch.length
    // The leases are taken as the attempts begin: from here the batch is in flight.
    const beginning = batch.map((task) => beginAttempt(ctx, { task, base: tip, state, signal: t.signal, runSignal: t.interrupt.signal }))
    t.inFlight = new Set(batch.map((task) => task.id))
    stopChoosing(t)
    const begun = await Promise.allSettled(beginning)
    const broken = begun.find((entry) => entry.status === 'rejected')
    if (broken !== undefined) throw broken.reason
    for (const { value: draft } of begun) await finishDispatched(t, draft, waiting, t.signal)
    t.inFlight = new Set()
    guard(t)
  }
}

/**
 * Tick step 12 with `parallel.pipeline` (section 6.4): each attempt runs as its own flow, up to
 * `parallel.inFlight` at once; only the worker's run takes a runner slot (`attempt.mjs`), and integration
 * is serialized. A new flow starts whenever there is room, a task is eligible, no hold is active and the
 * window allows; otherwise the loop waits for a flow to end. A flow that ends in an integrity violation,
 * or an interruption, stops the others (their attempts are recorded `aborted`) and then stops the tick.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
async function dispatchPipelined(t) {
  const { ctx, state } = t
  const { parallel } = ctx.config
  const waiting = new Set()
  const flows = new Map()
  // Flows whose worker has not finished its run: at most one more than the runner slots, so one attempt
  // is set up and re-admitted while the worker before it runs, and no more (checks run on this machine).
  const beforeRun = new Set()
  const stopFlows = new AbortController()
  const signal = AbortSignal.any([t.signal, stopFlows.signal])
  const runSignal = AbortSignal.any([t.interrupt.signal, stopFlows.signal])
  let failure = null
  let changes = 0
  let wake = null
  const nudge = () => {
    changes += 1
    if (wake !== null) {
      const resolve = wake
      wake = null
      resolve()
    }
  }
  const changedSince = (seen) => (seen !== changes ? Promise.resolve() : new Promise((resolve) => { wake = resolve }))
  // FLOW.md F1.3: a queued command that touches a task with a flow waits for the flow to end.
  t.inFlight = flows

  const startFlow = (task, tip) => {
    t.started += 1
    beforeRun.add(task.id)
    const onRunEnd = () => {
      beforeRun.delete(task.id)
      nudge()
    }
    const flow = (async () => {
      try {
        const draft = await beginAttempt(ctx, { task, base: tip, state, signal, runSignal, onRunEnd })
        await finishDispatched(t, draft, waiting, signal)
      } catch (error) {
        failure ??= error
        stopFlows.abort()
      } finally {
        beforeRun.delete(task.id)
        flows.delete(task.id)
        nudge()
      }
    })()
    flows.set(task.id, flow)
  }

  /** Start one flow if one can start now; returns whether it did. The command inbox waits meanwhile. */
  const startOne = async () => {
    await startChoosing(t)
    try {
      return await chooseOne()
    } finally {
      stopChoosing(t)
    }
  }
  const chooseOne = async () => {
    if (failure !== null || flows.size >= parallel.inFlight || beforeRun.size > parallel.max) return false
    if (!mayStart(t)) return false
    syncState(ctx, state)
    if (!dispatchWindowOpen(t)) return false
    const tasks = await withdrawStaleRewrites(ctx, { tasks: unparkDue(ctx, loadTasks(ctx)), commit: state.integration })
    const canEdit = (task, path) => task.scope.length === 0 || matchAny(task.scope, path)
    // RR-10: an append-only path is merged at integration, so two flows may both add to it.
    const inFlight = tasks.filter((task) => flows.has(task.id))
    const occupied = serializedPaths(ctx.config).filter((path) => inFlight.some((task) => canEdit(task, path)))
    // FLOW.md F3.4: at most one try per area, a shared task alone (only with areas.enforce warn or on).
    const record = areasOn(ctx.config) ? loadAreas(ctx) : null
    const candidates = stewardOrder(ctx.config, failingLast(state, dispatchCandidates(tasks, ctx).filter((task) =>
      !waiting.has(task.id) && !flows.has(task.id) && !occupied.some((path) => canEdit(task, path))
      && areaWait(ctx, record, task, inFlight) === null)), tasks)
    if (candidates.length === 0) return false
    const tip = state.integration
    if (!(await baselineReady(t, tasks, tip, signal))) return false
    if (sizingDue(ctx, candidates[0])) return sizeBeforeDispatch(t, candidates[0], signal)
    const [task] = await pickBatch(t, { candidates, tasks, tip, waiting, max: 1 })
    guard(t)
    // FLOW.md F8.5: while a budget measures no try starts, and the candidates are not marked waiting; asking
    // again at once would never yield to the event loop. Wait for a flow to end, or end the turn.
    if (task === undefined) return !measuring(ctx) && candidates.some((candidate) => !waiting.has(candidate.id))
    startFlow(task, tip)
    return true
  }

  try {
    for (;;) {
      const seen = changes
      while (await startOne()) {
        // Keep starting while there is room and work.
      }
      if (flows.size === 0) break
      // A flow ended, or a worker finished its run: try again.
      await changedSince(seen)
      if (failure !== null) break
      guard(t)
    }
  } catch (error) {
    failure ??= error
    stopFlows.abort()
  }
  await Promise.allSettled([...flows.values()])
  t.inFlight = new Set()
  if (failure !== null) throw failure
  guard(t)
}

/**
 * Tick step 12a: a batched run of the full suite when one is due (section 7.10).
 * @param {object} t the tick
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
export async function batchStep(t, signal) {
  const { ctx, state } = t
  if (!batchDue(ctx, { state }) || !mayStart(t)) return
  t.suiteRunning = true
  let result
  try {
    result = await runBatch(ctx, { state, signal })
  } finally {
    t.suiteRunning = false
  }
  guard(t)
  if (result.ran && result.aborted !== true && result.rechecked !== true) t.events.push(`full test suite run ${result.n}: ${result.result}${result.summary ? ` (${result.summary})` : ''}`)
}

/**
 * Steps 12 and 12a under the pipeline (section 7.10, "Where it runs"): the batched run starts with the
 * dispatch loop and runs beside the attempts; the tick waits for both. A failure of either stops the run
 * of the other and is thrown when both have ended.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
export async function besideDispatch(t) {
  const stop = new AbortController()
  const batch = batchStep(t, AbortSignal.any([t.signal, stop.signal])).then(() => null, (error) => error)
  let failure = null
  try {
    await dispatch(t)
  } catch (error) {
    failure = error
    stop.abort()
  }
  const batchFailure = await batch
  if (failure !== null) throw failure
  if (batchFailure !== null) throw batchFailure
}
