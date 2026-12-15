/**
 * The page-wide keyboard shortcuts (UX §8): Ctrl K / ⌘K opens the palette, `g` then a letter jumps to a
 * screen, `/` focuses the page's search. Letters never fire while the user types in a field.
 */
import type { Section } from '../router.ts'
import { SCREENS } from './palette-items.ts'

export type Shortcut = { kind: 'palette' } | { kind: 'go'; to: Section | 'projects' } | { kind: 'search' }

/** How long after `g` the second key counts. */
export const SEQUENCE_MS = 1500

const GO: Readonly<Record<string, Section | 'projects'>> = {
  ...Object.fromEntries(SCREENS.flatMap((screen) => (screen.key === undefined ? [] : [[screen.key, screen.section]]))),
  p: 'projects',
}

/** Whether the key went to something the user types into. */
export function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag !== 'INPUT') return false
  const type = (target as HTMLInputElement).type
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type)
}

/** Reads key presses into shortcuts; it remembers a pending `g`. */
export class ShortcutReader {
  #g: number | null = null

  read(
    event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'target' | 'defaultPrevented'>,
    now: number,
  ): Shortcut | null {
    if (event.defaultPrevented) return null
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') return { kind: 'palette' }
    if (event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) {
      this.#g = null
      return null
    }
    const pending = this.#g !== null && now - this.#g <= SEQUENCE_MS
    this.#g = null
    if (pending) {
      const to = GO[event.key]
      return to === undefined ? null : { kind: 'go', to }
    }
    if (event.key === 'g') {
      this.#g = now
      return null
    }
    if (event.key === '/') return { kind: 'search' }
    return null
  }
}
