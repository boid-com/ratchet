/**
 * Where the owner was on each history entry, so Back and Forward return him to the place he left (ruling 33).
 * Every entry this page makes carries a key in `history.state`. Per key this keeps the scroll position (while
 * he scrolls; also written into the entry he leaves, so it survives a reload) and, when he leaves, what he
 * was looking at: the marked element (`data-testid`) at the top of the page's content, and its height on
 * screen.
 *
 * A page that Back or Forward reaches is drawn again from scratch and fills in for a while; under load its
 * parts can arrive many seconds apart, some of them above the place. So the return puts that element back at
 * its height on screen (the scroll position alone until it is drawn), again on every frame while the page
 * keeps changing, and lets go once the page has held still for a moment, or at once when the owner scrolls,
 * clicks or types. What arrives above it later, the browser's scroll anchoring keeps out of the way.
 *
 * A choice inside a page (a try, a tab, a filter) may swap in shorter content, or content still being read;
 * the browser would then pull the window up. `stay()` keeps the document just tall enough for the window to
 * stay where it is, until the owner goes to another page.
 */

/** How long a page is given to show the anchor its address names (a page reads its data after it mounts). */
const ANCHOR_WAIT_MS = 5000
/** The longest a return holds the place while the page fills in (a slow read under heavy load). */
const RETURN_HOLD_MS = 30_000
/** A return lets go once the place is shown and the page has not changed height for this long. */
const STILL_MS = 1000
/** The owner taking over: a return in progress stops at once. */
const TAKE_OVER = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
/** Where, below the top bar, to look for what the owner was looking at (pixels down, nearest first). */
const SEEN_PROBES = [8, 40, 100, 200, 320] as const

interface EntryState {
  key: string
  y?: number
}

/** What the owner was looking at: the n-th element marked `testid`, `top` pixels from the window's top. */
interface Seen {
  testid: string
  index: number
  top: number
}

interface Place {
  y: number
  seen: Seen | null
  /** The height the page was held at (`stay()`), so a return finds the place reachable again. */
  held: string
}

function entryOf(state: unknown): EntryState | null {
  if (typeof state !== 'object' || state === null) return null
  const { key, y } = state as Partial<EntryState>
  if (typeof key !== 'string') return null
  return typeof y === 'number' ? { key, y } : { key }
}

/** The elements marked `testid`, in document order. */
function marked(doc: Document, testid: string): NodeListOf<Element> {
  return doc.querySelectorAll(`[data-testid=${JSON.stringify(testid)}]`)
}

export class Places {
  #window: Window
  #key: string
  #places = new Map<string, Place>()
  #stopReturn: (() => void) | null = null

  constructor(win: Window) {
    this.#window = win
    this.#key = entryOf(win.history.state)?.key ?? this.#stampCurrent()
  }

  /** The state for a new entry (pushed, or replacing the current one under its key). */
  next(replace: boolean): EntryState {
    if (replace) return { key: this.#key }
    const y = this.leaving()
    this.#window.history.replaceState({ key: this.#key, y } satisfies EntryState, '')
    this.#key = newKey()
    return { key: this.#key }
  }

  /** The owner leaves the current entry (a link, Back, Forward): note where he was. Returns the scroll position. */
  leaving(): number {
    const y = this.#window.scrollY
    const held = this.#window.document.documentElement.style.minHeight
    this.#places.set(this.#key, { y, seen: this.#seen(), held })
    return y
  }

  /** A choice inside the page: the window stays where it is, however tall the new content turns out. */
  stay(): void {
    const { document, scrollY, innerHeight } = this.#window
    document.documentElement.style.minHeight = scrollY > 0 ? `${Math.ceil(scrollY + innerHeight)}px` : ''
  }

  /** A different page: start at the top, or at the anchor the address names once it is on the page. */
  arrive(hash: string): void {
    this.#cancel()
    this.#release()
    this.#window.scrollTo(0, 0)
    const id = decodeURIComponent(hash.replace(/^#/, ''))
    if (id === '') return
    this.#everyFrame(ANCHOR_WAIT_MS, () => {
      const target = this.#window.document.getElementById(id)
      target?.scrollIntoView({ block: 'start' })
      return target !== null
    })
  }

  /** Back or Forward reached `state`: return to where the owner left it, if this page made that entry. */
  returnTo(state: unknown): void {
    this.#cancel()
    this.#release()
    const entry = entryOf(state)
    if (entry === null) {
      // The browser's own entry (a `#section` link): it scrolls there itself; give the entry a key from now on.
      this.#key = this.#stampCurrent()
      return
    }
    this.#key = entry.key
    const win = this.#window
    const kept = this.#places.get(entry.key)
    const y = kept?.y ?? entry.y
    if (y === undefined) return
    // A place left while a choice held the page taller (a shorter try chosen down the page) is only
    // reachable at that height again.
    if (kept?.held) win.document.documentElement.style.minHeight = kept.held
    const seen = kept?.seen ?? null
    const doc = win.document.documentElement
    let height = -1
    let stillSince = 0
    this.#everyFrame(RETURN_HOLD_MS, () => {
      const shown = this.#show(seen, y)
      const now = win.performance.now()
      if (doc.scrollHeight !== height) {
        height = doc.scrollHeight
        stillSince = now
      }
      return shown && now - stillSince >= STILL_MS
    })
  }

