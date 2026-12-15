/**
 * The Work page's filter (WRK-3, UX §5.3): by state, area, requirement, words in any field a task shows (id,
 * title, state, last try, requirements, area, priority), and only the work that is not going well. It lives in the address (`?q=&state=&req=&area=&struggling=1`), so a
 * filtered view survives a reload and can be shared.
 */
import { BOARD_COLUMNS, type BoardColumn, type TaskSummary } from '@ratchet-ui/shared'
import { columnOf } from './board.ts'
import { outcomeShort, stateLook } from './states.ts'

/** The requirement choice for tasks that name none ("Not mapped", RULINGS 17). */
export const NOT_MAPPED = '-'

export interface TaskFilter {
  text: string
  column: BoardColumn | null
  requirement: string | null
  area: string | null
  struggling: boolean
}

const KEYS = { text: 'q', column: 'state', requirement: 'req', area: 'area', struggling: 'struggling' } as const

export function filterFromQuery(query: URLSearchParams): TaskFilter {
  const column = query.get(KEYS.column)
  return {
    text: query.get(KEYS.text) ?? '',
    column: column && (BOARD_COLUMNS as readonly string[]).includes(column) ? (column as BoardColumn) : null,
    requirement: query.get(KEYS.requirement) || null,
    area: query.get(KEYS.area) || null,
    struggling: query.get(KEYS.struggling) === '1',
  }
}

/** The query with the filter in it (other parameters, such as the view, are kept). */
export function filterToQuery(filter: TaskFilter, query: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(query)
  const put = (key: string, value: string | null) => (value ? next.set(key, value) : next.delete(key))
  put(KEYS.text, filter.text.trim() || null)
  put(KEYS.column, filter.column)
  put(KEYS.requirement, filter.requirement)
  put(KEYS.area, filter.area)
  put(KEYS.struggling, filter.struggling ? '1' : null)
  return next
}

export const isFiltering = (f: TaskFilter): boolean =>
  f.text.trim() !== '' || f.column !== null || f.requirement !== null || f.area !== null || f.struggling

const CLOSED = new Set(['accepted', 'merged', 'satisfied', 'superseded', 'rejected'])

/** Not going well, as Now says it (NOW-9): open, and three tries or three reviewer checks or more. */
export const struggling = (task: Pick<TaskSummary, 'status' | 'tries' | 'reviewerChecks'>): boolean =>
  !CLOSED.has(task.status) && (task.tries >= 3 || task.reviewerChecks >= 3)

/** Every field the board and the list show of a task, as one lower-case text the words are looked for in. */
function shownText(task: TaskSummary): string {
  return [
    task.id,
    task.title,
    stateLook(task.status).label,
    task.running ? `try ${task.running.n} running` : outcomeShort(task.latestOutcome, false),
    ...task.requirements,
    task.element ?? '',
    String(task.priority),
  ]
    .join('\n')
    .toLowerCase()
}

/**
 * Whether a task passes the filter. `resolved` gives the requirements each task serves as the map resolved its
 * links (Ratchet's label rule, RULINGS 17); without it, the links as written are used.
 */
export function matches(task: TaskSummary, f: TaskFilter, resolved?: ReadonlyMap<string, readonly string[]>): boolean {
  const words = f.text.trim().toLowerCase()
  if (words && !shownText(task).includes(words)) return false
  if (f.column !== null && columnOf(task.status) !== f.column) return false
  const serves = resolved?.get(task.id) ?? task.requirements
  if (f.requirement === NOT_MAPPED && serves.length > 0) return false
  if (f.requirement !== null && f.requirement !== NOT_MAPPED && !serves.includes(f.requirement)) return false
  if (f.area !== null && task.element !== f.area) return false
  if (f.struggling && !struggling(task)) return false
  return true
}
