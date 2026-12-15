import { approvalPolicy } from './authorization.mjs'
import { discoveryReady, loadDiscovery } from './discovery.mjs'
import { dispatchCandidates as runnableTasks } from './ledger.mjs'
/**
 * Planning (DESIGN.md section 7.7): a planner turns the goal into small tasks with falsifiable checks.
 *
 * The planner runs in a scratch repository of integration with the goal, the decisions, the task table
 * and the instruction to propose at most `plan.maxTasks` tasks. It writes `plan.json` and, in its
 * directory, the new test files its checks need. For each proposed task the supervisor
 *
 * 1. builds a contract commit containing exactly that task's `contractFiles`, read from the planner's
 *    directory (never anything else the planner changed there);
 * 2. creates the task with origin `planner`, resolving `"#n"` dependencies to the ids of the same plan;
 * 3. runs the contract gate. A task that fails it is stored as `rejected` with the reason, and a task
 *    whose `#n` dependency was rejected in the same plan is rejected as `dependency-rejected`. The rest
 *    stay `proposed`, or become `ready` at once under `plan.approval: "contract-gate"`.
 *
 * The planner chooses each check's `timeoutSec`; the supervisor stores it bounded by `plan.timeoutSec`
 * (`config.agentTimeoutCap`), so no planned check runs longer inside a tick than the planner itself may.
 *
 * Under `plan.approval: "contract-gate"` a planned task that is still `proposed` is one whose admission
 * was cut short (a halt, a signal, a crash, a git failure between storing the tasks and gating them).
 * Such tasks make a plan due, and the next `runPlan` finishes their admission before any new plan.
 *
 * The planner's directory is removed afterwards: everything else it changed is discarded.
 */
import { createHash } from 'node:crypto'
import { changeState } from './regression.mjs'
import { join } from 'node:path'
import { plannerPrompt, projectTexts, taskTable } from './brief.mjs'
import { plannerSlice } from './tests-brief.mjs'
import { areasOn, loadAreas, setAreas } from './areas.mjs'
import { budgetStatus, journalBudgetBlock } from './budget.mjs'
import { agentTimeoutCap } from './config.mjs'
import { admitTasks, contractFromDirectory, submitTasks } from './contract.mjs'
import { lastJournalEvent } from './attempt.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { openEscalation, openEscalations, taskEscalation } from './escalations.mjs'
import { ensureDir, writeAtomic, writeJson } from './fsx.mjs'
import { holdsActive, noteRoleResult, roleCapped } from './holds.mjs'
import { checkGoalClaim, claimAsked, claimSection, claimsOn, clearGoalClaim } from './goal-claim.mjs'
import { addLinks, linksOn, plannerRequirements } from './links.mjs'
import { clearRefusals, isDependentRefusal, noteRefusedPlan, refusalsAsked, settleAnsweredRefusals } from './plan-refusals.mjs'
import { awaitsApproval, canTransition, integrationRef, loadTask, loadTasks, orderTasks, resetForRetry, transitionTask, updateTask } from './ledger.mjs'
import { isMaintenance } from './maintenance.mjs'
import { budgetText, workBudget } from './sizing.mjs'
import { loadState } from './state.mjs'
import { loadRulings, rulingsInForce, rulingsOn } from './rulings.mjs'
import { nextRecordNumber, runFreshRole } from './verifier.mjs'

/** Statuses of a task that mean there is still planned work: automatic planning waits for them. */
const PLANNED_WORK = Object.freeze(['ready', 'running', 'gated', 'proposed'])

/**
 * Whether a task stands for planned work that automatic planning waits for. The requirement auditor's proposal
 * does not (FLOW.md F4.5): it waits for a person and is not the plan, so planning goes on beside it. Nor does
 * maintenance (QUALITY.md Q6, NX-7): a task the supervisor made for itself, or a refactorer's or test steward's,
 * is no step toward the goal, so it neither stops automatic planning nor fills `plan.readyTarget`. Both still
 * count toward `plan.maxPending`.
 * @param {{ status: string, origin: string, profile?: string }} task
 * @returns {boolean}
 */
const plannedWork = (task) => PLANNED_WORK.includes(task.status) && !(task.status === 'proposed' && task.origin === 'auditor') && !isMaintenance(task)

/** Identify the work the planner saw. A new attempt, dependency, status or revision wakes refill. */
function queueKey(ctx, state, tasks) {
  const rows = tasks.map((task) => [task.id, task.status, task.attempts?.length, task.deps, task.priority, task.replacementTaskId])
  const discovery = loadDiscovery(ctx)
  return createHash('sha256')
    .update(JSON.stringify([state.integration, rows, discovery?.history.length, discovery?.approved?.revision, ctx.config.plan, ctx.config.checks]))
    .update(ctx.integrity.sealedContent(ctx.paths.decisions()) ?? '')
    // FLOW.md F7: a scoped ruling leaves DECISIONS.md as it was, but the planner sees it.
    .update(rulingsOn(ctx) ? JSON.stringify(rulingsInForce(loadRulings(ctx)).map((ruling) => ruling.n)) : '')
    .digest('hex')
}

