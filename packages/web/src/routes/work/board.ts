/**
 * The board and list (WRK-3…8) as pure functions: columns in run order, the one priority that moves a ready
 * task to a chosen place (WRK-4), which actions apply to a task, what an action will do in words before it
 * runs and what it did after (WRK-7), and the admission result of a new task in words (WRK-8).
 */
import {
  type ActionName,
  type ActionSpec,
  BOARD_COLUMN_OF,
  BOARD_COLUMNS,
  type BoardColumn,
  type RunOrder,
  type RunOrderEntry,
  type TaskStatus,
  type TaskSummary,
} from '@ratchet-ui/shared'
import { appendTo } from '../../lib/group.ts'

export interface BoardCard {
  task: TaskSummary
  /** Place in the run order (1 starts next), or null when the task cannot start now. */
  position: number | null
  waitsFor: RunOrderEntry['waitsFor']
}

export interface BoardLane {
  column: BoardColumn
  cards: BoardCard[]
}

export const columnOf = (status: string): BoardColumn => BOARD_COLUMN_OF[status as TaskStatus] ?? 'blocked'

/** Tasks by board column; the ready column in run order, every other column newest change first. */
export function boardLanes(tasks: Iterable<TaskSummary>, runOrder: RunOrder | null): BoardLane[] {
  const entries = new Map((runOrder?.entries ?? []).map((entry, index) => [entry.taskId, { entry, index }]))
  const lanes = new Map<BoardColumn, BoardCard[]>(BOARD_COLUMNS.map((column) => [column, []]))
  for (const task of tasks) {
    const found = entries.get(task.id)
    lanes
      .get(columnOf(task.status))
      ?.push({ task, position: found?.entry.position ?? null, waitsFor: found?.entry.waitsFor ?? null })
  }
  for (const [column, cards] of lanes) {
    if (column === 'ready') {
      const rank = (card: BoardCard) => entries.get(card.task.id)?.index ?? Number.MAX_SAFE_INTEGER
      cards.sort((a, b) => rank(a) - rank(b) || compareDispatch(a.task, b.task))
    } else cards.sort((a, b) => String(b.task.updatedAt ?? '').localeCompare(String(a.task.updatedAt ?? '')))
  }
  return BOARD_COLUMNS.map((column) => ({ column, cards: lanes.get(column) ?? [] }))
}

type Dispatchable = Pick<TaskSummary, 'id' | 'priority' | 'createdAt'>

/** Ratchet's dispatch order (`ledger.mjs:orderTasks`): priority, then creation time, then id. */
export function compareDispatch(a: Dispatchable, b: Dispatchable): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  const ca = a.createdAt ?? ''
  const cb = b.createdAt ?? ''
  if (ca !== cb) return ca < cb ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** The ready column's order after moving `taskId` to `index` (0 = first), as the user dropped it. */
export function orderAfterMove(order: readonly string[], taskId: string, index: number): string[] {
  const rest = order.filter((id) => id !== taskId)
  const at = Math.max(0, Math.min(index, rest.length))
  return [...rest.slice(0, at), taskId, ...rest.slice(at)]
}

/**
 * The one priority that puts `taskId` at `index` of the ready tasks under Ratchet's dispatch order, changing
 * no other task (WRK-4: one confirmed change issues one command). Null when no single priority can.
 * `rest` is the sorted queue without the moving task. Priorities stay at 0 or above.
 */
export function priorityForPosition(moving: Dispatchable, rest: readonly Dispatchable[], index: number): number | null {
  const at = Math.max(0, Math.min(index, rest.length))
  const above = rest[at - 1]
  const below = rest[at]
  if (!above && !below) return moving.priority
  // Any integer strictly inside the gap fits. For a tied or adjacent pair,
  // creation order and id decide whether either endpoint also works. Never
  // allocate an array the size of a user-supplied gap between priorities.
  const middle = above
    ? below
      ? Math.round((above.priority + below.priority) / 2)
      : above.priority + 1
    : (below as Dispatchable).priority - 1
  for (const priority of [moving.priority, middle, above?.priority, below?.priority]) {
    if (priority === undefined || priority < 0 || !Number.isSafeInteger(priority)) continue
    const candidate = { ...moving, priority }
    if ((!above || compareDispatch(above, candidate) < 0) && (!below || compareDispatch(candidate, below) < 0))
      return priority
  }
  return null
}

