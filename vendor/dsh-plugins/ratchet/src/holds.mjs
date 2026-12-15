/**
 * Dispatch holds and the role retry cap (DESIGN.md section 9.3).
 *
 * A hold stops new attempts until it clears; verification of gated tasks, audits and housekeeping still
 * run. Holds are recomputed every tick, and again after every attempt, from the state document, the
 * ledger and the open escalations:
 *
 * | Hold | Condition |
 * |---|---|
 * | `review-queue` | tasks in `accepted` > `humanQueue.maxAwaitingReview` |
 * | `escalations` | open escalations > `humanQueue.maxOpenEscalations` |
 * | `no-progress` | `failedAttemptsSinceProgress >= progress.noProgressFailedAttempts`, across at least `progress.noProgressDistinctTasks` tasks |
 * | `audit` | an open `audit` escalation that reports a critical finding with reproduced command evidence |
 * | `goal-met` | `state.goalMet` is set |
 * | `verification` | `verification.mode: "required"` and tasks in `gated` > `humanQueue.maxAwaitingReview` |
 * | `baseline` | the cached regression baseline of the integration tip does not allow dispatch |
 * | `infra` | `consecutiveInfra >= 2`; probed each tick while held, and cleared when the probe passes |
 * | `integration-checked-out` | `integrationBranch` is checked out in a worktree |
 *
 * `refreshHolds` compares the conditions with `state.holds`. A hold that is new is journaled (`hold`),
 * notified once, and, for `no-progress`, `infra` and `baseline`, gets one escalation; a hold whose
 * condition is gone is journaled (`hold.cleared`) and the escalation it opened is resolved.
 *
 * FLOW.md F25.1: the conditions read from the task and escalation records alone (`RECORD_KINDS`) are looked
 * at again by a paused tick (`refreshHolds` with `only`) and by every report (`standingConditions`).
 *
 * The role retry cap: when the audit or the plan ends undetermined (or a plan admits no task)
 * `limits.roleRetries` times in a row, the supervisor stops retrying and opens one escalation
 * (`noteRoleResult`) until it is answered (RR-9: an answer gives one more try); for the verification of one
 * candidate the gated task becomes `blocked` (`capGatedTask`).
 */
import { isObject } from './records.mjs'
import { budgetCondition, withBudget } from './budget.mjs'
import { activeEscalations, assertSealed, notify, openEscalation, openEscalations, resolveEscalation } from './escalations.mjs'
import { runSetup } from './gate.mjs'
import { goalStatus } from './goal.mjs'
import { pausedLongCondition, readPause } from './pause.mjs'
import { planningBlocker } from './planner.mjs'
import { notifyText } from './progress.mjs'
import { dispatchSkipped, integrationRef, loadTasks, transitionTask } from './ledger.mjs'
import { runMonitored } from './monitor.mjs'
import { baselineAcceptable, cachedBaseline, changeState } from './regression.mjs'
import { createIo, removeIo } from './runners.mjs'
import { loadState } from './state.mjs'

/** Every hold of section 9.3, in the order they are reported. */
export const HOLD_KINDS = Object.freeze([
  'review-queue', 'escalations', 'no-progress', 'audit', 'goal-met', 'verification', 'baseline', 'infra', 'integration-checked-out',
])

/**
 * Every notice of section 9.3: conditions the human should know about that stop nothing. `paused-long`
 * (FLOW.md F25.2): a pause without a time limit has lasted more than `limits.pauseNoticeMinutes`.
 * `dispatch-skipped` (F25.4): ready tasks that will not start as they stand, because the task itself no longer
 * fits the approved specification.
 */
export const NOTICE_KINDS = Object.freeze(['review-queue', 'escalations', 'no-progress', 'goal-edited', 'paused-long', 'dispatch-skipped', 'planning', 'frontier-budget'])

/** How many reasons, and tasks for each, the `dispatch-skipped` notice names before it counts the rest. */
const SKIPPED_REASONS = 3
const SKIPPED_IDS = 8

/** Holds only a person can clear: the time they stand counts as stopped waiting for the human (section 10). */
export const HUMAN_HOLD_KINDS = Object.freeze(['review-queue', 'escalations', 'no-progress', 'audit', 'integration-checked-out'])

/**
 * FLOW.md F25.1: the holds and notices whose condition is read from the task and escalation records alone. A
 * person changes those records between cycles (`decide`, `review ack`, `task reject`), a paused run included,
 * so reports and paused cycles look at these conditions again instead of trusting what the last cycle recorded.
 */
export const RECORD_KINDS = Object.freeze(['review-queue', 'escalations', 'audit'])

/** The roles whose consecutive failures are counted in `state.roleFailures`. */
export const CAPPED_ROLES = Object.freeze(['audit', 'plan'])

/** The longest the start-up probe of the infra hold lets the runner run, in seconds. */
export const PROBE_SECONDS = 120