/**
 * Why a refill cannot run now, with a code a reader can act on; null when it can. Both normal refills and manager
 * requests share the pending ceiling, retry cap and wait receipt. RR-9: and the budget, judged as the planner's
 * call will be charged, so a refill the budget would refuse is not started (and refused) on every tick.
 * @param {object} ctx
 * @param {object} state
 * @param {readonly object[]} tasks
 * @param {number} target the ready queue the refill fills to
 * @returns {{ code: 'capped' | 'asked-goal' | 'asked-refusals' | 'held' | 'pending-full' | 'sufficient' | 'waiting' | 'budget', reason: string } | null}
 */
function refillBlocker(ctx, state, tasks, target) {
  if (roleCapped(ctx, state, 'plan')) return { code: 'capped', reason: 'planner retry cap reached' }
  // FLOW.md F12.3: the owner is asked whether the goal is met; planning waits for the answer.
  if (claimAsked(ctx, state)) return { code: 'asked-goal', reason: 'the owner is asked whether the goal is met' }
  // FLOW.md F16.3: the owner is asked about plans whose tasks were refused; planning waits for the answer.
  if (refusalsAsked(ctx, state)) return { code: 'asked-refusals', reason: 'the owner is asked about plans whose tasks were refused' }
  if (holdsActive(state) || state.goalMet) return { code: 'held', reason: 'dispatch is on hold or the goal is met' }
  if (tasks.filter((task) => PLANNED_WORK.includes(task.status)).length >= ctx.config.plan.maxPending) return { code: 'pending-full', reason: 'pending queue is full' }
  if (target > 0 && runnableTasks(tasks, ctx).filter((task) => !isMaintenance(task)).length >= target) return { code: 'sufficient', reason: 'ready queue already sufficient' }
  if (state.planWait && state.planWait.key === queueKey(ctx, state, tasks)) return { code: 'waiting', reason: 'waiting for existing work to advance' }
  const runner = ctx.config.roles.planner
  if (runner !== null) {
    const funds = budgetStatus(ctx, { runner, role: 'planner', state })
    if (!funds.available) return { code: 'budget', reason: `the frontier budget does not allow planning today (${funds.reason})` }
  }
  return null
}

/** `refillBlocker`'s reason alone: what a refused refill journals and returns. */
function refillBlock(ctx, state, tasks, target) {
  return refillBlocker(ctx, state, tasks, target)?.reason ?? null
}

/**
 * RR-9: why automatic planning cannot add work, when a person should hear of it; null when planning can run, or
 * need not (the ready queue is full, or dispatch is held, which `status` says itself). A full pending queue and
 * a wait for existing work to advance are reported only while nothing can move: no task is runnable, running or
 * gated. Read-only. `status`, the progress headline and the manager's snapshot show it (FLOW.md F25.5).
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[] }} options
 * @returns {{ code: string, reason: string, detail: string } | null} `detail`: the reason in plain words, with what lifts it
 */
export function planningBlocker(ctx, { state, tasks }) {
  const { roles, plan } = ctx.config
  if (roles.planner === null || !plan.auto || !discoveryReady(ctx)) return null
  const block = refillBlocker(ctx, state, tasks, plan.readyTarget)
  if (block === null || block.code === 'sufficient' || block.code === 'held') return null
  // Without a ready target no plan is due while planned work remains (`planDue`), so nothing is refused it.
  if (block.code === 'budget' && !plan.readyTarget && tasks.some(plannedWork)) return null
  if (block.code === 'pending-full' || block.code === 'waiting') {
    const moving = runnableTasks(tasks, ctx).length > 0 || tasks.some((task) => task.status === 'running' || task.status === 'gated')
    if (moving) return null
  }
  return { ...block, detail: PLANNING_WORDS[block.code](ctx, state) }
}

/** RR-9: each planning blocker in plain words, with what lifts it. */
const PLANNING_WORDS = Object.freeze({
  capped: (ctx, state) => `the planner failed ${state.roleFailures.plan} times in a row and stopped; answering its plan question gives it one more try, "ratchet resume" clears the count`,
  'asked-goal': () => 'planning waits for the answer to whether the goal is met',
  'asked-refusals': () => 'planning waits for the answer about plans whose tasks were refused',
  'pending-full': (ctx) => `nothing can run and the pending queue is full (plan.maxPending ${ctx.config.plan.maxPending}): the tasks in it wait on something`,
  waiting: () => 'nothing can run, and planning waits for the existing work to advance; "ratchet resume" ends the wait',
  // The limit, not the running count: a reason that changed with every call would be reworded on every cycle.
  budget: (ctx, state) => {
    const funds = budgetStatus(ctx, { runner: ctx.config.roles.planner, role: 'planner', state })
    const reserved = (ctx.config.budget.frontier.reserveCalls ?? 0) > 0 || (ctx.config.budget.frontier.reserveUsd ?? 0) > 0
    return `the day's frontier budget refuses the planner (its ${funds.reason === 'usd' ? 'dollar' : 'call'} limit${reserved ? ', less the reserve kept for reviews' : ''}); planning resumes when the UTC day rolls over`
  },
})

/** The check timeout a task gets when its record names none (section 5.1; the ledger's default). */
const DEFAULT_CHECK_TIMEOUT_SEC = 300

