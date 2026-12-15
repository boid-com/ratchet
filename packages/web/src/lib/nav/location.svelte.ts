/**
 * The reactive location: the current path and query, `navigate()`, and the document-wide interception of
 * same-origin link clicks so plain `<a href>` elements navigate without a reload.
 *
 * Ruling 33: a navigation inside a page (a try, a tab, a filter, a version) leaves the window where it is;
 * a different page starts at the top; Back and Forward return to the place the owner left (`places.ts`).
 */
import { Places } from './places.ts'

export interface NavigateOptions {
  /** Replace the current history entry instead of pushing one. */
  replace?: boolean
}

export class Location {
  pathname = $state('/')
  search = $state('')
  query = $derived(new URLSearchParams(this.search))
  /**
   * The history moment (`?at=`) when the user is viewing the past, else null. A derived value: what reads it
   * runs again only when the moment changes, not on every change of the query.
   */
  at = $derived(this.query.get('at'))

  /**
   * Whether moving from one path to another stays on the same page (the app sets it from its routes: a
   * choice made inside a page may live in the path, as Review's version does). Different paths are
   * different pages until then.
   */
  samePage: (from: string, to: string) => boolean = () => false

  #window: Window
  #places: Places

  constructor(win: Window = window) {
    this.#window = win
    this.#places = new Places(win)
    this.#read()
  }

  navigate(to: string, options: NavigateOptions = {}): void {
    const url = new URL(to, this.#window.location.href)
    if (url.origin !== this.#window.location.origin) {
      this.#window.location.assign(url.href)
      return
    }
    const here = this.#window.location
    const target = `${url.pathname}${url.search}${url.hash}`
    const newPage = url.pathname !== here.pathname && !this.samePage(here.pathname, url.pathname)
    if (!newPage) this.#places.stay()
    if (target !== `${here.pathname}${here.search}${here.hash}`) {
      const replace = options.replace === true
      const state = this.#places.next(replace)
      if (replace) this.#window.history.replaceState(state, '', target)
      else this.#window.history.pushState(state, '', target)
    }
    this.#read()
    if (newPage) this.#places.arrive(url.hash)
  }

  /** Listen to back/forward and intercept link clicks. Returns the function that stops both. */
  start(): () => void {
    const stopPlaces = this.#places.start()
    const onPop = (event: PopStateEvent) => {
      // The page left is still drawn here (the new one is drawn after this handler): note where he was.
      this.#places.leaving()
      this.#read()
      this.#places.returnTo(event.state)
    }
    const onClick = (event: MouseEvent) => {
      const href = interceptable(event, this.#window)
      if (href === null) return
      event.preventDefault()
      this.navigate(href)
    }
    this.#window.addEventListener('popstate', onPop)
    this.#window.document.addEventListener('click', onClick)
    return () => {
      stopPlaces()
      this.#window.removeEventListener('popstate', onPop)
      this.#window.document.removeEventListener('click', onClick)
    }
  }

  #read(): void {
    this.pathname = this.#window.location.pathname
    this.search = this.#window.location.search
  }
}

/** The in-app href a click should navigate to, or null when the browser should handle it. */
function interceptable(event: MouseEvent, win: Window): string | null {
  if (event.defaultPrevented || event.button !== 0) return null
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null
  const anchor = (event.target as Element | null)?.closest?.('a')
  if (!anchor?.hasAttribute('href')) return null
  if (anchor.hasAttribute('download') || anchor.dataset.native !== undefined) return null
  const target = anchor.getAttribute('target')
  if (target && target !== '_self') return null
  const url = new URL(anchor.href, win.location.href)
  if (url.origin !== win.location.origin) return null
  if (url.pathname.startsWith('/api/')) return null
  // A pure in-page anchor (#section) stays with the browser.
  if (url.pathname === win.location.pathname && url.search === win.location.search && url.hash !== '') return null
  return `${url.pathname}${url.search}${url.hash}`
}

/** The application's one location. */
export const nav = new Location()
