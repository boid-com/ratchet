/**
 * Ruling 33 inside the Work page: where the owner left each view (the map's camera, the board's and the list's
 * scroll, the list's order), kept per project and history entry while the app runs. Choosing Map, Board or List replaces the address, so the entry stays and the map chosen
 * again is as it was left; Back and Forward return to their entry's place; a new visit (a new entry) starts afresh.
 * The entry's key is the one the location gives every entry it makes (`lib/nav/places.ts`).
 */

const LIMIT = 200
const kept = new Map<string, unknown>()

function entry(): string {
  const state: unknown = window.history.state
  const key = typeof state === 'object' && state !== null ? (state as { key?: unknown }).key : undefined
  return typeof key === 'string' ? key : ''
}

const slot = (project: string, view: string) => `${project}\u0000${entry()}\u0000${view}`

/** Remember where `view` of `project` stands on this history entry. */
export function keepPlace(project: string, view: string, place: unknown): void {
  const key = slot(project, view)
  kept.delete(key)
  kept.set(key, place)
  if (kept.size > LIMIT) kept.delete(kept.keys().next().value as string)
}

/** Where `view` of `project` stood on this history entry, if the owner has been there. */
export function placeOf<T>(project: string, view: string): T | undefined {
  return kept.get(slot(project, view)) as T | undefined
}

/**
 * An element whose scroll is a view's place: `{@attach keptScroll(project, view)}`. Where the owner left it on this
 * entry is restored once the element has drawn, and recorded as he scrolls.
 */
export function keptScroll(project: string, view: string): (node: HTMLElement) => () => void {
  return (node) => {
    const left = placeOf<{ top: number; left: number }>(project, view)
    const frame = left
      ? requestAnimationFrame(() => {
          node.scrollTop = left.top
          node.scrollLeft = left.left
        })
      : 0
    const record = () => keepPlace(project, view, { top: node.scrollTop, left: node.scrollLeft })
    node.addEventListener('scroll', record, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      node.removeEventListener('scroll', record)
    }
  }
}