/**
 * The planned tasks whose admission never finished. Under `plan.approval: "contract-gate"` the contract
 * gate makes an admitted planned task `ready` at once and a refused one `rejected` (section 7.1), so a
 * task that is still `proposed` was stored by a plan whose gate an interruption cut short, unless it waits
 * for a person by design (`awaitsApproval`: the requirement auditor's, FLOW.md F4.5). Under `"human"`
 * approval a `proposed` task waits for `ratchet task approve` and none is listed.
 *
 * @param {object} ctx
 * @param {readonly object[]} tasks every task of the ledger
 * @returns {object[]} in dispatch order
 */
export function ungatedProposals(ctx, tasks) {
  if (approvalPolicy(ctx.config, 'plan') !== 'contract-gate') return []
  return orderTasks(tasks.filter((task) => task.status === 'proposed' && task.origin !== 'human' && !awaitsApproval(ctx.config, task)))
}

/**
 * Whether a plan is due (section 7.7).
 *
 * - `requested` (an audit's `replan` verdict, or `ratchet plan`): due whenever a planner is configured.
 * - Automatically (`plan.auto`): when no task of planned work (`plannedWork`: not maintenance, not an
 *   auditor's proposal) is `ready`, `running`, `gated` or `proposed`, no hold is active and the goal is not met, and (unless `plan.autoWhenEmpty`) the ledger is not empty; and not while the planner is capped (section 9.3: it failed
 *   `limits.roleRetries` times in a row and its question is open; an answer gives one more try, `ratchet resume`
 *   clears the count) or the day's budget would refuse the planner (RR-9).
 * - To finish an interrupted admission (`ungatedProposals`), whatever `plan.auto` says: under the same
 *   conditions, except that the proposed tasks are what is due.
 *
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[], requested?: boolean }} options
 * @returns {boolean}
 */
export function planDue(ctx, { state, tasks, requested = false }) {
  if (!discoveryReady(ctx)) return false
  const { roles, plan } = ctx.config
  if (roles.planner === null) return false
  if (requested) return true
  const ungated = ungatedProposals(ctx, tasks).length > 0
  if (!plan.auto && !ungated) return false
  if (!ungated && tasks.length === 0 && !plan.autoWhenEmpty) return false
  if (ungated) return !holdsActive(state) && state.goalMet === null && !roleCapped(ctx, state, 'plan')
  if (!plan.readyTarget && tasks.some(plannedWork)) return false
  return refillBlock(ctx, state, tasks, plan.readyTarget) === null
}

/**
 * The planned tasks the contract gate refused (QUALITY.md Q8, FLOW.md F16.2), for the next planner prompt: each
 * task refused for its own reason, newest first, with the gate's reason and detail, and the planned tasks that
 * fell with it only because they depend on it. A dependent never takes a refused task's place; the prompt
 * keeps as many refusals as fit its size (`brief.refusedSection`), the oldest cut first. A planned task held
 * because its check names a file that exists nowhere (FLOW.md F15.3, `check-missing`) is listed the same way
 * (`held`, NX-11): admission counts it as admitted, so without this the planner would never hear of it and
 * could repeat the defect plan after plan.
 * @param {object} ctx
 * @param {readonly object[]} tasks every task of the ledger
 * @returns {{ title: string, reason: string, detail: string, fellWith: string[], held: boolean }[]} newest first
 */
export function refusedTasks(ctx, tasks) {
  const held = (task) => task.status === 'blocked' && task.statusReason === 'check-missing'
  const rejected = tasks
    .filter((task) => (task.status === 'rejected' || held(task)) && task.origin === 'planner')
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  if (rejected.length === 0) return []
  const details = new Map()
  for (const event of ctx.journal.read()) {
    if (event.type === 'task.contract' && event.result !== 'admitted') details.set(event.taskId, typeof event.detail === 'string' ? event.detail : '')
  }
  // In the order they were planned (task ids), whatever order their refusals were written in.
  const dependents = rejected.filter((task) => isDependentRefusal(task.statusReason)).sort((a, b) => a.id.localeCompare(b.id))
  return rejected.filter((task) => !isDependentRefusal(task.statusReason)).map((task) => ({
    title: task.title,
    reason: task.statusReason,
    detail: held(task)
      ? `held, not run: its check names ${(task.checkMissing?.paths ?? []).join(', ')}, which exists nowhere: a check's protected files are delivered as its contract files`
      : details.get(task.id) ?? '',
    fellWith: dependents.filter((other) => (other.deps ?? []).includes(task.id)).map((other) => other.title),
    held: held(task),
  }))
}

/**
 * FLOW.md F3.5: what the planner is told about areas, or null when they do not count.
 * @param {object} ctx
 * @param {object[]} ledger every task
 * @returns {{ record: object | null, width: number, queues: Record<string, string> } | null}
 */
function plannerAreas(ctx, ledger) {
  if (!areasOn(ctx.config)) return null
  const record = loadAreas(ctx)
  const { parallel } = ctx.config
  const slots = parallel.pipeline === true ? Math.min(parallel.inFlight, parallel.max) : parallel.max
  const width = record === null ? slots : Math.max(1, Math.min(slots, record.areas.length))
  const queues = {}
  for (const area of record?.areas ?? []) {
    const mine = ledger.filter((task) => (task.area ?? null) === area.name && !['merged', 'superseded', 'rejected'].includes(task.status))
    const ready = mine.filter((task) => task.status === 'ready').length
    const running = mine.filter((task) => task.status === 'running').length
    queues[area.name] = mine.length === 0 ? 'nothing queued' : `${mine.length} open, ${ready} ready${running > 0 ? `, ${running} running` : ''}`
  }
  return { record, width, queues }
}