/**
 * Where a task dropped at `index` can actually go by its own priority: that place if one priority puts it
 * there, else the nearest place that can, looking first in the direction it was moved (tasks of equal
 * priority run in the order they were made, so a task cannot sit between two of them made before it).
 * Null when it can go nowhere but where it is.
 */
export function nearestPlace(
  ready: readonly Dispatchable[],
  taskId: string,
  index: number,
): { index: number; priority: number } | null {
  const sorted = [...ready].sort(compareDispatch)
  const current = sorted.findIndex((t) => t.id === taskId)
  const moving = sorted[current]
  if (!moving) return null
  if (index === current) return { index, priority: moving.priority }
  sorted.splice(current, 1) // All candidate places refer to this same queue without the moving card.
  const last = ready.length - 1
  const forward = index > current
  for (let d = 0; d <= last; d++) {
    const tries = d === 0 ? [index] : forward ? [index + d, index - d] : [index - d, index + d]
    for (const i of tries) {
      if (i < 0 || i > last || i === current) continue
      const priority = priorityForPosition(moving, sorted, i)
      if (priority !== null) return { index: i, priority }
    }
  }
  return null
}

/** The task actions that apply to a task in this state (the catalogue still decides availability). */
export function actionsFor(
  task: Pick<TaskSummary, 'status' | 'running'> & { replacementTaskId?: string | null; statusReason?: string | null },
): ActionName[] {
  switch (task.status) {
    case 'proposed':
      return ['task.approve', 'task.edit', 'task.withdraw']
    case 'ready':
      return ['task.edit', 'task.hold', 'task.withdraw']
    case 'blocked':
      // Both are Ratchet's `task retry`: a task the owner held is released; any other blocked task is tried again.
      return task.statusReason === 'human-hold'
        ? ['task.release', 'task.edit', 'task.withdraw']
        : ['task.retry', 'task.edit', 'task.replace', 'task.withdraw']
    case 'failed':
      return ['task.retry', 'task.edit', 'task.replace', 'task.withdraw']
    case 'superseded':
      // Ratchet replaces a blocked, failed or superseded task, and a superseded one only once.
      return task.replacementTaskId ? [] : ['task.replace']
    default:
      return []
  }
}

/** The actions offered for several selected tasks at once (WRK-6), with one confirmation listing them. */
export const MULTI_ACTIONS = ['task.withdraw', 'task.hold'] as const satisfies readonly ActionName[]

/** Task ids in their natural order (T2 before T10): how a list of selected tasks is always shown. */
export const byTaskId = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true })

/** Which of the selected tasks an action can apply to, by state, in task-id order (stable, whatever order they came in). */
export function applicable(
  action: ActionName,
  tasks: readonly Pick<TaskSummary, 'id' | 'status' | 'running'>[],
): string[] {
  return tasks
    .filter((t) => actionsFor(t).includes(action))
    .map((t) => t.id)
    .sort(byTaskId)
}

/** What withdrawing tasks does to the tasks that depend on them. */
export interface Fallout {
  /** Ready tasks Ratchet blocks, opening a question about each. */
  blocked: string[]
  /** Proposed tasks Ratchet rejects for good. */
  rejected: string[]
  /** Tasks in any other unfinished state (held, blocked, failed): they can never run as they are. */
  stuck: string[]
}

const NO_FALLOUT: Fallout = { blocked: [], rejected: [], stuck: [] }
const FINISHED: ReadonlySet<string> = new Set(['accepted', 'merged', 'satisfied', 'rejected', 'superseded'])

/**
 * The tasks a withdrawal reaches, settled the way Ratchet's next tick settles them
 * (`ledger.mjs` settleDeadDependencies): a ready dependant is blocked and asks a question, a proposed one
 * is rejected and its own dependants follow in turn, anything else unfinished is left unable to run.
 */
