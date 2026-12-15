/**
 * The run order of ready tasks (WRK-3) and the run state with its single idle reason (PRODUCT NOW-5,
 * ARCHITECTURE §5.3). Computed from the records only; no model writes any of it.
 */

import type {
  Activity,
  IdleReason,
  Question,
  RunOrder,
  RunOrderEntry,
  RunState,
  RunStateCode,
  StateRecord,
  Supervisor,
  Task,
} from '@ratchet-ui/shared'
import { matchAny } from '../../ratchet/globs.ts'
import type { DiscoveryView, ElementGate } from '../../ratchet/read/discovery.ts'
import type { EntryCheck } from './journal-facts.ts'

/** Activity kinds that run an agent (a model), as opposed to a command or a step of the supervisor. */
export const AGENT_KINDS = new Set([
  'worker',
  'verify',
  'plan',
  'split',
  'sizing',
  'audit',
  'coach',
  'manager',
  'canary',
])

/** No worker for this long, and the page says why (NOW-5). */
export const IDLE_AFTER_MS = 60_000

const DONE = new Set(['accepted', 'merged', 'satisfied'])

/** The task that stands for a dependency: itself, or the task that replaced it (`ledger.mjs` dependencyState). */
function effectiveTask(id: string, tasks: ReadonlyMap<string, Task>, seen = new Set<string>()): Task | null {
  const task = tasks.get(id)
  if (task === undefined || seen.has(id)) return null
  seen.add(id)
  if (task.status === 'superseded' && task.replacementTaskId !== null)
    return effectiveTask(task.replacementTaskId, tasks, seen)
  return task
}

/**
 * `parallel.serializePaths` and the tasks whose flow is in progress now (their try, review or integration
 * runs): a ready task that could edit such a path waits while one of them could too (`tick.mjs` startOne).
 */
export interface SharedPaths {
  paths: readonly string[]
  flowing: readonly string[]
}

/**
 * Why Ratchet will not start a task of a product with a discovery plan (`discovery.mjs` discoveryTaskProblems
 * with `dispatch`, which `ledger.mjs` applies to every ready task), in its words; null when nothing stops it.
 */
export function discoveryProblem(
  task: Pick<Task, 'element' | 'elementRevision' | 'acceptance'>,
  gates: ReadonlyMap<string, ElementGate> | null,
): string | null {
  if (gates === null) return 'the client has not approved the product plan'
  const e = task.element === null ? undefined : gates.get(task.element)
  if (e === undefined) return 'task must name an approved review element'
  if (e.pending) return `${e.title}: specification changes need client approval`
  if (task.elementRevision !== e.revision && (e.legacyRevision == null || task.elementRevision !== e.legacyRevision))
    return `${e.title}: task uses an older specification; replan it`
  if (task.acceptance.length === 0)
    return `${e.title}: define what this implementation task independently proves; client criteria remain on the element`
  if (e.reviewPending) return `${e.title}: the preserved preview is waiting for client feedback`
  if (e.accepted) return `${e.title}: already accepted by the client; request changes before revisiting it`
  const dep = e.dependsOn.find((id) => gates.get(id)?.accepted !== true)
  return dep === undefined ? null : `${e.title}: client review of ${dep} is still needed`
}

/**
 * Ready tasks in the order Ratchet would start them (priority, creation time, id; tasks that failed since the
 * last progress go last while the no-progress notice stands), each eligible one with its position and each
 * other one with what it waits for; then the blocked and failed tasks with the question they wait on.
 */