/** The task id a probe run is given (`RATCHET_TASK_ID`). */
export const PROBE_TASK_ID = 'PROBE'

const PROBE_PROMPT = [
  'This is a start-up probe from the ratchet supervisor. It checks that this agent can be started.',
  'Do not read, create or change any file and do not run any command.',
  'Reply with the single word READY and stop.',
].join('\n')

/**
 * Whether any hold is active: no new attempt may start.
 * @param {{ holds: { kind: string }[] }} state
 * @returns {boolean}
 */
export function holdsActive(state) {
  return state.holds.length > 0
}

/**
 * Whether a hold of this kind is recorded in the state.
 * @param {{ holds: { kind: string }[] }} state
 * @param {string} kind one of `HOLD_KINDS`
 * @returns {boolean}
 */
export function hasHold(state, kind) {
  return state.holds.some((hold) => hold.kind === kind)
}

/**
 * Whether a notice of this kind is recorded in the state.
 * @param {{ notices?: { kind: string }[] }} state
 * @param {string} kind one of `NOTICE_KINDS`
 * @returns {boolean}
 */
export function hasNotice(state, kind) {
  return Array.isArray(state.notices) && state.notices.some((notice) => notice.kind === kind)
}

/**
 * The holds whose condition holds now (the table of section 9.3). Reads the ledger, the open escalations
 * and the worktree list; changes nothing.
 *
 * @param {object} ctx
 * @param {{ state: object, tasks?: object[] | null }} options `tasks`: every task (default: read from disk)
 * @returns {Promise<{ kind: string, reason: string }[]>} in the order of `HOLD_KINDS`
 */
export async function evaluateHolds(ctx, { state, tasks = null }) {
  return (await evaluateConditions(ctx, { state, tasks })).holds
}

/**
 * The holds and the notices whose condition holds now (section 9.3). Three conditions are a hold or a
 * notice by setting (`humanQueue.onFull`, `progress.onNoProgress`); a critical audit finding is a hold
 * only with `audit.onCritical: "hold"`; `goal-edited` is always a notice.
 *
 * @param {object} ctx
 * @param {{ state: object, tasks?: object[] | null }} options
 * @returns {Promise<{ holds: { kind: string, reason: string }[], notices: { kind: string, reason: string }[] }>}
 */
export async function evaluateConditions(ctx, { state, tasks = null }) {
  const { humanQueue, progress, verification, integrationBranch } = ctx.config
  const all = tasks ?? loadTasks(ctx)
  const count = (status) => all.filter((task) => task.status === status).length
  const { holds, notices } = recordConditions(ctx, { tasks: all })
  const progressList = progress.onNoProgress === 'hold' ? holds : notices

  // Section 7.8: failures of one task alone are that task's problem. A state written before the list
  // existed (no failedTasksSinceProgress) keeps the plain count.
  const failedTasks = Array.isArray(state.failedTasksSinceProgress) ? state.failedTasksSinceProgress : null
  const distinct = progress.noProgressDistinctTasks ?? 1
  if (state.failedAttemptsSinceProgress >= progress.noProgressFailedAttempts && (failedTasks === null || failedTasks.length >= distinct)) {
    const across = failedTasks === null ? '' : ` across ${failedTasks.length} tasks`
    progressList.push({ kind: 'no-progress', reason: `${state.failedAttemptsSinceProgress} failed attempts${across} since the last progress (limit ${progress.noProgressFailedAttempts})` })
  }
  if (state.goalMet !== null) {
    holds.push({ kind: 'goal-met', reason: `completion checks passed on ${state.goalMet.commit ?? 'the integration branch'}` })
  }
  const gated = count('gated')
  if (verification.mode === 'required' && gated > humanQueue.maxAwaitingReview) {
    holds.push({ kind: 'verification', reason: `${gated} tasks wait for verification (limit ${humanQueue.maxAwaitingReview})` })
  }
  const baseline = state.integration === null ? null : cachedBaseline(state, state.integration, ctx.config)
  if (baseline !== null && !baselineAcceptable(baseline)) {
    holds.push({ kind: 'baseline', reason: `the regression baseline of ${state.integration} is ${baseline.state}${baseline.detail ? `: ${baseline.detail}` : ''}` })
  }
  if (state.consecutiveInfra >= 2) {
    holds.push({ kind: 'infra', reason: `${state.consecutiveInfra} attempts in a row ended with a runner or setup fault` })
  }
  const checkouts = await ctx.git.branchCheckouts(integrationBranch)
  if (checkouts.length > 0) {
    holds.push({ kind: 'integration-checked-out', reason: `${integrationBranch} is checked out in ${checkouts.join(', ')}` })
  }
  const goal = goalStatus(ctx)
  if (goal.state === 'edited') notices.push({ kind: 'goal-edited', reason: goal.reason })
  const pausedLong = pausedLongCondition(ctx, readPause(ctx), ctx.clock.now().getTime())
  if (pausedLong !== null) notices.push(pausedLong)
  const skipped = dispatchSkipped(ctx, all)
  if (skipped.length > 0) notices.push({ kind: 'dispatch-skipped', reason: skippedReason(skipped) })
  // RR-9: planning that cannot add work (the planner capped, a full queue nothing moves in, ...), and a budget that
  // refuses roles until the day rolls. Both are often why a cycle is idle, so an idle cycle sets them too.
  const planning = planningBlocker(ctx, { state, tasks: all })
  if (planning !== null) notices.push({ kind: 'planning', reason: planning.detail })
  const budget = budgetCondition(ctx, state)
  if (budget !== null) notices.push(budget)
  return { holds: inOrder(holds, HOLD_KINDS), notices: inOrder(notices, NOTICE_KINDS) }
}

