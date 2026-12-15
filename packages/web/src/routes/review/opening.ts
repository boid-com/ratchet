/**
 * Which version Review opens on (F-FU1). The owner comes to Review to look at what the agents made, and on a
 * real run most versions have nothing to look at (11 of 73 on the platformer). Opened without a version in
 * the address, the page shows the newest version that has something to look at, and says how many newer
 * ones it passed over; when no version has anything, the newest. In the past (`?at=`) the same rule runs
 * on the timeline as it was at that moment, so it finds the newest version *then* with something.
 */
import type { IntegrationEntry } from '@ratchet-ui/shared'

/** `?only=previews`: the strip shows only the versions with something to look at. */
export const ONLY_PREVIEWS = 'previews'

/** A version has something to look at when anything (a screenshot, a clip, a log, a build…) is bound to it. */
export const hasSomething = (entry: IntegrationEntry): boolean => entry.previews > 0

export interface Opening {
  /** The index to open; -1 for an empty timeline. */
  index: number
  /** Newer versions passed over because they have nothing to look at. */
  skipped: number
  /** Whether any version has something to look at. */
  any: boolean
}

export function openingVersion(entries: readonly IntegrationEntry[]): Opening {
  const index = newestWithSomething(entries)
  if (index < 0) return { index: entries.length - 1, skipped: 0, any: false }
  return { index, skipped: entries.length - 1 - index, any: true }
}

/** The index of the newest version with something to look at, or -1. */
export function newestWithSomething(entries: readonly IntegrationEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) if (hasSomething(entries[i] as IntegrationEntry)) return i
  return -1
}

/** How many versions have something to look at. */
export const countWithSomething = (entries: readonly IntegrationEntry[]): number =>
  entries.reduce((n, entry) => n + (hasSomething(entry) ? 1 : 0), 0)
