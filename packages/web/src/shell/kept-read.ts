/**
 * Reads kept for a short while, by path: the palette asks for every project's runs list each time it opens,
 * and a large project's list is hundreds of kilobytes of server work (the live platformer's: 630 KB, 0.4 s).
 * Short enough that a run started a moment ago still shows on the next open. A failed read is not kept.
 */
export const KEEP_MS = 30_000

export class KeptReads {
  readonly #kept = new Map<string, { at: number; value: Promise<unknown> }>()
  readonly #now: () => number

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  read<T>(path: string, read: () => Promise<T>): Promise<T> {
    const now = this.#now()
    const hit = this.#kept.get(path)
    if (hit && now - hit.at < KEEP_MS) return hit.value as Promise<T>
    const value = read()
    this.#kept.set(path, { at: now, value })
    value.catch(() => {
      if (this.#kept.get(path)?.value === value) this.#kept.delete(path)
    })
    return value
  }
}