/**
 * The reason of the notice `dispatch-skipped` (FLOW.md F25.4), in plain words: how many ready tasks will not
 * start, and which, grouped by what is wrong with them.
 * @param {{ task: { id: string }, problems: string[] }[]} skipped from `ledger.dispatchSkipped`
 * @returns {string}
 */
function skippedReason(skipped) {
  const groups = new Map()
  for (const { task, problems } of skipped) {
    const problem = problems.join('; ')
    groups.set(problem, [...(groups.get(problem) ?? []), task.id])
  }
  const named = [...groups].slice(0, SKIPPED_REASONS).map(([problem, ids]) => {
    const more = ids.length > SKIPPED_IDS ? ` and ${ids.length - SKIPPED_IDS} more` : ''
    return `${ids.slice(0, SKIPPED_IDS).join(', ')}${more} (${problem})`
  })
  const rest = groups.size > SKIPPED_REASONS ? `; and ${groups.size - SKIPPED_REASONS} more reasons` : ''
  return `${skipped.length} ready task${skipped.length === 1 ? '' : 's'} will not start as ${skipped.length === 1 ? 'it stands' : 'they stand'}: ${named.join('; ')}${rest}`
}

/**
 * @param {{ kind: string }[]} list
 * @param {readonly string[]} kinds
 * @returns {{ kind: string }[]} the list sorted in the order of `kinds`
 */
function inOrder(list, kinds) {
  return [...list].sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
}

/**
 * The conditions read from the task and escalation records alone (`RECORD_KINDS`, FLOW.md F25.1):
 * `review-queue` and `escalations` (a hold or a notice by `humanQueue.onFull`), and `audit` (a hold with
 * `audit.onCritical: "hold"`). Reads; changes nothing.
 * @param {object} ctx
 * @param {{ tasks?: readonly object[] | null, open?: readonly object[] | null }} [records] every task and the
 *   open escalations (default: read from disk)
 * @returns {{ holds: { kind: string, reason: string }[], notices: { kind: string, reason: string }[] }}
 */
export function recordConditions(ctx, { tasks = null, open = null } = {}) {
  const { humanQueue, audit } = ctx.config
  const all = tasks ?? loadTasks(ctx)
  // FLOW.md F6.5: a reviewer's ambiguity is a question that holds nothing back, so it fills no queue either.
  const active = activeEscalations(ctx, all, open ?? undefined).filter((escalation) => escalation.kind !== 'ambiguity')
  const holds = []
  const notices = []
  const queueList = humanQueue.onFull === 'hold' ? holds : notices
  const accepted = all.filter((task) => task.status === 'accepted').length
  if (accepted > humanQueue.maxAwaitingReview) {
    queueList.push({ kind: 'review-queue', reason: `${accepted} accepted tasks await review (limit ${humanQueue.maxAwaitingReview})` })
  }
  if (active.length > humanQueue.maxOpenEscalations) {
    queueList.push({ kind: 'escalations', reason: `${active.length} escalations are open (limit ${humanQueue.maxOpenEscalations})` })
  }
  const critical = active.filter((escalation) => escalation.kind === 'audit' && isObject(escalation.context) && escalation.context.critical === true)
  if (critical.length > 0 && audit.onCritical === 'hold') {
    holds.push({ kind: 'audit', reason: `the audit reported a critical finding with reproduced evidence (escalation ${critical.map((escalation) => escalation.id).join(', ')})` })
  }
  return { holds, notices }
}

/**
 * The holds and notices as a report shows them (FLOW.md F25.1): what the last cycle recorded in
 * `state.holds` and `state.notices`, with each of `RECORD_KINDS` looked at again in the records as they are
 * now. One whose condition is gone is left out; one that still holds carries its reason as it stands now. A
 * `no-progress` that `ratchet resume` cleared is left out too, and a `paused-long` once its pause has ended
 * (F25.2). Nothing is added: a condition is set, and notified, by the cycle that records it. Reads; changes
 * nothing.
 * @param {object} ctx
 * @param {{ state: object, tasks?: readonly object[] | null, open?: readonly object[] | null }} facts
 * @returns {{ holds: object[], notices: object[] }} entries as recorded (`kind`, `reason`, `since`)
 */
