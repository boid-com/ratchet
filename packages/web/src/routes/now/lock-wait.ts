/**
 * What a command typed elsewhere waits for, said truly (FU2 item 2). It waits for Ratchet's lock. A cycle
 * holds the lock most of the time (research 04: about 94 %), so a command can wait through several cycles:
 * "for the current cycle to finish" is true only when it began waiting during the cycle that holds the lock
 * now. On the live run a command had waited 2 h 21 min while the cycle holding the lock was 1 h 4 min old.
 */
import { formatDuration, timeOf } from '../../lib/format/time.ts'

/** The lock's holder as the supervisor reports it (`mode`: a cycle, a command, or not known). */
export interface LockHolder {
  mode: string
  startedAt: string | null
  stale: boolean
}

export interface LockWait {
  /** "for the current cycle to finish", "for Ratchet's lock, which nothing holds right now", … */
  forWhat: string
  /** When others went first: who holds the lock now and since when; else null. */
  passedOver: string | null
}

export function lockWait(since: string | null, holder: LockHolder | null, now: number): LockWait {
  if (holder === null) return { forWhat: "for Ratchet's lock, which nothing holds right now", passedOver: null }
  if (holder.stale) return { forWhat: "for Ratchet's lock, held by a process with no sign of life", passedOver: null }
  const what = holder.mode === 'cli' ? 'command' : holder.mode === 'tick' ? 'cycle' : 'process'
  const waiting = timeOf(since)
  const held = timeOf(holder.startedAt)
  if (waiting === null || held === null)
    return { forWhat: `for Ratchet's lock, which a ${what} holds now`, passedOver: null }
  if (waiting >= held) return { forWhat: `for the current ${what} to finish`, passedOver: null }
  return {
    forWhat: "for Ratchet's lock",
    passedOver: `others took it first, and the ${what} holding it now started ${formatDuration(now - held)} ago`,
  }
}

/** One command's line: "Has waited 2 h 21 min for Ratchet's lock; others took it first, and …". */
export function lockWaitLine(since: string | null, holder: LockHolder | null, now: number): string {
  const start = timeOf(since)
  const has = start === null ? 'Waits' : `Has waited ${formatDuration(now - start, { seconds: true })}`
  const wait = lockWait(since, holder, now)
  return `${has} ${wait.forWhat}${wait.passedOver === null ? '' : `; ${wait.passedOver}`}`
}

/** Several commands in one line, said of the one that has waited longest. */
export function lockWaitSummary(oldest: string | null, holder: LockHolder | null, now: number): string {
  const start = timeOf(oldest)
  const waited = start === null ? 'a while' : formatDuration(now - start, { seconds: true })
  const wait = lockWait(oldest, holder, now)
  return `They wait ${wait.forWhat}; the oldest has waited ${waited}${wait.passedOver === null ? '' : `: ${wait.passedOver}`}.`
}