export function withdrawFallout(
  ids: readonly string[],
  tasks: Iterable<Pick<TaskSummary, 'id' | 'deps' | 'status'>>,
): Fallout {
  // Follow dependents only when a prerequisite dies. Ready work is held
  // for a decision, so a chain continues only through rejected proposals.
  type Dependent = Pick<TaskSummary, 'id' | 'status'>
  const dependents = new Map<string, Dependent[]>()
  for (const task of tasks) {
    if (FINISHED.has(task.status)) continue
    for (const dep of task.deps) appendTo(dependents, dep, task)
  }
  const dead = new Set(ids)
  const seen = new Set(ids)
  const out: Fallout = { blocked: [], rejected: [], stuck: [] }
  for (const id of dead) {
    for (const task of dependents.get(id) ?? []) {
      if (seen.has(task.id)) continue
      seen.add(task.id)
      if (task.status === 'ready') out.blocked.push(task.id)
      else if (task.status === 'proposed') {
        out.rejected.push(task.id)
        dead.add(task.id)
      } else out.stuck.push(task.id)
    }
  }
  return { blocked: out.blocked.sort(), rejected: out.rejected.sort(), stuck: out.stuck.sort() }
}

/** The fallout in words, about one withdrawn task (`it`) or several (`them`). */
export function falloutWords(fallout: Fallout, subject: 'it' | 'them'): string {
  const { blocked, rejected, stuck } = fallout
  const one = (ids: readonly string[], singular: string, plural: string) => (ids.length === 1 ? singular : plural)
  const parts: string[] = []
  if (blocked.length)
    parts.push(
      `${list(blocked)} ${one(blocked, 'needs', 'need')} ${subject}: Ratchet blocks ${one(blocked, 'it and asks you a question about it', 'them and asks you a question about each')}.`,
    )
  if (rejected.length) parts.push(`${list(rejected)}, only proposed, ${one(rejected, 'is', 'are')} rejected for good.`)
  if (stuck.length) parts.push(`${list(stuck)} cannot run while ${one(stuck, 'it needs', 'they need')} ${subject}.`)
  return parts.length ? ` ${parts.join(' ')}` : ` Nothing else depends on ${subject}.`
}

