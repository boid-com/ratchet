/**
 * Was the server watching the project at a moment? (lane F) Between two periods of watching it was not
 * running: a past page then shows the last state it saw, and says so.
 */

/** A period's end is known to within the recorder's beat (one minute); this much later still counts. */
export const WATCH_SLACK_MS = 90_000

export interface Gap {
  /** The last moment the server saw before the gap. */
  lastSeen: number
  /** When it began watching again. */
  resumed: number
}

/**
 * Null when the server was watching at `moment` (the latest period counts as still open); otherwise the
 * gap it falls in: the last moment the server saw before it and when it watched again.
 */
export function gapAt(watched: readonly { from: string; to: string }[], moment: number): Gap | null {
  let lastSeen: number | null = null
  for (const [i, period] of watched.entries()) {
    const from = Date.parse(period.from)
    const to = Date.parse(period.to)
    if (moment < from) return lastSeen === null ? null : { lastSeen, resumed: from }
    if (moment <= to + WATCH_SLACK_MS || i === watched.length - 1) return null
    lastSeen = to
  }
  return null
}