export function runOrderOf(
  tasks: ReadonlyMap<string, Task>,
  state: StateRecord | null,
  questions: readonly Question[] = [],
  entryChecks: ReadonlyMap<string, EntryCheck> = new Map(),
  discovery: DiscoveryView | null = null,
  shared: SharedPaths = { paths: [], flowing: [] },
): RunOrder {
  const canEdit = (task: Task, path: string) => task.scope.length === 0 || matchAny(task.scope, path)
  const flowing = shared.flowing.flatMap((id) => tasks.get(id) ?? [])
  const compare = (a: string | null, b: string | null) => (a === b ? 0 : (a ?? '') < (b ?? '') ? -1 : 1)
  const ready = [...tasks.values()]
    .filter((task) => task.status === 'ready')
    .sort((a, b) => a.priority - b.priority || compare(a.createdAt, b.createdAt) || compare(a.id, b.id))
  const noProgress = state?.notices.some((notice) => notice.kind === 'no-progress') ?? false
  const failing = new Set(noProgress ? (state?.failedTasksSinceProgress ?? []) : [])
  const ordered = [...ready.filter((task) => !failing.has(task.id)), ...ready.filter((task) => failing.has(task.id))]
  let position = 0
  const entries: RunOrderEntry[] = ordered.map((task) => {
    // A superseded dependency is waited for through its replacement, which is the task to name (as Ratchet does).
    const waiting = task.deps
      .map((dep) => ({ dep, effective: effectiveTask(dep, tasks) }))
      .filter(({ effective }) => !DONE.has(effective?.status ?? ''))
      .map(({ dep, effective }) => effective?.id ?? dep)
    if (waiting.length > 0)
      return { taskId: task.id, position: null, waitsFor: { kind: 'dependencies', taskIds: waiting, detail: null } }
    const product = discovery === null ? null : discoveryProblem(task, discovery.gates)
    if (product !== null)
      return { taskId: task.id, position: null, waitsFor: { kind: 'discovery', taskIds: [], detail: product } }
    // A path two flows may not both edit, which a task in flight can edit: wait until that flow ends.
    for (const path of shared.paths) {
      const holders = flowing.filter((other) => other.id !== task.id && canEdit(other, path))
      if (holders.length > 0 && canEdit(task, path))
        return {
          taskId: task.id,
          position: null,
          waitsFor: { kind: 'shared-file', taskIds: holders.map((holder) => holder.id), detail: path },
        }
    }
    // Ratchet runs a task's entry command on integration before it starts it; one that did not pass on the
    // current integration commit keeps the task out of line until integration moves (`tick.mjs` pickBatch).
    const entry = task.entry === null ? undefined : entryChecks.get(task.id)
    if (entry !== undefined && entry.state !== 'pass' && entry.commit !== null && entry.commit === state?.integration)
      return { taskId: task.id, position: null, waitsFor: { kind: 'entry-check', taskIds: [], detail: entry.detail } }
    position += 1
    return { taskId: task.id, position, waitsFor: null }
  })
  const open = questions.filter((question) => question.status === 'open' && question.taskId !== null)
  for (const task of tasks.values()) {
    if (task.status !== 'blocked' && task.status !== 'failed') continue
    const question = open.find((candidate) => candidate.taskId === task.id)
    entries.push({
      taskId: task.id,
      position: null,
      waitsFor: { kind: 'question', taskIds: [], detail: question?.id ?? null },
    })
  }
  return { entries }
}

export interface RunStateInput {
  supervisor: Supervisor
  activities: readonly Activity[]
  runOrder: RunOrder
  now: Date
  /** When a worker was last seen running (an activity, or the end of its try); null: never. */
  lastWorkerAt: string | null
  /** When this server began to watch the project: idleness before it is not known. */
  watchingSince: string
  /** The schedule's interval, when its timer unit is known. */
  scheduleIntervalSec: number | null
  /** How long without a worker before a reason is stated (default `IDLE_AFTER_MS`). */
  idleAfterMs?: number
  /** Per role, the latest invocation Ratchet did not start for lack of frontier budget (journal `budget.block`). */
  budgetBlocks?: ReadonlyMap<string, { at: string; day: string | null }>
  /** What one more planner call needs (`budget.mjs` chargeBudget): null when the planner's runner is not a frontier one. */
  plannerBudget?: PlannerBudget | null
}

/**
 * Ratchet's limits for the planner, the worker and the auditor: the day's caps minus the reserve kept for the
 * reviewer, the coach and the manager, and the cost one call is assumed to have.
 */
export interface PlannerBudget {
  maxCalls: number
  maxUsd: number
  assumeUsdPerCall: number
}

/** `budget.mjs` USD_EPSILON. */
const USD_EPSILON = 1e-9

/** How long without a cycle means the schedule is not running: three intervals (at least 2 min), else 10 min. */
export function scheduleGraceMs(intervalSec: number | null): number {
  return intervalSec === null ? 600_000 : Math.max(120_000, 3 * intervalSec * 1000)
}

const at = (iso: string | null | undefined) => (typeof iso === 'string' ? Date.parse(iso) : Number.NaN)

