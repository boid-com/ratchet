/**
 * The detail panel (UX §2): shows a selected thing beside the main view without leaving it. Any view opens
 * it with `detail.open(...)`. Under 700 px there is no panel (`detail.available` is false): a view then
 * navigates to the thing's own page (`href`) instead.
 */
import type { Snippet } from 'svelte'
import { MediaQuery } from 'svelte/reactivity'
import { keepOnScreen, LastUsed } from '../lib/nav/keep-on-screen.ts'

export interface DetailContent {
  /** Identifies what is shown, so a view can tell whether its selection is the one open. */
  key: string
  title: string
  /** The thing's own full page. */
  href?: string
  body: Snippet
  /** Called when the panel closes or shows something else. */
  onclose?: () => void
}

const WIDTH_KEY = 'ratchet-ui.detail-width'
export const DETAIL_MIN = 320
export const DETAIL_MAX = 760

function storedWidth(): number {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(value) && value >= DETAIL_MIN && value <= DETAIL_MAX ? value : 420
  } catch {
    return 420
  }
}

class Detail {
  content = $state.raw<DetailContent | null>(null)
  width = $state(storedWidth())
  #wide = new MediaQuery('min-width: 700px', true)
  #lastUsed = new LastUsed()
  /** The row the owner opened the panel from: it stays where it is on screen as the panel opens and closes. */
  #opener: Element | null = null

  get available(): boolean {
    return this.#wide.current
  }

  open(content: DetailContent): void {
    if (this.content && this.content.key !== content.key) this.content.onclose?.()
    this.#opener = this.#lastUsed.row()
    if (this.#opener) keepOnScreen(this.#opener)
    this.content = content
  }

  close(): void {
    const previous = this.content
    if (this.#opener?.isConnected) keepOnScreen(this.#opener)
    this.#opener = null
    this.content = null
    previous?.onclose?.()
  }

  resize(width: number): void {
    this.width = Math.round(Math.min(DETAIL_MAX, Math.max(DETAIL_MIN, width)))
    try {
      localStorage.setItem(WIDTH_KEY, String(this.width))
    } catch {
      // The width lasts for this page only.
    }
  }
}

export const detail = new Detail()