/**
 * FLOW.md F3.5: write the areas the planner proposed when the project has none and areas count; a proposal
 * that does not validate is not written (its tasks then wait for areas, and the next plan is asked again).
 * @returns {{ written: boolean, problems: { path: string, message: string }[] } | null} null when nothing was proposed or wanted
 */
function proposedAreas(ctx, proposal) {
  if (proposal === undefined || !areasOn(ctx.config) || loadAreas(ctx) !== null) return null
  try {
    setAreas(ctx, proposal, { by: 'planner' })
    return { written: true, problems: [] }
  } catch (error) {
    if (!isRatchetError(error, 'E_USAGE_AREA')) throw error
    return { written: false, problems: error.details.problems }
  }
}

/**
 * The task input `contract.submitTasks` takes, for one task of a plan. The check's timeout is the
 * planner's, bounded by `plan.timeoutSec`.
 * @param {object} config
 * @param {object} planned a task of a validated plan (`structured.readStructured`)
 * @param {{ commit: string | null, files: string[] }} contract its contract commit
 * @returns {object}
 */
function taskInput(config, planned, contract) {
  const input = {
    title: planned.title,
    goal: planned.goal,
    acceptance: planned.acceptance,
    ...(planned.element ? { element: planned.element } : {}),
    ...(planned.area ? { area: planned.area } : {}),
    ...(planned.requirements ? { requirements: planned.requirements } : {}),
    check: { ...planned.check, timeoutSec: plannedTimeout(config, planned).timeoutSec },
    ...(planned.look ? { look: planned.look } : {}),
    contract: { commit: contract.commit, files: contract.files },
    protected: planned.protected,
    scope: planned.scope,
    deps: planned.deps,
  }
  if (planned.priority !== undefined) input.priority = planned.priority
  return input
}

/**
 * The timeout a planned check is stored with: the planner's (or the ledger's default), at most
 * `plan.timeoutSec`.
 * @param {object} config
 * @param {object} planned a task of a validated plan
 * @returns {{ timeoutSec: number, lowered: string | null }} `lowered` says so when the planner asked for more
 */
function plannedTimeout(config, planned) {
  const asked = planned.check.timeoutSec ?? DEFAULT_CHECK_TIMEOUT_SEC
  const cap = agentTimeoutCap(config, 'planner')
  if (asked <= cap) return { timeoutSec: asked, lowered: null }
  return { timeoutSec: cap, lowered: `check.timeoutSec ${asked} was lowered to plan.timeoutSec (${cap})` }
}

/**
 * Finish the admission of planned tasks an interruption left `proposed` under contract-gate approval:
 * run the contract gate on each, a task after those it depends on, as their plan would have. No planner
 * runs; a new plan is made by a later call, when one is still due. Journals
 * `plan.result { n: null, result, tasks, admitted, rejected, resumed: true }` and counts the result toward
 * the role retry cap as a plan's result is counted.
 *
 * @param {object} ctx
 * @param {{ ungated: object[], state: object, signal: AbortSignal | null }} options
 * @returns {Promise<object>} shaped as the result of `runPlan`, with `ran: false` and `n: null`
 */
async function finishAdmission(ctx, { ungated, state, signal }) {
  const ids = ungated.map((task) => task.id)
  const base = { ran: false, n: null, tasks: [], admitted: 0, rejected: 0, ignored: 0, escalation: null, aborted: false }
  let gated
  try {
    gated = await admitTasks(ctx, ids, { signal })
  } catch (error) {
    if (isRatchetError(error, 'E_ABORTED')) return { ...base, result: 'aborted', detail: error.message, aborted: true }
    if (!isRatchetError(error, 'E_GIT')) throw error
    const detail = `git failed while the admission of the planned tasks ${ids.join(', ')} was finished: ${error.message}`
    ctx.journal.append('plan.result', { n: null, result: 'undetermined', tasks: 0, admitted: 0, rejected: 0, resumed: true })
    const cap = await noteRoleResult(ctx, { role: 'plan', failed: true, detail, state, signal })
    return { ...base, result: 'undetermined', detail, escalation: cap.escalation }
  }
  const tasks = gated.map((entry, index) => ({
    index: null, taskId: entry.taskId, title: ungated[index].title, admitted: entry.admitted, result: entry.result, detail: entry.detail, status: entry.status,
  }))
  const admitted = tasks.filter((entry) => entry.admitted).length
  const rejected = tasks.length - admitted
  const result = admitted > 0 ? 'admitted' : 'none-admitted'
  const detail = `no planner ran: the admission of ${ids.join(', ')}, which an interruption had left proposed, was finished first`
  ctx.journal.append('plan.result', { n: null, result, tasks: tasks.length, admitted, rejected, resumed: true })
  const cap = await noteRoleResult(ctx, { role: 'plan', failed: admitted === 0, detail, state, signal })
  return { ...base, result, detail, tasks, admitted, rejected, escalation: cap.escalation }
}

