/**
 * Live without a timer, for pages whose data is a small REST read (Steer, Settings): fetch again when the
 * journal records an event that may change it, and fold fetches asked for while one runs into one more.
 */
import type { JournalEvent } from '@ratchet-ui/shared'

/** Watches a growing journal for events that matter; the first look only marks where the page started. */
export class JournalCue {
  readonly #matters: (event: JournalEvent) => boolean
  #seen: number | null = null

  constructor(matters: (event: JournalEvent) => boolean) {
    this.#matters = matters
  }

  /** Whether an event newer than the last look matters. `events` is in `seq` order. */
  look(events: readonly JournalEvent[]): boolean {
    const last = events.at(-1)?.seq ?? null
    if (last === null) return false
    const seen = this.#seen
    this.#seen = Math.max(last, seen ?? last)
    if (seen === null || last <= seen) return false
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i] as JournalEvent
      if (event.seq <= seen) return false
      if (this.#matters(event)) return true
    }
    return false
  }
}

/** Runs `fetch` at most once at a time; a call while it runs makes it run once more afterwards. */
export function folded(fetch: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null
  let again = false
  return () => {
    if (running !== null) {
      again = true
      return running
    }
    running = (async () => {
      do {
        again = false
        await fetch()
      } while (again)
    })().finally(() => {
      running = null
    })
    return running
  }
}