export function standingConditions(ctx, { state, tasks = null, open = null }) {
  const records = recordConditions(ctx, { tasks, open })
  // A no-progress condition that "resume" cleared stays recorded until the next cycle (which resolves its
  // escalation); a report does not show it meanwhile.
  const progressCleared = state.failedAttemptsSinceProgress < ctx.config.progress.noProgressFailedAttempts
  // FLOW.md F25.2: a paused-long notice is the pause's own; once the pause ended (or is now a timed one) it is gone.
  const pausedLong = pausedLongCondition(ctx, readPause(ctx), ctx.clock.now().getTime())
  const current = (recorded, fresh) => recorded.flatMap((entry) => {
    if (entry.kind === 'no-progress' && progressCleared) return []
    if (entry.kind === 'paused-long') return pausedLong === null ? [] : [{ ...entry, reason: pausedLong.reason }]
    if (!RECORD_KINDS.includes(entry.kind)) return [entry]
    const now = fresh.find((condition) => condition.kind === entry.kind)
    return now === undefined ? [] : [{ ...entry, reason: now.reason }]
  })
  return { holds: current(state.holds, records.holds), notices: current(state.notices ?? [], records.notices) }
}

/**
 * The escalation a hold opens when it is first set (section 9.3 and sections 6.1 step 7, 6.3 "Infra"),
 * or null for a hold that opens none.
 * @param {{ kind: string, reason: string }} hold
 * @param {{ state: object, tasks: object[], baseline: { tail?: string, detail?: string } | null }} facts
 * @returns {{ kind: string, taskId: null, question: string, recommendation: string, context: object } | null}
 */
function holdEscalation(hold, { state, tasks, baseline }) {
  if (hold.kind === 'no-progress') {
    return {
      kind: 'no-progress',
      taskId: null,
      question: `${state.failedAttemptsSinceProgress} attempts failed since a task last reached the end of its gates. Is the work still on a workable course?`,
      recommendation: 'Look at what failed ("ratchet digest", "ratchet task list", the feedback of the last attempts). Change or withdraw tasks if needed, then run "ratchet resume" to let dispatch continue.',
      context: { hold: 'no-progress', failedAttemptsSinceProgress: state.failedAttemptsSinceProgress },
    }
  }
  if (hold.kind === 'infra') {
    const recent = tasks
      .flatMap((task) => task.attempts.filter((attempt) => attempt.outcome === 'infra').map((attempt) => ({ taskId: task.id, attempt: attempt.n, cause: attempt.cause, runner: attempt.runner, endedAt: attempt.endedAt, evidence: attempt.evidence })))
      .sort((a, b) => String(b.endedAt ?? '').localeCompare(String(a.endedAt ?? '')))
      .slice(0, 3)
    return {
      kind: 'infra',
      taskId: null,
      question: `${state.consecutiveInfra} attempts in a row ended with a runner or setup fault, on whatever task they ran. Does the worker runner start, and does project.setup pass?`,
      recommendation: 'Run "ratchet doctor" and look at the evidence of the attempts named in the context. Nothing is charged to any task. Dispatch resumes by itself once project.setup passes on the integration branch and the first worker runner starts; the supervisor probes this on every tick.',
      context: { hold: 'infra', consecutiveInfra: state.consecutiveInfra, recent },
    }
  }
  if (hold.kind === 'baseline') {
    const entry = state.integration === null ? null : state.baselines?.[state.integration] ?? null
    return {
      kind: 'infra',
      taskId: null,
      question: `The regression command does not give a usable baseline on the integration tip ${state.integration} (${entry?.state ?? 'unknown'}${entry?.detail ? `: ${entry.detail}` : ''}), so no attempt can be judged against it. What is wrong with the suite or its environment?`,
      recommendation: 'Read the output in the context. Repair the environment, or fix the suite on the main branch and run "ratchet sync". The supervisor measures the baseline again on every tick and resumes by itself when it is acceptable.',
      context: {
        hold: 'baseline',
        commit: state.integration,
        state: entry?.state ?? null,
        detail: baseline?.detail ?? entry?.detail ?? '',
        output: typeof baseline?.tail === 'string' ? baseline.tail : '',
      },
    }
  }
  return null
}

