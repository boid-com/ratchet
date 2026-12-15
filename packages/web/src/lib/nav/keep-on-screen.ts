/**
 * Ruling 33: the row the owner clicked stays under the pointer while the page around it changes (a side
 * panel opening narrows the table, so the rows above grow). The window follows the node for a moment, until
 * the layout has settled, and lets go as soon as the owner scrolls or types.
 */

/** How long the node is held: the panel's opening and its first content. */
const HOLD_MS = 800
const TAKE_OVER = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const

/** Keep `node` at the height on screen it has now while the layout settles. Returns the function that lets go. */
export function keepOnScreen(node: Element, win: Window = window): () => void {
  const top = node.getBoundingClientRect().top
  const until = win.performance.now() + HOLD_MS
  let frame = 0
  const stop = () => {
    win.cancelAnimationFrame(frame)
    for (const type of TAKE_OVER) win.removeEventListener(type, stop, true)
  }
  const step = () => {
    if (!node.isConnected || win.performance.now() > until) {
      stop()
      return
    }
    const drift = node.getBoundingClientRect().top - top
    if (Math.abs(drift) >= 1) win.scrollBy(0, drift)
    frame = win.requestAnimationFrame(step)
  }
  for (const type of TAKE_OVER) win.addEventListener(type, stop, { capture: true, passive: true })
  frame = win.requestAnimationFrame(step)
  return stop
}

/** What the owner used last (pointer or keyboard), if it was a moment ago: the thing a change should keep. */
export class LastUsed {
  #node: Element | null = null
  #at = 0
  #window: Window

  constructor(win: Window = window) {
    this.#window = win
    const note = (event: Event) => {
      this.#node = event.type === 'keydown' ? win.document.activeElement : (event.target as Element | null)
      this.#at = win.performance.now()
    }
    win.document.addEventListener('pointerdown', note, true)
    win.document.addEventListener('keydown', note, true)
  }

  /** The row (or list item) the owner just used, or the element itself; null if nothing was used just now. */
  row(withinMs = 1000): Element | null {
    if (this.#node === null || this.#window.performance.now() - this.#at > withinMs) return null
    return this.#node.closest('tr, li, [role="row"]') ?? this.#node
  }
}
