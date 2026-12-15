/**
 * The Agents page's tree (AGT-1, AGT-7): runs grouped by role, then by task for task-scoped roles; runs
 * that are running first at every level; filters and a text search; flattened to rows for a virtual list.
 * Pure.
 */
import { type AgentRun, RUN_ROLE_WORDS, type RunRole, type Runtime } from '@ratchet-ui/shared'
import { appendTo } from '../../lib/group.ts'
import { capital, outcomeWords, runtimeWords } from '../../lib/transcript/format.ts'

/** The order of role groups on the page. */
export const ROLE_ORDER: RunRole[] = [
  'worker',
  'verify',
  'coach',
  'plan',
  'manager',
  'audit',
  'sizing',
  'checkreview',
  'testfix',
  'testfix-review',
  'canary',
  'discovery',
  'probe',
  'console',
]

export const TIME_WINDOWS = { any: null, hour: 3_600_000, day: 86_400_000, week: 604_800_000 } as const
export type TimeWindow = keyof typeof TIME_WINDOWS

export interface RunFilters {
  roles: RunRole[]
  runtime: Runtime | null
  outcome: string | null
  task: string
  /** Words to find in the run's id, task, title, runner, model or outcome. */
  text: string
  time: TimeWindow
}

export const NO_FILTERS: RunFilters = { roles: [], runtime: null, outcome: null, task: '', text: '', time: 'any' }

export type TreeRow =
  | { kind: 'role'; key: string; role: RunRole; count: number; running: number; open: boolean }
  | {
      kind: 'task'
      key: string
      role: RunRole
      taskId: string
      title: string | null
      count: number
      running: number
      open: boolean
    }
  | { kind: 'run'; key: string; run: AgentRun; depth: 1 | 2; label: string }

/** Whether a run passes the filters; `titles` gives task titles for the text search. */
export function passes(run: AgentRun, filters: RunFilters, titles: ReadonlyMap<string, string>, now: number): boolean {
  if (filters.roles.length > 0 && !filters.roles.includes(run.role)) return false
  if (filters.runtime !== null && run.runtime !== filters.runtime) return false
  if (filters.outcome !== null && run.outcome !== filters.outcome) return false
  if (filters.task !== '' && !(run.taskId ?? '').toLowerCase().includes(filters.task.trim().toLowerCase())) return false
  const window = TIME_WINDOWS[filters.time]
  if (window !== null) {
    const end = run.status === 'running' ? now : Date.parse(run.endedAt ?? run.startedAt ?? '')
    if (Number.isNaN(end) || end < now - window) return false
  }
  const words = filters.text.trim().toLowerCase()
  if (words !== '') {
    const haystack = [
      run.id,
      run.taskId ?? '',
      run.taskId === null ? '' : (titles.get(run.taskId) ?? ''),
      run.runner ?? '',
      runtimeWords(run),
      outcomeWords(run).label,
      RUN_ROLE_WORDS[run.role],
    ]
      .join('\n')
      .toLowerCase()
    if (!words.split(/\s+/).every((word) => haystack.includes(word))) return false
  }
  return true
}

/** Running first, then the newest. */
function byRunningThenNewest(a: AgentRun, b: AgentRun): number {
  return (
    Number(b.status === 'running') - Number(a.status === 'running') ||
    (b.startedAt ?? '').localeCompare(a.startedAt ?? '') ||
    a.id.localeCompare(b.id)
  )
}

/** Roles whose runs belong to a task and are grouped by it. */
const TASK_SCOPED = new Set<RunRole>([
  'worker',
  'verify',
  'coach',
  'sizing',
  'checkreview',
  'testfix',
  'testfix-review',
])

export function runLabel(run: AgentRun): string {
  if (run.role === 'canary') return `Self-test ${run.record ?? ''}${run.variant ? ` (${run.variant})` : ''}`
  if (TASK_SCOPED.has(run.role)) {
    if (run.attempt !== null && run.attempt > 0) return `Try ${run.attempt}`
    return run.record === null
      ? capital(RUN_ROLE_WORDS[run.role])
      : `${capital(RUN_ROLE_WORDS[run.role])} ${run.record}`
  }
  return `${capital(RUN_ROLE_WORDS[run.role])} ${run.record ?? ''}`.trim()
}

/** Append to a group in constant time so a long agent history stays responsive. */
function groupRuns<K>(runs: readonly AgentRun[], keyFor: (run: AgentRun) => K) {
  const result = new Map<K, AgentRun[]>()
  for (const run of runs) appendTo(result, keyFor(run), run)
  return result
}

/**
 * The rows to show. `closed` holds the keys of folded groups (`role:<role>`, `task:<role>:<task>`); a
 * group is open unless folded.
 */
export function treeRows(
  runs: readonly AgentRun[],
  filters: RunFilters,
  titles: ReadonlyMap<string, string>,
  closed: ReadonlySet<string>,
  now: number,
): TreeRow[] {
  const shown = runs.filter((run) => passes(run, filters, titles, now))
  const byRole = groupRuns(shown, (run) => run.role)
  const groups = [...byRole].map(([role, list]) => ({ role, list, running: count(list) }))
  groups.sort(
    (a, b) => Number(b.running > 0) - Number(a.running > 0) || ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role),
  )
  const rows: TreeRow[] = []
  for (const { role, list, running } of groups) {
    const roleKey = `role:${role}`
    const open = !closed.has(roleKey)
    rows.push({ kind: 'role', key: roleKey, role, count: list.length, running, open })
    if (!open) continue
    list.sort(byRunningThenNewest)
    if (!TASK_SCOPED.has(role)) {
      for (const run of list) rows.push({ kind: 'run', key: run.id, run, depth: 1, label: runLabel(run) })
      continue
    }
    const byTask = groupRuns(list, (run) => run.taskId ?? '')
    for (const [taskId, taskRuns] of byTask) {
      const taskKey = `task:${role}:${taskId}`
      const taskOpen = !closed.has(taskKey)
      rows.push({
        kind: 'task',
        key: taskKey,
        role,
        taskId,
        title: titles.get(taskId) ?? null,
        count: taskRuns.length,
        running: count(taskRuns),
        open: taskOpen,
      })
      if (taskOpen)
        for (const run of taskRuns) rows.push({ kind: 'run', key: run.id, run, depth: 2, label: runLabel(run) })
    }
  }
  return rows
}

function count(runs: readonly AgentRun[]): number {
  let running = 0
  for (const run of runs) if (run.status === 'running') running++
  return running
}

/** Filters to and from the page's query string, so a filtered view can be linked. */
export function filtersFromQuery(query: URLSearchParams): RunFilters {
  const roles = (query.get('role') ?? '')
    .split(',')
    .filter((role): role is RunRole => ROLE_ORDER.includes(role as RunRole))
  const time = query.get('time')
  return {
    roles,
    runtime: (query.get('runtime') as Runtime | null) ?? null,
    outcome: query.get('outcome'),
    task: query.get('task') ?? '',
    text: query.get('q') ?? '',
    time: time !== null && time in TIME_WINDOWS ? (time as TimeWindow) : 'any',
  }
}

export function filtersToQuery(filters: RunFilters, query: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(query)
  const set = (name: string, value: string | null) =>
    value === null || value === '' ? next.delete(name) : next.set(name, value)
  set('role', filters.roles.join(','))
  set('runtime', filters.runtime)
  set('outcome', filters.outcome)
  set('task', filters.task)
  set('q', filters.text)
  set('time', filters.time === 'any' ? null : filters.time)
  return next
}