/**
 * Probe whether the condition behind the `infra` hold is gone (section 9.3): `project.setup` passes on a
 * scratch repository of integration, and the tier-0 worker runner starts. The runner is started with a
 * fixed one-line prompt in that scratch repository, for at most `PROBE_SECONDS`; it counts as started
 * unless it could not be spawned, did not start cleanly, or ended abnormally without a single tool call
 * (the runner fault of section 6.3). A frontier runner's probe is charged to the budget like any other
 * invocation; a probe the budget blocks does not pass.
 *
 * Journals `hold.probe { kind: "infra", ok, detail }`.
 *
 * @param {object} ctx
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ ok: boolean, detail: string, setup: string | null, ended: string | null }>}
 */
export async function probeInfra(ctx, { state = null, signal = null } = {}) {
  const current = state ?? loadState(ctx)
  const finish = (ok, detail, extra = {}) => {
    ctx.journal.append('hold.probe', { kind: 'infra', ok, detail })
    return { ok, detail, setup: null, ended: null, ...extra }
  }
  const runner = ctx.config.roles.worker[0]
  if (runner === undefined) return finish(false, 'roles.worker names no runner')
  const tip = current.integration ?? await ctx.git.resolveRef(integrationRef(ctx.config))
  if (tip === null) return finish(false, 'the integration branch does not exist')

  const scratch = ctx.paths.scratch({ taskId: PROBE_TASK_ID, attempt: 0, purpose: 'probe' })
  return ctx.git.withScratch({ commit: tip, dir: scratch }, async (cwd) => {
    const setup = await runSetup(ctx, { cwd, signal })
    if (setup.state !== 'skipped' && setup.state !== 'pass') {
      return finish(false, `project.setup did not pass on the integration branch: ${setup.detail}`, { setup: setup.state })
    }
    const io = createIo(ctx, { role: 'worker', taskId: PROBE_TASK_ID, attempt: 0, purpose: 'probe' })
    try {
      const charged = await withBudget(ctx, { role: 'worker', runner, state: current }, () => runMonitored(ctx, {
        runner,
        role: 'worker',
        cwd,
        io,
        prompt: PROBE_PROMPT,
        taskId: PROBE_TASK_ID,
        attempt: 0,
        timeoutSec: Math.min(ctx.config.limits.attemptSeconds, PROBE_SECONDS),
        contentBase: tip,
        signal,
      }))
      if (charged.blocked) return finish(false, `the frontier budget does not allow starting ${runner} (${charged.reason})`, { setup: setup.state })
      assertSealed(ctx, 'the start-up probe ran')
      const { result } = charged
      const extra = { setup: setup.state, ended: result.ended }
      if (result.fault !== null) return finish(false, `the runner ${runner} did not start: ${result.faultDetail ?? result.fault}`, extra)
      if (result.ended === 'killed' && result.killReason !== 'timeout') return finish(false, `the probe of ${runner} was cut short (${result.killReason})`, extra)
      if (result.ended === 'abnormal' && result.toolCalls === 0) {
        return finish(false, `the runner ${runner} ended abnormally without doing anything (exit code ${result.exitCode ?? 'none'}): ${(result.stderrTail || result.errors.join('; ')).trim().slice(-400)}`, extra)
      }
      return finish(true, `project.setup is ${setup.state} and the runner ${runner} starts`, extra)
    } finally {
      removeIo(io)
    }
  })
}

/**
 * Recompute the dispatch holds and record what changed (tick step 9, and after every attempt).
 *
 * - A hold that was not in `state.holds`: journal `hold { kind, reason }`, open its escalation
 *   (`no-progress`: kind `no-progress`; `infra` and `baseline`: kind `infra`), and run `notify.cmd` once.
 * - A hold whose condition is gone: journal `hold.cleared { kind }` and resolve the escalation the hold
 *   opened.
 * - `state.holds` becomes `[{ kind, reason, since }]`; `since` is kept while a hold persists.
 *
 * With `probe`, an `infra` hold that is already recorded is probed first (`probeInfra`); a passing probe
 * sets `consecutiveInfra` to 0, which clears the hold.
 *
 * With `only`, just the holds and notices of those kinds are looked at again (a paused cycle, FLOW.md
 * F25.1); every other one is kept as recorded, and none of another kind is set. With `settable`, a hold or a
 * notice that is not recorded yet is set only if it is of one of those kinds (an idle cycle, F25.4); every one
 * recorded is still cleared or reworded.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @param {object | null} [options.state] the caller's state document, kept in step with the file
 * @param {object[] | null} [options.tasks] every task (default: read from disk)
 * @param {{ tail?: string, detail?: string } | null} [options.baseline] the result of the baseline
 *   measurement of this tick (`regression.ensureBaseline`); its `tail` goes into the `baseline` hold's
 *   escalation
 * @param {boolean} [options.probe] probe a recorded `infra` hold (once per tick: tick step 9)
 * @param {readonly string[] | null} [options.only] the kinds looked at again (default: all)
 * @param {readonly string[] | null} [options.settable] the kinds that may be set (default: all)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ holds: { kind: string, reason: string, since: string }[], active: boolean, set: string[],
 *   cleared: string[], opened: object[], probed: object | null, changed: boolean }>} `set` and `cleared` name the
 *   holds that changed; `opened` are the escalations opened here; `changed`: a hold or a notice was set, cleared
 *   or reworded
 */