/** Why no worker is running, by a fixed precedence: exactly one reason (NOW-5). */
export function idleReasonOf(input: RunStateInput): { reason: IdleReason; detail: string | null } {
  const { supervisor, activities, runOrder, now } = input
  const lock = supervisor.lock
  if (supervisor.halted !== null) return { reason: 'stopped', detail: supervisor.halted.reason }
  if (lock?.stale)
    return { reason: 'stuck', detail: `process ${lock.pid}, last heartbeat ${lock.heartbeatAt ?? 'never'}` }
  if (supervisor.paused !== null) return { reason: 'paused', detail: supervisor.paused.by }
  const hold = supervisor.holds[0]
  if (hold !== undefined) return { reason: 'held', detail: hold.kind }
  if (lock !== null && lock.mode === 'cli')
    return { reason: 'command-holds-lock', detail: `a ratchet command (process ${lock.pid})` }
  if (lock !== null) {
    const kinds = new Set(activities.map((activity) => activity.kind))
    if (kinds.has('plan') || kinds.has('split') || kinds.has('sizing'))
      return { reason: 'planner-running', detail: null }
    // Only the activity: `state.manager.running` stays set after a manager that was killed.
    if (kinds.has('manager')) return { reason: 'manager-running', detail: null }
    if (kinds.has('verify') || kinds.has('canary')) return { reason: 'reviewer-running', detail: null }
    if (kinds.has('regression')) return { reason: 'suite-running', detail: null }
    if (kinds.has('baseline')) return { reason: 'baseline-running', detail: null }
    return { reason: 'cycle-busy', detail: activities[0]?.kind ?? null }
  }
  const eligible = runOrder.entries.some((entry) => entry.position !== null)
  const waiting = runOrder.entries.filter((entry) => entry.waitsFor !== null)
  const budget = supervisor.budget
  // Ratchet journals `budget.block` when it does not start a frontier invocation for lack of budget
  // (`budget.mjs` chargeBudget); one in the last cycle, for today's budget, says why nothing started then.
  const lastStart = at(supervisor.lastCycle?.startedAt)
  const blockedNow = (role: string) => {
    const block = input.budgetBlocks?.get(role)
    return (
      block !== undefined &&
      Number.isFinite(lastStart) &&
      at(block.at) >= lastStart &&
      (block.day === null || budget.day === null || block.day === budget.day)
    )
  }
  // One more planner call would not fit (`budget.mjs` exceeded, under the planner's limits).
  const planner = input.plannerBudget
  const plannerOut =
    planner != null &&
    (budget.calls + 1 > planner.maxCalls || budget.usd + planner.assumeUsdPerCall > planner.maxUsd + USD_EPSILON)
  // Budget spent: a task in line that the budget did not let start, or nothing to do and no budget to plan more.
  // A task that waits for something else (an answer, a dependency) is the reason instead, and is named.
  if (
    (eligible && blockedNow('worker')) ||
    (!eligible && waiting.length === 0 && (blockedNow('planner') || plannerOut))
  ) {
    return { reason: 'budget-spent', detail: `${budget.calls} calls, $${budget.usd.toFixed(2)}` }
  }
  const last = supervisor.lastCycle
  const lastAt = last === null ? at(input.watchingSince) : at(last.endedAt ?? last.startedAt)
  if (now.getTime() - lastAt > scheduleGraceMs(input.scheduleIntervalSec)) {
    return {
      reason: 'not-scheduled',
      detail: last === null ? null : `the last cycle ended ${last.endedAt ?? last.startedAt}`,
    }
  }
  // A task in line and no cycle running (no lock): it starts at the next cycle, when the schedule says.
  if (eligible) {
    const first = runOrder.entries.find((entry) => entry.position === 1)?.taskId ?? null
    const next = supervisor.schedule?.nextRunAt ?? null
    return {
      reason: 'between-cycles',
      detail: [first, next === null ? null : `next cycle ${next}`].filter(Boolean).join(', ') || null,
    }
  }
  return {
    reason: 'nothing-eligible',
    detail: waiting.length === 0 ? null : waiting.map((entry) => entry.taskId).join(', '),
  }
}

export function runStateOf(input: RunStateInput): RunState {
  const { supervisor, activities, now } = input
  const agents = activities.filter((activity) => AGENT_KINDS.has(activity.kind)).length
  const workerRunning = activities.some((activity) => activity.kind === 'worker')
  // Idleness counts from the later of the last worker seen and the start of watching (whichever are known).
  const known = [at(input.lastWorkerAt), at(input.watchingSince)].filter((time) => Number.isFinite(time))
  const lastWorker = known.length === 0 ? now.getTime() : Math.max(...known)
  const idle = !workerRunning && now.getTime() - lastWorker >= (input.idleAfterMs ?? IDLE_AFTER_MS)
  const reason = idle ? idleReasonOf(input) : null
  const lock = supervisor.lock
  let state: RunStateCode
  let since: string | null
  if (supervisor.halted !== null) [state, since] = ['stopped', supervisor.halted.at]
  // A lock without a sign of life is never "working", whatever its holder last said it was doing (NOW-5, NOW-6).
  else if (lock?.stale) [state, since] = ['stuck', lock.heartbeatAt]
  // Any activity of a live holder is work, an agent's or a command's (a check, the integration, the suite).
  else if (activities.length > 0)
    [state, since] = [
      'working',
      activities
        .map((activity) => activity.startedAt)
        .filter((s) => s !== null)
        .sort()[0] ?? null,
    ]
  else if (supervisor.paused !== null) [state, since] = ['paused', supervisor.paused.at]
  else if (supervisor.holds.length > 0) [state, since] = ['held', supervisor.holds[0]?.since ?? null]
  else if (reason?.reason === 'not-scheduled') [state, since] = ['not-scheduled', supervisor.lastCycle?.endedAt ?? null]
  else [state, since] = ['idle', supervisor.lastCycle?.endedAt ?? null]
  return { state, since, idleReason: reason?.reason ?? null, detail: reason?.detail ?? null, agents }
}