const list = (ids: readonly string[]) =>
  ids.length <= 1 ? (ids[0] ?? '') : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`

export interface EffectContext {
  /** Tasks that name this one as a dependency. */
  dependents?: readonly string[]
  /** For a withdrawal: what happens to the tasks that depend on it (see `withdrawFallout`). */
  fallout?: Fallout
  /** For a move: the ready tasks it will now run before and after. */
  before?: string | null
  after?: string | null
  replacement?: string
  /** The task is first in the run order: the next try to start is its own (WRK-7). */
  nextInLine?: boolean
  /** The ready task that would start after it, which starts in its place if it is held or withdrawn. */
  following?: string | null
}

/** What an action will do, said before it runs (WRK-7): who is affected and when it takes effect. */
export function effectBefore(
  action: ActionName,
  task: Pick<TaskSummary, 'id' | 'status' | 'running'>,
  context: EffectContext = {},
): string {
  const waiting = context.dependents?.length
    ? ` ${list(context.dependents)} ${context.dependents.length === 1 ? 'needs' : 'need'} it and will wait.`
    : ''
  const next = context.nextInLine === true
  const inItsPlace = next && context.following ? ` ${context.following} starts in its place.` : ''
  switch (action) {
    case 'task.priority':
      return `${task.id} will run ${context.before ? `before ${context.before}` : context.after ? `after ${context.after}` : 'in its new place'}. Ratchet picks the next task in the new order; nothing that is running is stopped.`
    case 'task.edit':
      return task.status === 'proposed'
        ? `The changed task is checked again before it can run.`
        : next
          ? `${task.id} is next to start: its next try, the next one Ratchet starts, reads the new text in its brief. Nothing that is running is stopped.`
          : `The next try of ${task.id} gets the new text in its brief. Nothing that is running is stopped.`
    case 'task.hold':
      return `${next ? `${task.id} is next to start; held, it` : task.id} will not start until you release it.${inItsPlace} Nothing that is running is stopped.${waiting}`
    case 'task.release':
      return `${task.id} becomes ready again and runs when its turn comes.`
    case 'task.withdraw':
      return `${next ? `${task.id} is next to start; withdrawn, it` : task.id} will not run.${inItsPlace}${falloutWords(context.fallout ?? NO_FALLOUT, 'it')}`
    case 'task.retry':
      return `${task.id} becomes ready again and runs when its turn comes; its earlier tries stay in its history.`
    case 'task.replace':
      return `${task.id} is retired in favour of ${context.replacement ?? 'the task you choose'}, which is already finished; tasks that needed ${task.id} follow it.`
    case 'task.approve':
      return `${task.id} is checked once more (its check must fail today) and, if admitted, waits for its turn.`
    default:
      return ''
  }
}

const RESULT_WORDS: Readonly<Record<string, string>> = {
  admitted: 'admitted: its check fails today as it should, so the task is ready to run',
  invalid:
    'not admitted: the task is incomplete (it needs a title, a goal and a check, and its dependencies must exist)',
  'contract-modifies-existing': 'not admitted: its test files would change files that already exist',
  'contract-file-missing': 'not admitted: a test file it names is not in the contract',
  'contract-missing': 'not admitted: the test files for it could not be found',
  'check-unprotected': 'not admitted: its check could be changed by the worker; protect the check’s files',
  'check-passes-on-baseline': 'not admitted: its check already passes today, so it cannot show the change',
  'check-undetermined': 'not admitted: its check could not be run to a result',
  'contract-preflight-failed': 'not admitted: the test files failed their own preflight run',
}

/** The admission of a new or approved task in words (WRK-8), from the command's `--json` document. */
export function admissionWords(document: unknown): string[] {
  const tasks = (document as { tasks?: unknown } | null)?.tasks
  if (!Array.isArray(tasks)) return []
  return tasks.map((raw) => {
    const t = raw as { taskId?: unknown; result?: unknown; detail?: unknown }
    const id = typeof t.taskId === 'string' ? t.taskId : 'The task'
    const result = typeof t.result === 'string' ? t.result : 'unknown'
    const words =
      RESULT_WORDS[result] ??
      (result.startsWith('dependency-')
        ? `not admitted: a task it depends on is ${result.slice('dependency-'.length)}`
        : result.startsWith('metric-')
          ? 'not admitted: its improvement measure could not be used'
          : `not admitted (${result})`)
    const detail = typeof t.detail === 'string' && t.detail.trim() ? ` — ${t.detail.trim()}` : ''
    return `${id} ${words}${detail}.`
  })
}

/** Remaining tasks that directly need any target, once each even if several prerequisites are on hold. */
export function dependentsOf(
  targets: string | ReadonlySet<string>,
  tasks: Iterable<Pick<TaskSummary, 'id' | 'deps'>>,
): string[] {
  const ids = typeof targets === 'string' ? new Set([targets]) : targets
  if (ids.size === 0) return []
  const out: string[] = []
  for (const task of tasks) {
    if (!ids.has(task.id) && task.deps.some((id) => ids.has(id))) out.push(task.id)
  }
  return out.sort()
}

/** Use the same labels, order and capability checks on the board and task detail. */
export const TASK_ACTION_LABELS: Partial<Record<ActionName, string>> = {
  'task.edit': 'Edit',
  'task.withdraw': 'Withdraw task',
  'task.retry': 'Try again',
  'task.hold': 'Hold',
  'task.release': 'Release',
  'task.replace': 'Replace',
  'task.approve': 'Approve',
}

export function taskActions(
  task: TaskSummary,
  specs: ReadonlyMap<ActionName, ActionSpec> | null | undefined,
): ActionSpec[] {
  const result: ActionSpec[] = []
  for (const name of actionsFor(task)) {
    const spec = specs?.get(name)
    if (!spec?.available) continue
    if (name === 'task.edit') result.unshift(spec)
    else result.push(spec)
  }
  return result
}