export async function refreshHolds(ctx, { state = null, tasks = null, baseline = null, probe = false, only = null, settable = null, signal = null } = {}) {
  const current = state ?? loadState(ctx)
  const all = tasks ?? loadTasks(ctx)
  let probed = null
  if (probe && hasHold(current, 'infra') && current.consecutiveInfra >= 2) {
    probed = await probeInfra(ctx, { state: current, signal })
    if (probed.ok) {
      changeState(ctx, current, (stored) => {
        stored.consecutiveInfra = 0
      })
    }
  }

  const evaluated = await evaluateConditions(ctx, { state: current, tasks: all })
  const looked = (entry) => only === null || only.includes(entry.kind)
  const kept = (fresh, recorded, kinds) => inOrder([...fresh.filter(looked), ...recorded.filter((entry) => !looked(entry))], kinds)
  const scoped = only === null ? evaluated : {
    holds: kept(evaluated.holds, current.holds, HOLD_KINDS),
    notices: kept(evaluated.notices, current.notices ?? [], NOTICE_KINDS),
  }
  // A condition that is not recorded yet is set only if its kind may be (an idle cycle sets one kind alone).
  const allowed = (recorded) => (entry) => settable === null || settable.includes(entry.kind) || recorded.some((known) => known.kind === entry.kind)
  const conditions = {
    holds: scoped.holds.filter(allowed(current.holds)),
    notices: scoped.notices.filter(allowed(current.notices ?? [])),
  }
  const wanted = conditions.holds
  const before = new Map(current.holds.map((hold) => [hold.kind, hold]))
  const now = ctx.clock.iso()
  const next = wanted.map(({ kind, reason }) => ({ kind, reason, since: before.get(kind)?.since ?? now }))
  const set = wanted.filter((hold) => !before.has(hold.kind))
  const cleared = [...before.keys()].filter((kind) => !wanted.some((hold) => hold.kind === kind))

  const opened = []
  for (const hold of set) {
    ctx.journal.append('hold', { kind: hold.kind, reason: hold.reason })
    const spec = holdEscalation(hold, { state: current, tasks: all, baseline })
    let escalation = null
    // After a crash between this point and the state write the hold is found "new" again: one escalation.
    if (spec !== null && !openEscalations(ctx).some((existing) => isObject(existing.context) && existing.context.hold === hold.kind)) {
      escalation = await openEscalation(ctx, { ...spec, notify: false, signal })
      opened.push(escalation)
    }
    // Section 10.1: notifications reach a person; they are in plain words.
    // The audit hold's question was opened by the audit itself.
    const asked = escalation?.id ?? (hold.kind === 'audit' ? openEscalations(ctx, { kind: 'audit' }).find((open) => isObject(open.context) && open.context.critical === true)?.id ?? null : null)
    await notify(ctx, { event: 'hold', message: notifyText({ event: 'hold', kind: hold.kind, reason: hold.reason, escalationId: asked }), signal })
  }
  for (const kind of cleared) {
    ctx.journal.append('hold.cleared', { kind })
    for (const escalation of openEscalations(ctx)) {
      if (isObject(escalation.context) && escalation.context.hold === kind) {
        resolveEscalation(ctx, escalation.id, { answer: `Resolved by the supervisor: the ${kind} hold cleared.` })
      }
    }
  }
  // Notices (section 9.3): the same bookkeeping, and nothing stops.
  const noticesBefore = new Map((current.notices ?? []).map((notice) => [notice.kind, notice]))
  const nextNotices = conditions.notices.map(({ kind, reason }) => ({ kind, reason, since: noticesBefore.get(kind)?.since ?? now }))
  const noticesSet = conditions.notices.filter((notice) => !noticesBefore.has(notice.kind))
  const noticesCleared = [...noticesBefore.keys()].filter((kind) => !conditions.notices.some((notice) => notice.kind === kind))
  for (const notice of noticesSet) {
    ctx.journal.append('notice', { kind: notice.kind, reason: notice.reason })
    const spec = noticeEscalation(notice, { state: current })
    let escalation = null
    if (spec !== null && !openEscalations(ctx).some((existing) => isObject(existing.context) && existing.context.notice === notice.kind)) {
      escalation = await openEscalation(ctx, { ...spec, notify: false, signal })
      opened.push(escalation)
    }
    await notify(ctx, { event: 'notice', message: notifyText({ event: 'notice', kind: notice.kind, reason: notice.reason, escalationId: escalation?.id ?? null }), signal })
  }
  for (const kind of noticesCleared) {
    ctx.journal.append('notice.cleared', { kind })
    for (const escalation of openEscalations(ctx)) {
      if (isObject(escalation.context) && escalation.context.notice === kind) {
        resolveEscalation(ctx, escalation.id, { answer: `Resolved by the supervisor: the ${kind} notice cleared.` })
      }
    }
  }

  const reworded = next.some((hold) => before.get(hold.kind)?.reason !== hold.reason)
  const noticesReworded = nextNotices.some((notice) => noticesBefore.get(notice.kind)?.reason !== notice.reason)
  const changed = set.length > 0 || cleared.length > 0 || reworded || noticesSet.length > 0 || noticesCleared.length > 0 || noticesReworded
  if (changed || !Array.isArray(current.notices)) {
    changeState(ctx, current, (stored) => {
      stored.holds = next.map((hold) => ({ ...hold }))
      stored.notices = nextNotices.map((notice) => ({ ...notice }))
    })
  }
  return {
    holds: next,
    active: next.length > 0,
    set: set.map((hold) => hold.kind),
    cleared,
    notices: nextNotices,
    noticesSet: noticesSet.map((notice) => notice.kind),
    noticesCleared,
    opened,
    probed,
    changed,
  }
}

