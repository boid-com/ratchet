/**
 * What the command palette lists and how a query ranks it (UX §8, UX-3). Pure: the shell gathers the
 * items, the palette shows `rankItems(items, query)`.
 */

/** Group order: where to go first; actions last, so Enter on an empty query never changes anything. */
export const PALETTE_GROUPS = ['Screens', 'Projects', 'Tasks', 'Runs', 'Actions'] as const
export type PaletteGroup = (typeof PALETTE_GROUPS)[number]

export interface PaletteItem {
  /** Unique within the list. */
  readonly id: string
  readonly group: PaletteGroup
  readonly label: string
  /** A second, dimmer line: the project, the task's state, when a run started. */
  readonly detail?: string | undefined
  /** Further words the query may match (a task id, the screen's shortcut). */
  readonly keywords?: string | undefined
  /** Where choosing it goes; or `run` does something instead. */
  readonly href?: string | undefined
  readonly run?: (() => void) | undefined
  /** A shortcut shown beside it, as keys (`['g', 'n']`). */
  readonly keys?: readonly string[] | undefined
}

/** How many items of a group show before anything is typed: the list stays short and scannable. */
const IDLE_LIMIT: Readonly<Record<PaletteGroup, number>> = { Actions: 3, Screens: 12, Projects: 12, Tasks: 8, Runs: 5 }
/** At most this many results for a query. */
const RESULT_LIMIT = 60

/**
 * How well one item matches every word of the query: 0 the label starts with it, 1 a word of the label or
 * an exact keyword starts with it, 2 the label contains it, 3 only the detail or keywords do; null when a
 * word matches nowhere. The worst word decides.
 */
export function matchScore(item: PaletteItem, query: string): number | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return 3
  const label = item.label.toLowerCase()
  const keywords = (item.keywords ?? '').toLowerCase()
  const detail = (item.detail ?? '').toLowerCase()
  let worst = 0
  for (const word of words) {
    let score: number
    if (label.startsWith(word)) score = 0
    else if (label.split(/[\s:·/-]+/).some((part) => part.startsWith(word)) || keywords.split(/\s+/).includes(word))
      score = 1
    else if (label.includes(word)) score = 2
    else if (keywords.includes(word) || detail.includes(word)) score = 3
    else return null
    worst = Math.max(worst, score)
  }
  return worst
}

/**
 * The items to show for a query: with no query, the first few of each group in group order; with one,
 * every match, best first, then in group order, then in the order given.
 */
export function rankItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const groupOrder = (item: PaletteItem) => PALETTE_GROUPS.indexOf(item.group)
  if (query.trim() === '') {
    const shown = new Map<PaletteGroup, number>()
    return [...items]
      .map((item, index) => ({ item, index }))
      .sort((a, b) => groupOrder(a.item) - groupOrder(b.item) || a.index - b.index)
      .filter(({ item }) => {
        const count = shown.get(item.group) ?? 0
        shown.set(item.group, count + 1)
        return count < IDLE_LIMIT[item.group]
      })
      .map(({ item }) => item)
  }
  return items
    .map((item, index) => ({ item, index, score: matchScore(item, query) }))
    .filter((entry): entry is { item: PaletteItem; index: number; score: number } => entry.score !== null)
    .sort((a, b) => a.score - b.score || groupOrder(a.item) - groupOrder(b.item) || a.index - b.index)
    .slice(0, RESULT_LIMIT)
    .map(({ item }) => item)
}