  /** Follow the owner's scrolling; returns the function that stops. */
  start(): () => void {
    const history = this.#window.history
    const restoration = history.scrollRestoration
    history.scrollRestoration = 'manual'
    const onScroll = () => {
      const place = this.#places.get(this.#key)
      this.#places.set(this.#key, { y: this.#window.scrollY, seen: place?.seen ?? null, held: place?.held ?? '' })
    }
    this.#window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      this.#cancel()
      this.#release()
      this.#window.removeEventListener('scroll', onScroll)
      history.scrollRestoration = restoration
    }
  }

  /**
   * Put what the owner was looking at back at its height on screen; until it is drawn, the scroll position.
   * True once the element itself is in place.
   */
  #show(seen: Seen | null, y: number): boolean {
    const win = this.#window
    const element = seen === null ? undefined : marked(win.document, seen.testid)[seen.index]
    if (seen === null || element === undefined) {
      if (Math.abs(win.scrollY - y) > 1) win.scrollTo(0, y)
      return seen === null && Math.abs(win.scrollY - y) <= 1
    }
    const drift = element.getBoundingClientRect().top - seen.top
    if (Math.abs(drift) >= 1) win.scrollBy(0, drift)
    return Math.abs(element.getBoundingClientRect().top - seen.top) < 1
  }

  /**
   * What the owner was looking at: the first marked element, from just under the top bar down, that is
   * smaller than the window (a whole page or column says nothing about where he was in it).
   */
  #seen(): Seen | null {
    const win = this.#window
    const doc = win.document
    const main = doc.querySelector('main')
    if (main === null) return null
    const box = main.getBoundingClientRect()
    const bar = doc.querySelector('[data-testid="topbar"]')?.getBoundingClientRect().bottom ?? 0
    const x = box.left + box.width / 2
    for (const down of SEEN_PROBES) {
      const element = doc.elementFromPoint(x, Math.max(bar, box.top) + down)?.closest('[data-testid]')
      const testid = element?.getAttribute('data-testid')
      if (!element || !testid || !main.contains(element)) continue
      const rect = element.getBoundingClientRect()
      if (rect.height >= win.innerHeight) continue
      const index = Array.prototype.indexOf.call(marked(doc, testid), element) as number
      return { testid, index, top: rect.top }
    }
    return null
  }

  #release(): void {
    this.#window.document.documentElement.style.minHeight = ''
  }

  #stampCurrent(): string {
    const key = newKey()
    this.#window.history.replaceState({ key } satisfies EntryState, '')
    return key
  }

  /** Run `done` on every frame until it reports true, `ms` have passed, or the owner takes over. */
  #everyFrame(ms: number, done: () => boolean): void {
    const win = this.#window
    const until = win.performance.now() + ms
    let frame = 0
    const stop = () => {
      win.cancelAnimationFrame(frame)
      for (const type of TAKE_OVER) win.removeEventListener(type, stop, true)
      if (this.#stopReturn === stop) this.#stopReturn = null
    }
    const step = () => {
      if (done() || win.performance.now() > until) stop()
      else frame = win.requestAnimationFrame(step)
    }
    for (const type of TAKE_OVER) win.addEventListener(type, stop, { capture: true, passive: true })
    this.#stopReturn = stop
    // After the view has drawn the entry (Svelte flushes before the next frame).
    frame = win.requestAnimationFrame(step)
  }

  #cancel(): void {
    this.#stopReturn?.()
  }
}

function newKey(): string {
  return Math.random().toString(36).slice(2, 10)
}