/**
 * The escalation a notice opens when it is first set, or null for a notice that opens none. Only
 * `no-progress` asks the human something; the question says that nothing is stopped.
 * @param {{ kind: string, reason: string }} notice
 * @param {{ state: object }} facts
 * @returns {{ kind: string, taskId: null, question: string, recommendation: string, context: object } | null}
 */
function noticeEscalation(notice, { state }) {
  if (notice.kind !== 'no-progress') return null
  const tasks = Array.isArray(state.failedTasksSinceProgress) ? state.failedTasksSinceProgress : []
  return {
    kind: 'no-progress',
    taskId: null,
    question: `${state.failedAttemptsSinceProgress} attempts failed since work last got through its checks${tasks.length > 0 ? `, on ${tasks.length} tasks (${tasks.slice(0, 8).join(', ')})` : ''}. Work goes on, with tasks that have not failed first. Is the work on a workable course?`,
    recommendation: 'Nothing is stopped. See what keeps failing with "ratchet progress"; change or withdraw tasks if needed. This question closes by itself as soon as a task gets through its checks.',
    context: { notice: 'no-progress', failedAttemptsSinceProgress: state.failedAttemptsSinceProgress, tasks },
  }
}

/**
 * `limits.roleRetries`: how many times in a row a role may end undetermined before the supervisor stops
 * retrying.
 * @param {{ limits: { roleRetries: number } }} config
 * @returns {number}
 */
export function roleRetryLimit(config) {
  return config.limits.roleRetries
}

/**
 * Whether a number of consecutive failures reaches the role retry cap.
 * @param {{ limits: { roleRetries: number } }} config
 * @param {number} failuresInARow
 * @returns {boolean}
 */
export function roleCapReached(config, failuresInARow) {
  return failuresInARow >= roleRetryLimit(config)
}

/**
 * Whether the audit or the plan is capped: it failed `limits.roleRetries` times in a row and its question
 * (the `audit` or `plan` escalation `noteRoleResult` opened) is still open. RR-9: an answer to that question
 * gives the role one more try, as the question says; a failure then caps it again and asks again, a success
 * clears the count. Before RR-9 only `ratchet resume` lifted the cap, and an answered question left planning
 * off with nothing open. `ratchet resume` still clears the count.
 * @param {object} ctx
 * @param {{ roleFailures: Record<string, number> }} state
 * @param {'audit' | 'plan'} role
 * @returns {boolean}
 */
export function roleCapped(ctx, state, role) {
  if (!roleCapReached(ctx.config, state.roleFailures[role] ?? 0)) return false
  return openEscalations(ctx, { kind: role, taskId: null }).some((issue) => isObject(issue.context) && issue.context.roleRetryCap === role)
}

/**
 * Count the result of an audit or a plan toward the role retry cap (section 9.3).
 *
 * A result that is not a failure sets `state.roleFailures[role]` to 0. A failure (an undetermined
 * result, or a plan that admitted no task) adds 1. When the count reaches `limits.roleRetries` the
 * supervisor stops retrying: one escalation of kind `audit` or `plan` is opened (none while an earlier
 * one for the same cap is still open), and for the audit the interval counters start again, so the audit
 * becomes due only after its normal interval. `ratchet resume` clears the cap (`applyResume`).
 *
 * @param {object} ctx
 * @param {object} result
 * @param {'audit' | 'plan'} result.role
 * @param {boolean} result.failed
 * @param {string} [result.detail] why it failed, for the escalation
 * @param {number | null} [result.n] the number of the audit or plan (`audits/<n>`, `plans/<n>`)
 * @param {object | null} [result.state] the caller's state document, kept in step with the file
 * @param {AbortSignal | null} [result.signal]
 * @returns {Promise<{ failures: number, capped: boolean, escalation: object | null }>}
 */
