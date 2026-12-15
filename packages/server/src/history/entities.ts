/**
 * A project view as entities and back. The `project` topic's convention (ARCHITECTURE §10): singletons under
 * the id `SINGLETON_ID`, lists keyed by their id (`waiting` by pid). History stores one version per entity,
 * and a past view is put back together from the entities of a moment.
 */
import { type Project, type ProjectView, SINGLETON_ID, TASK_DETAIL_KIND, type TaskView } from '@ratchet-ui/shared'

export interface Entry {
  kind: string
  key: string
  value: unknown
}

const SINGLETONS = ['project', 'supervisor', 'runState', 'runOrder', 'health'] as const
type Item = Record<string, unknown>
const LISTS: readonly {
  kind: string
  field: 'tasks' | 'questions' | 'activities' | 'waiting' | 'alerts'
  key(item: Item): string
}[] = [
  { kind: 'task', field: 'tasks', key: (item) => String(item.id) },
  { kind: 'question', field: 'questions', key: (item) => String(item.id) },
  { kind: 'activity', field: 'activities', key: (item) => String(item.id) },
  { kind: 'waiting', field: 'waiting', key: (item) => String(item.pid) },
  { kind: 'alert', field: 'alerts', key: (item) => String(item.id) },
]

/** Every entity kind a project view holds. */
export const VIEW_KINDS: readonly string[] = [...SINGLETONS, ...LISTS.map((list) => list.kind)]

/** The entities of a view, as the `project` topic names them. A null singleton is not an entity. */
export function viewEntries(view: ProjectView): Entry[] {
  const entries: Entry[] = []
  for (const kind of SINGLETONS) {
    const value = view[kind]
    if (value !== null && value !== undefined) entries.push({ kind, key: SINGLETON_ID, value })
  }
  for (const list of LISTS) {
    for (const item of view[list.field] as readonly unknown[] as readonly Item[])
      entries.push({ kind: list.kind, key: list.key(item), value: item })
  }
  return entries
}

/**
 * A view put back together from the entities of one moment; null when the moment has no supervisor or run
 * state (nothing was recorded then). `project` is the current record: a past view is shown by today's
 * interface, under the project's current name and mode.
 */
export function viewFromEntries(entries: readonly Entry[], project: Project): ProjectView | null {
  const single = new Map<string, unknown>()
  const lists = new Map<string, unknown[]>(LISTS.map((list) => [list.kind, []]))
  for (const entry of entries) {
    if (entry.key === SINGLETON_ID && (SINGLETONS as readonly string[]).includes(entry.kind))
      single.set(entry.kind, entry.value)
    else lists.get(entry.kind)?.push(entry.value)
  }
  const supervisor = single.get('supervisor')
  const runState = single.get('runState')
  if (supervisor === undefined || runState === undefined) return null
  return {
    project,
    supervisor: supervisor as ProjectView['supervisor'],
    runState: runState as ProjectView['runState'],
    tasks: lists.get('task') as ProjectView['tasks'],
    questions: lists.get('question') as ProjectView['questions'],
    activities: lists.get('activity') as ProjectView['activities'],
    waiting: lists.get('waiting') as ProjectView['waiting'],
    runOrder: (single.get('runOrder') ?? { entries: [] }) as ProjectView['runOrder'],
    alerts: lists.get('alert') as ProjectView['alerts'],
    health: (single.get('health') ?? null) as ProjectView['health'],
  }
}

/**
 * A task view as history keeps it: evidence file names are left out (they appear while someone follows the
 * task, which is not a change of the task) and listed afresh when a past view is served.
 */
export function storedTaskView(view: TaskView): TaskView {
  return { ...view, attempts: view.attempts.map((attempt) => ({ ...attempt, files: [] })) }
}

/**
 * A stored task view with the evidence file names of each try as they are on disk now. A finished try's
 * files do not change; Ratchet deletes old evidence of finished tasks, which then shows as none.
 */
export function servedTaskView(stored: TaskView, files: ReadonlyMap<number, readonly string[]>): TaskView {
  return {
    ...stored,
    attempts: stored.attempts.map((attempt) => ({ ...attempt, files: [...(files.get(attempt.n) ?? [])] })),
  }
}

export { TASK_DETAIL_KIND }