/**
 * FLOW.md F12: a plan that proposed no task while nothing can advance. Recorded with `result: "goal-claimed"`
 * and checked against the requirement audit; the planner ran as it should, so its retry count starts again.
 * @param {object} ctx
 * @param {{ n: number, record: object, recordFile: (name: string) => string, state: object, ledger: object[],
 *   proposal: object | null, findings: object | null, signal: AbortSignal | null, none: object }} plan
 * @returns {Promise<object>} shaped as the result of `runPlan`, with `claim: { decision, gaps }`
 */
async function goalClaimed(ctx, { n, record, recordFile, state, ledger, proposal, findings, signal, none }) {
  const claim = await checkGoalClaim(ctx, { n, state, tasks: ledger, findings, signal })
  if (claim.decision === 'aborted') return { ...none, ran: true, n, result: 'aborted', detail: 'the supervisor was interrupted while the claim was checked', aborted: true }
  const detail = claim.decision === 'handed-back'
    ? `the plan proposes no task; the requirement audit says ${claim.gaps.join(', ')} do not work yet: the next plan is asked for them`
    : 'the plan proposes no task; the owner is asked whether the goal is met'
  writeJson(recordFile('result.json'), { ...record, result: 'goal-claimed', detail, tasks: [], admitted: 0, rejected: 0, ignored: 0, claim: { decision: claim.decision, gaps: claim.gaps }, ...(proposal === null ? {} : { areas: proposal }) })
  ctx.journal.append('plan.result', { n, result: 'goal-claimed', tasks: 0, admitted: 0, rejected: 0 })
  await noteRoleResult(ctx, { role: 'plan', failed: false, detail, n, state, signal })
  return { ...none, ran: true, n, result: 'goal-claimed', detail, escalation: claim.escalation, claim: { decision: claim.decision, gaps: claim.gaps } }
}

/**
 * Run the planner (section 7.7): `ratchet plan`, or a plan that is due.
 *
 * The record goes to `plans/<n>/`: `planner.prompt.md`, `planner.out`, `planner.err`, `plan.json` (what
 * the planner wrote) and `result.json`. Journals `plan.result { n, result, tasks, admitted, rejected }`:
 *
 * | `result` | Meaning |
 * |---|---|
 * | `admitted` | at least one task passed the contract gate |
 * | `waiting` | a refill returned an empty plan while existing work can advance |
 * | `none-admitted` | the plan was read, and no task of it was admitted |
 * | `goal-claimed` | FLOW.md F12, with `goalClaims.mode: "check"`: the plan proposes no task and nothing can advance |
 * | `linked` | FLOW.md F14, with `requirementLinks.mode: "ask"`: no task admitted, at least one valid link made or already recorded |
 * | `refused` | FLOW.md F16: the plan has tasks and the contract gate refused every one; not a runner failure |
 * | `undetermined` | no parseable plan, a planner that did not end normally, or git failed |
 *
 * `none-admitted` (a plan of no task) and `undetermined` count toward the role retry cap (`state.roleFailures.plan`);
 * `refused` counts toward `plan.maxRefusedPlans` instead (FLOW.md F16), and the runner's count starts again. A plan
 * the frontier budget does not allow does not start and is not counted (`result: "blocked"`). Only the
 * first `plan.maxTasks` tasks of a plan are used.
 *
 * When `ungatedProposals` lists tasks, this call only finishes their admission (`ran: false`, `n: null`,
 * the journal entry carries `resumed: true`) and runs no planner.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @param {object | null} [options.state] the caller's state document, kept in step with the file
 * @param {object[] | null} [options.tasks] every task, for the task table (default: read from disk)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ ran: boolean, n: number | null, result: string, detail: string, tasks: object[], admitted: number,
 *   rejected: number, ignored: number, escalation: object | null, aborted: boolean }>} `tasks`: one entry per
 *   task of the plan that was used, `{ index, taskId, title, admitted, result, detail, status }`; `ignored`:
 *   tasks beyond `plan.maxTasks`
 * @throws {RatchetError} `E_PRECONDITION_NO_PLANNER` (exit 3) when `roles.planner` is not set;
 *   `E_PRECONDITION_NO_INTEGRATION`; `E_INTEGRITY_VIOLATION`; `E_LOCK_LOST`
 */