export async function noteRoleResult(ctx, { role, failed, detail = '', n = null, state = null, signal = null }) {
  if (!CAPPED_ROLES.includes(role)) throw new TypeError(`noteRoleResult: unknown role ${JSON.stringify(role)}`)
  const current = state ?? loadState(ctx)
  const setFailures = (value, extra = () => {}) => changeState(ctx, current, (stored) => {
    stored.roleFailures = { ...stored.roleFailures, [role]: value }
    extra(stored)
  })
  if (!failed) {
    if ((current.roleFailures[role] ?? 0) !== 0) setFailures(0)
    for (const issue of openEscalations(ctx, { kind: role, taskId: null })) {
      if (issue.context?.roleRetryCap === role) resolveEscalation(ctx, issue.id, { answer: `The ${role} succeeded${n === null ? '' : ' in run ' + n}.` })
    }
    return { failures: 0, capped: false, escalation: null }
  }
  const failures = (current.roleFailures[role] ?? 0) + 1
  const capped = roleCapReached(ctx.config, failures)
  setFailures(failures, (stored) => {
    if (!capped || role !== 'audit') return
    stored.activeTicksSinceAudit = 0
    stored.acceptedSinceAudit = 0
  })
  if (!capped) return { failures, capped, escalation: null }

  const alreadyOpen = openEscalations(ctx).some((existing) => isObject(existing.context) && existing.context.roleRetryCap === role)
  if (alreadyOpen) return { failures, capped, escalation: null }
  const what = role === 'audit' ? 'audit' : 'plan'
  const record = role === 'audit' ? 'audits' : 'plans'
  const escalation = await openEscalation(ctx, {
    kind: role,
    taskId: null,
    question: `The ${what} failed ${failures} times in a row${detail === '' ? '' : ` (last: ${detail})`}. The supervisor stopped retrying it. What is wrong with the ${role === 'audit' ? 'auditor' : 'planner'} runner or its output?`,
    recommendation: role === 'audit'
      ? `Look at the records under ${record}/. The audit is tried again after its normal interval; "ratchet resume" makes it due at once.`
      : `Look at the records under ${record}/. Automatic planning stays off while this question is open. Answering it gives the planner one more try (answer once the cause is gone, for example when its provider serves again); "ratchet resume" clears the count, and "ratchet plan" runs the planner once on demand.`,
    context: { roleRetryCap: role, failures, n, detail, record: n === null ? null : `${record}/${n}` },
    signal,
  })
  return { failures, capped, escalation }
}

/**
 * The role retry cap for the verification of one candidate (section 9.3): the task becomes `blocked`
 * and one `verify-disputed` escalation is opened. The task may be `gated` (a late verification) or still
 * `running` (the first verification of its attempt).
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.taskId
 * @param {{ kind: string, taskId: string, question: string, recommendation: string, context: unknown }} options.escalation
 *   the content of the escalation (`verifier.disputeEscalation`)
 * @param {string} [options.reason] the task's `statusReason` (default `verify-undetermined`)
 * @param {((task: object) => void) | null} [options.change] edits the task record in the same write (the
 *   attempt record of a first verification, for example)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ task: object, escalation: object }>}
 */
export async function capGatedTask(ctx, { taskId, escalation, reason = 'verify-undetermined', change = null, signal = null }) {
  const task = transitionTask(ctx, taskId, 'blocked', { reason, change })
  const opened = await openEscalation(ctx, { ...escalation, signal })
  return { task, escalation: opened }
}

/**
 * What `ratchet resume` does to the state (section 11: "resume also clears no-progress and the role
 * retry caps"): the no-progress counter starts again, the failure counts of audit and plan are cleared,
 * and an audit that was capped becomes due at once. Mutates and returns the state it is given; call it
 * inside `state.updateState`.
 *
 * @param {object} state the state document
 * @param {{ audit: { everyTicks: number, everyAccepted: number }, limits: { roleRetries: number } }} config
 * @returns {object} `state`
 */
export function applyResume(state, config) {
  delete state.planWait
  state.failedAttemptsSinceProgress = 0
  if (Array.isArray(state.failedTasksSinceProgress)) state.failedTasksSinceProgress = []
  if (roleCapReached(config, state.roleFailures.audit ?? 0)) {
    if (config.audit.everyTicks > 0) state.activeTicksSinceAudit = Math.max(state.activeTicksSinceAudit, config.audit.everyTicks)
    else if (config.audit.everyAccepted > 0) state.acceptedSinceAudit = Math.max(state.acceptedSinceAudit, config.audit.everyAccepted)
  }
  state.roleFailures = { ...state.roleFailures, audit: 0, plan: 0 }
  // FLOW.md F16.3: and the count of refused plans, so planning goes on without the owner's answer.
  delete state.planRefusals
  return state
}
