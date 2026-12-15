/**
 * The one clock every relative time and duration reads. It ticks once a second, and only while something
 * on the page reads it (`createSubscriber`), so an idle page does no work. `skewMs` corrects for a
 * browser clock that differs from the server's (set from the socket's `hello.serverTime`).
 *
 * In history mode (`?at=`) the clock stands still at the moment shown (lane F): a past page measures "12 min
 * ago" and "3 min of 30" from then, not from today.
 */
import { createSubscriber } from 'svelte/reactivity'

export class Clock {
  #now: number
  #subscribe: () => void
  /** Server time minus browser time, in milliseconds. */
  skewMs = 0
  /** The moment a past page shows, or null for the present. */
  #frozen = $state<number | null>(null)

  constructor(intervalMs = 1000) {
    this.#now = Date.now()
    this.#subscribe = createSubscriber((update) => {
      this.#now = Date.now()
      const timer = setInterval(() => {
        this.#now = Date.now()
        update()
      }, intervalMs)
      return () => clearInterval(timer)
    })
  }

  /** The current time in epoch milliseconds, on the server's clock; reactive. In history mode, the moment shown. */
  get now(): number {
    return this.#frozen ?? this.present
  }

  /** The real current time, even in history mode (the history control reaches from the past to now); reactive. */
  get present(): number {
    this.#subscribe()
    return this.#now + this.skewMs
  }

  /** Stand still at a moment (history mode), or run again with null. */
  freezeAt(moment: number | null): void {
    this.#frozen = moment !== null && Number.isFinite(moment) ? moment : null
  }

  /** Align with the server: call with the server's current time when it is known. */
  syncTo(serverTime: string | number): void {
    const server = typeof serverTime === 'number' ? serverTime : Date.parse(serverTime)
    if (Number.isFinite(server)) this.skewMs = server - Date.now()
  }
}

export const clock = new Clock()