export async function runPlan(ctx, { state = null, tasks = null, signal = null, split = null, findings = null, guidance = null, operator = null, refill = false } = {}) {
  const runner = ctx.config.roles.planner
  if (runner === null) throw new RatchetError('E_PRECONDITION_NO_PLANNER', 'no planner is configured: set roles.planner to a runner', {})
  const none = { ran: false, n: null, result: 'blocked', detail: '', tasks: [], admitted: 0, rejected: 0, ignored: 0, escalation: null, aborted: false }
  if (!discoveryReady(ctx)) return { ...none, detail: 'Product planning or client element review is needed; use ratchet discovery show.' }
  const current = state ?? loadState(ctx)
  // FLOW.md F16.3: an answered question about refused plans starts their count again.
  settleAnsweredRefusals(ctx, current)
  const ungated = split === null ? ungatedProposals(ctx, loadTasks(ctx)) : []
  if (ungated.length > 0) return finishAdmission(ctx, { ungated, state: current, signal })
  const ledger = tasks ?? loadTasks(ctx)
  const pending = ledger.filter((task) => PLANNED_WORK.includes(task.status)).length
  const maxTasks = refill ? Math.min(ctx.config.plan.maxTasks, ctx.config.plan.maxPending - pending) : ctx.config.plan.maxTasks
  if (refill) {
    const blocked = refillBlock(ctx, current, ledger, guidance ? ctx.config.manager.readyTarget : ctx.config.plan.readyTarget)
    if (blocked) return { ...none, detail: blocked }
  }
  // Section 7.8: a split is about one blocked task; what the planner hears about it.
  const splitTask = split === null ? null : loadTask(ctx, split.taskId)
  const splitInput = splitTask === null ? null : {
    task: splitTask,
    feedback: splitTask.attempts.slice(-Math.max(1, ctx.config.sizing.splitAfter)).map((attempt) => attempt.feedback).filter((text) => typeof text === 'string' && text.trim() !== ''),
    prerequisites: split.prerequisites ?? [],
  }
  const funds = budgetStatus(ctx, { runner, role: 'planner', state: current })
  if (!funds.available) {
    journalBudgetBlock(ctx, { role: 'planner', runner, reason: funds.reason })
    return { ...none, detail: `the frontier budget does not allow starting ${runner} today (${funds.reason})` }
  }
  const tip = current.integration ?? await ctx.git.resolveRef(integrationRef(ctx.config))
  if (tip === null) {
    throw new RatchetError('E_PRECONDITION_NO_INTEGRATION', `the integration branch ${ctx.config.integrationBranch} does not exist; run "ratchet init"`, {})
  }

  const n = nextRecordNumber(ctx.paths.plansDir())
  const dir = ensureDir(ctx.paths.planDir(n))
  const recordFile = (name) => join(dir, name)
  const record = { n, at: ctx.clock.iso(), runner, integration: tip }
  const { goal, decisions, lessons } = projectTexts(ctx, { role: 'planner' })
  const undetermined = async (detail, extra = {}) => {
    writeJson(recordFile('result.json'), { ...record, result: 'undetermined', detail, ...extra })
    ctx.journal.append('plan.result', { n, result: 'undetermined', tasks: 0, admitted: 0, rejected: 0 })
    const cap = await noteRoleResult(ctx, { role: 'plan', failed: true, detail, n, state: current, signal })
    return { ...none, ran: true, n, result: 'undetermined', detail, escalation: cap.escalation }
  }

  let role
  try {
    role = await runFreshRole(ctx, {
      role: 'planner',
      runner,
      commit: tip,
      output: 'plan',
      purpose: 'plan',
      subject: 'prompt',
      recordFile,
      state: current,
      signal,
      prompt: async () => plannerPrompt({
        testsSlice: await plannerSlice(ctx),
        goal: [
          goal,
          guidance ? '\n\nManager guidance (a hypothesis, not a requirement change):\n' + JSON.stringify(guidance) : '',
          // Section 11.6: the human's guidance for this plan, labelled as the manager's is.
          operator ? '\n\nOperator guidance (a hypothesis, not a requirement change):\n' + operator : '',
        ].join(''),
        decisions, lessons,
        taskTable: taskTable(ledger),
        maxTasks,
        setup: ctx.config.project.setup.cmd,
        protectedGlobs: ctx.config.project.protected,
        budget: ctx.config.roles.worker.length === 0 ? '' : budgetText(workBudget(ctx, { runner: ctx.config.roles.worker[0] }), { attemptSeconds: ctx.config.limits.attemptSeconds, audience: 'planner' }),
        split: splitInput,
        findings: split === null ? findings : null,
        refused: refusedTasks(ctx, ledger),
        limits: ctx.config.plan.limits,
        areas: plannerAreas(ctx, ledger),
        claim: split === null ? claimSection(ctx, current, ledger) : null,
        requirements: plannerRequirements(ctx),
      }),
      // The contract commits are built while the planner's directory still exists: each holds exactly the
      // files its task lists, read from that directory.
      use: async ({ cwd, value }) => {
        const contracts = []
        for (const planned of value.tasks.slice(0, maxTasks)) contracts.push(await contractFromDirectory(ctx, { dir: cwd, files: planned.contractFiles }))
        return contracts
      },
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return undetermined(`git failed while the planner ran: ${error.message}`)
  }
  if (role.text !== null) writeAtomic(recordFile('plan.json'), role.text)
  if (role.blocked !== null) {
    writeJson(recordFile('result.json'), { ...record, result: 'blocked', detail: role.detail })
    return { ...none, n, detail: role.detail }
  }
  if (role.aborted) return { ...none, ran: true, n, result: 'aborted', detail: role.detail, aborted: true }
  if (role.state !== 'ok') return undetermined(role.detail, { reason: role.reason, problems: role.problems })

  // FLOW.md F3.5: areas the planner proposed, when the project has none, are validated and written here.
  const proposal = proposedAreas(ctx, role.value.areas)
  const planned = role.value.tasks.slice(0, maxTasks)
  const ignored = role.value.tasks.length - planned.length
  const contracts = role.used
  // FLOW.md F14.3: the plan's links to accepted work, recorded before its tasks, each judged on its own.
  const linked = linksOn(ctx.config) && splitTask === null && (role.value.links ?? []).length > 0
    ? addLinks(ctx, role.value.links, { by: 'planner', plan: n, tasks: ledger })
    : null
  const linksCount = linked === null ? 0 : linked.made.length + linked.existing.length
  const linkRecord = linked === null ? {} : { links: { made: linked.made.map((link) => link.n), existing: linked.existing, refused: linked.refused } }
  let submitted
  try {
    submitted = await submitTasks(ctx, planned.map((task, index) => taskInput(ctx.config, task, contracts[index])), { origin: 'planner', indexDeps: true, signal })
  } catch (error) {
    if (isRatchetError(error, 'E_ABORTED')) return { ...none, ran: true, n, result: 'aborted', detail: error.message, aborted: true }
    if (!isRatchetError(error, 'E_GIT')) throw error
    return undetermined(`git failed while the planned tasks were admitted: ${error.message}`)
  }

  const results = submitted.map((entry, index) => {
    const item = planned[index]
    let { admitted, result, detail, status } = entry
    // An item that failed validation on its own (a path that breaks the rule for agent-supplied paths, a
    // "#n" that names no other task of the plan) is refused by the contract gate. Should one ever get
    // past it, it is withdrawn here: no task may come out of such an item.
    if (!item.valid && admitted) {
      const stored = loadTask(ctx, entry.taskId)
      if (canTransition(stored.status, 'superseded')) status = transitionTask(ctx, entry.taskId, 'superseded', { reason: 'plan-item-invalid' }).status
      admitted = false
      result = 'invalid'
      detail = item.problems.join('; ')
      ctx.log('error', `task ${entry.taskId} came from a plan item that failed validation (${detail}) and was withdrawn`)
    }
    const skipped = contracts[index].skipped
    const { lowered } = plannedTimeout(ctx.config, item)
    return {
      index: item.index,
      taskId: entry.taskId,
      title: item.title,
      admitted,
      result,
      detail: [detail, ...item.problems, ...skipped.map((skip) => `${skip.path}: ${skip.reason}`), lowered ?? ''].filter((part) => part !== '').join('; '),
      status,
      // FLOW.md F14.2: what the task says it serves.
      ...(linksOn(ctx.config) ? { requirements: item.requirements ?? [], ...(item.noRequirement ? { noRequirement: item.noRequirement } : {}) } : {}),
    }
  })
  const admitted = results.filter((entry) => entry.admitted).length
  const rejected = results.length - admitted
  const advancing = runnableTasks(ledger, ctx).length > 0 || ledger.some((task) => ['running', 'gated'].includes(task.status))
  const waiting = refill && planned.length === 0 && advancing
  // FLOW.md F12.1: a plan of no task, with nothing left to advance (a refill's or `ratchet plan`'s), says the goal is met.
  if (claimsOn(ctx.config) && splitTask === null && role.value.tasks.length === 0 && !advancing) {
    return goalClaimed(ctx, { n, record: { ...record, ...linkRecord, ...(findings === null ? {} : { audit: findings.n }) }, recordFile, state: current, ledger: loadTasks(ctx), proposal, findings, signal, none })
  }
  if (admitted > 0) {
    clearGoalClaim(ctx, current, n)
    clearRefusals(ctx, current, n)
  }
  // FLOW.md F16.1: tasks written and every one refused by the contract gate: the plan worked, its tasks did not
  // pass. Counted on its own, never as a runner failure.
  const refused = admitted === 0 && results.length > 0
  // FLOW.md F14.3: a plan that only linked accepted work did what it could; it is not a failed plan.
  const result = admitted > 0 ? 'admitted' : refused ? 'refused' : waiting ? 'waiting' : linksCount > 0 ? 'linked' : 'none-admitted'
  const detail = waiting ? 'existing work can advance before planning again' : admitted > 0 ? '' : refused ? `none of the ${results.length} planned tasks passed the contract gate` : linksCount > 0 ? `the plan links accepted work (${linksCount} link${linksCount === 1 ? '' : 's'}, including links already recorded) and admits no task` : 'the plan proposes no task'
  // Section 7.8: the split task waits for what its split admitted, then runs again from a clean count.
  let splitDone = null
  if (splitTask !== null && admitted > 0) {
    const added = results.filter((entry) => entry.admitted).map((entry) => entry.taskId)
    const stored = loadTask(ctx, splitTask.id)
    if (stored.status === 'blocked' && stored.statusReason === 'needs-split') {
      transitionTask(ctx, splitTask.id, 'ready', {
        reason: 'split',
        by: 'split',
        change: (task) => Object.assign(task, resetForRetry(task), { deps: [...new Set([...task.deps, ...added])] }),
      })
      splitDone = added
    }
  }
  // Section 7.6: the ready tasks a critical audit finding named wait for what this plan admitted.
  const heldBack = []
  if (splitTask === null && findings !== null && admitted > 0) {
    const added = results.filter((entry) => entry.admitted).map((entry) => entry.taskId)
    const byId = new Map(loadTasks(ctx).map((task) => [task.id, task]))
    // A planned task that (through its own deps) waits for a named task cannot also be waited for by it.
    const reaches = (from, target, seen = new Set()) => {
      if (from === target) return true
      if (seen.has(from)) return false
      seen.add(from)
      return (byId.get(from)?.deps ?? []).some((dep) => reaches(dep, target, seen))
    }
    for (const id of findings.named ?? []) {
      if (added.includes(id)) continue
      let stored
      try {
        stored = loadTask(ctx, id)
      } catch (error) {
        if (isRatchetError(error, 'E_NOT_FOUND_TASK')) continue
        throw error
      }
      if (stored.status !== 'ready') continue
      const missing = added.filter((dep) => !stored.deps.includes(dep) && !reaches(dep, id))
      if (missing.length === 0) continue
      updateTask(ctx, id, (task) => Object.assign(task, { deps: [...task.deps, ...missing] }))
      ctx.journal.append('task.deps', { taskId: id, added: missing, by: 'audit' })
      heldBack.push(id)
    }
  }
  writeJson(recordFile('result.json'), { ...record, ...linkRecord, result, detail, tasks: results, admitted, rejected, ignored, ...(splitTask === null ? {} : { split: splitTask.id }), ...(findings === null ? {} : { audit: findings.n, heldBack }), ...(proposal === null ? {} : { areas: proposal }) })
  ctx.journal.append('plan.result', { n, result, tasks: results.length, admitted, rejected, ...(splitTask === null ? {} : { split: splitTask.id, deps: splitDone ?? [] }) })
  if (waiting) {
    changeState(ctx, current, (stored) => { stored.planWait = { key: queueKey(ctx, current, ledger), n } })
    return { ...none, ran: true, n, result, detail }
  }
  const cap = await noteRoleResult(ctx, { role: 'plan', failed: admitted === 0 && linksCount === 0 && !refused, detail, n, state: current, signal })
  const refusal = refused ? await noteRefusedPlan(ctx, current, { n, results, signal }) : null
  return { ran: true, n, result, detail, tasks: results, admitted, rejected, ignored, escalation: refusal?.escalation ?? cap.escalation, aborted: false }
}

/**
 * Tasks waiting for a split (section 7.8): `blocked` with reason `needs-split`, and no open
 * `task-too-large` escalation (the human has the question then). None while the planner is capped or the budget
 * would refuse it (RR-9).
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @param {object | null} [state] the state to judge the planner by (default: read from disk)
 * @returns {object[]} in dispatch order
 */
export function splitsDue(ctx, tasks, state = null) {
  // RR-9: a planner that is capped or out of budget cannot split; the tasks wait instead of each opening a
  // task-too-large question that would outlive the cap (the planner's own question, or the budget notice, says why).
  const current = state ?? loadState(ctx)
  if (roleCapped(ctx, current, 'plan')) return []
  const runner = ctx.config.roles.planner
  if (runner !== null && !budgetStatus(ctx, { runner, role: 'planner', state: current }).available) return []
  const asked = new Set(openEscalations(ctx, { kind: 'task-too-large' }).map((escalation) => escalation.taskId))
  return orderTasks(tasks.filter((task) => task.status === 'blocked' && task.statusReason === 'needs-split' && !asked.has(task.id)))
}

/**
 * The prerequisites the supervisor confirmed for a task in its sizer review (section 7.8), newest review.
 * @param {object} ctx
 * @param {string} taskId
 * @returns {string[]}
 */
function confirmedPrerequisites(ctx, taskId) {
  const event = lastJournalEvent(ctx, (entry) => entry.type === 'sizing.result' && entry.taskId === taskId)
  return Array.isArray(event?.confirmed) ? event.confirmed.filter((claim) => typeof claim === 'string') : []
}

/**
 * Split one task that did not fit (section 7.8): run the planner in split mode. When it admits nothing,
 * or cannot run (no planner, role capped, budget), open one `task-too-large` escalation; the task stays
 * `blocked`.
 * @param {object} ctx
 * @param {{ taskId: string, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<{ taskId: string, result: string, admitted: number, deps: string[], escalation: object | null, aborted: boolean }>}
 */
export async function runSplit(ctx, { taskId, state = null, signal = null }) {
  const current = state ?? loadState(ctx)
  const ask = async (detail) => {
    const task = loadTask(ctx, taskId)
    const escalation = await openEscalation(ctx, { ...taskEscalation({ kind: 'task-too-large', task, attempt: task.attempts.at(-1)?.n ?? null, detail }), signal })
    return { taskId, result: 'escalated', admitted: 0, deps: [], escalation, aborted: false }
  }
  if (ctx.config.roles.planner === null) return ask('no planner is configured (roles.planner)')
  if (roleCapped(ctx, current, 'plan')) return ask('the planner failed too many times in a row and is capped while its plan question is open')
  const plan = await runPlan(ctx, { state: current, signal, split: { taskId, prerequisites: confirmedPrerequisites(ctx, taskId) } })
  if (plan.aborted) return { taskId, result: 'aborted', admitted: 0, deps: [], escalation: null, aborted: true }
  if (plan.admitted > 0) {
    return { taskId, result: 'split', admitted: plan.admitted, deps: plan.tasks.filter((entry) => entry.admitted).map((entry) => entry.taskId), escalation: null, aborted: false }
  }
  return ask(plan.detail || `the split plan admitted no task (${plan.result})`)
}
