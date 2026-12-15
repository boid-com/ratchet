/**
 * Whether this browser can reach the preview origin (ruling 19: what agents made is served from a second
 * port, apart from the interface). Through a tunnel that forwards only the main port, behind a firewall, or
 * with the preview server down, every preview would be a blank box; the page says why instead (F-FU1).
 *
 * The origin is learnt from the first preview address the server gives. A fixed image on it
 * (`/reachable.gif`, nothing of any project) is loaded to tell; while it cannot be reached it is tried again
 * every few seconds, so the notice goes by itself when the port answers.
 */

export const REACHABLE_PATH = '/reachable.gif'
const RETRY_MS = 3000
/** A port that drops packets never answers: after this long it counts as unreachable (a late answer still counts). */
const PROBE_TIMEOUT_MS = 8000

export type Reach = 'unknown' | 'ok' | 'unreachable'

export class PreviewReach {
  origin = $state<string | null>(null)
  state = $state<Reach>('unknown')
  /** Grows each time the origin answers after it could not be reached: what failed to load is loaded again. */
  generation = $state(0)
  #probe = 0
  #pending = false
  #retry: ReturnType<typeof setTimeout> | undefined

  /** The preview origin's port, to name in the notice. */
  get port(): string | null {
    if (this.origin === null) return null
    const url = new URL(this.origin)
    return url.port || (url.protocol === 'https:' ? '443' : '80')
  }

  /** A preview address was given: learn its origin and find out whether it can be reached. */
  saw(address: string): void {
    let origin: string
    try {
      origin = new URL(address).origin
    } catch {
      return
    }
    if (origin === this.origin && this.state !== 'unknown') return
    if (origin !== this.origin) {
      this.origin = origin
      this.state = 'unknown'
      this.#pending = false
    }
    this.#check()
  }

  /** Something on the preview origin failed to load: ask whether the origin itself is out of reach. */
  failed(): void {
    if (this.state === 'ok') this.#check()
  }

  #check(): void {
    const origin = this.origin
    if (origin === null || this.#pending || typeof Image === 'undefined') return
    clearTimeout(this.#retry)
    this.#pending = true
    const probe = ++this.#probe
    const image = new Image()
    const timeout = setTimeout(() => settle(false), PROBE_TIMEOUT_MS)
    const settle = (reached: boolean) => {
      clearTimeout(timeout)
      if (origin !== this.origin) return
      if (reached) {
        if (this.state === 'unreachable') this.generation++
        this.state = 'ok'
        clearTimeout(this.#retry)
      } else if (probe === this.#probe) {
        this.state = 'unreachable'
        this.#retry = setTimeout(() => this.#check(), RETRY_MS)
      }
      if (probe === this.#probe) this.#pending = false
    }
    image.onload = () => settle(true)
    image.onerror = () => settle(false)
    image.src = `${origin}${REACHABLE_PATH}?probe=${Date.now()}-${probe}`
  }
}

/** One for the page: every preview of this server comes from the same origin. */
export const previewReach = new PreviewReach()
