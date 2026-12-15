/**
 * Time stopped waiting for the human (DESIGN.md section 10, `stoppedForHuman`; principle 10).
 *
 * From the journal: a halt stands from `halt` to `unhalt`; a hold from `hold` to `hold.cleared` of its
 * kind. Halts and the holds only a person can clear (`HUMAN_HOLD_KINDS`) count as stopped waiting for
 * the human; the holds that clear themselves (`baseline`, `infra`, `verification`) as stopped for other
 * reasons. Overlapping stops are counted once, a stop still in force counts up to now, and `PAUSE` (the
 * human's own choice) is not counted. Notices stop nothing and are not counted.
 */
import { HUMAN_HOLD_KINDS } from './holds.mjs'

/** Holds that clear themselves once their cause is gone. */
export const SELF_CLEARING_KINDS = Object.freeze(['baseline', 'infra', 'verification'])

const HOUR_MS = 3_600_000

/**
 * @param {unknown} iso
 * @returns {number | null} epoch milliseconds, or null
 */
function timeOf(iso) {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : null
}

/**
 * The stop intervals the journal records, in two groups.
 * @param {readonly object[]} events journal events, oldest first
 * @param {number} now epoch milliseconds: the end of a stop still in force
 * @returns {{ human: { from: number, to: number, open: boolean, kind: string }[], other: { from: number, to: number, open: boolean, kind: string }[] }}
 */
export function stopIntervals(events, now) {
  const human = []
  const other = []
  let halted = null
  const holds = new Map()
  for (const event of events) {
    const at = timeOf(event?.ts)
    if (at === null) continue
    if (event.type === 'halt' && halted === null) halted = at
    else if (event.type === 'unhalt' && halted !== null) {
      human.push({ from: halted, to: at, open: false, kind: 'halt' })
      halted = null
    } else if (event.type === 'hold' && typeof event.kind === 'string' && !holds.has(event.kind)) {
      holds.set(event.kind, at)
    } else if (event.type === 'hold.cleared' && holds.has(event.kind)) {
      const list = HUMAN_HOLD_KINDS.includes(event.kind) ? human : SELF_CLEARING_KINDS.includes(event.kind) ? other : null
      list?.push({ from: holds.get(event.kind), to: at, open: false, kind: event.kind })
      holds.delete(event.kind)
    }
  }
  if (halted !== null) human.push({ from: halted, to: Math.max(halted, now), open: true, kind: 'halt' })
  for (const [kind, from] of holds) {
    const list = HUMAN_HOLD_KINDS.includes(kind) ? human : SELF_CLEARING_KINDS.includes(kind) ? other : null
    list?.push({ from, to: Math.max(from, now), open: true, kind })
  }
  return { human, other }
}

/**
 * Sum intervals clipped to a window, overlaps counted once.
 * @param {readonly { from: number, to: number, open: boolean }[]} intervals
 * @param {{ start: number, end: number }} window
 * @returns {{ ms: number, longestMs: number, now: boolean }}
 */
export function unionWithin(intervals, { start, end }) {
  const clipped = intervals
    .map((interval) => ({ from: Math.max(interval.from, start), to: Math.min(interval.to, end), open: interval.open }))
    .filter((interval) => interval.to > interval.from)
    .sort((a, b) => a.from - b.from)
  let ms = 0
  let longestMs = 0
  let current = null
  for (const interval of clipped) {
    if (current !== null && interval.from <= current.to) {
      current.to = Math.max(current.to, interval.to)
      continue
    }
    if (current !== null) {
      ms += current.to - current.from
      longestMs = Math.max(longestMs, current.to - current.from)
    }
    current = { from: interval.from, to: interval.to }
  }
  if (current !== null) {
    ms += current.to - current.from
    longestMs = Math.max(longestMs, current.to - current.from)
  }
  return { ms, longestMs, now: intervals.some((interval) => interval.open) }
}

/**
 * `stoppedForHuman` and `stoppedOther` for one window.
 * @param {readonly object[]} events journal events, oldest first
 * @param {{ since?: number | null, now: number }} options `since`: the window's start (null: from the first
 *   journal event)
 * @returns {{ stoppedForHuman: { ms: number, share: number | null, longestMs: number, now: boolean },
 *   stoppedOther: { ms: number, share: number | null, longestMs: number, now: boolean } }}
 */
export function stoppedTime(events, { since = null, now }) {
  const first = events.map((event) => timeOf(event?.ts)).find((at) => at !== null) ?? now
  const start = since ?? first
  const length = Math.max(0, now - start)
  const { human, other } = stopIntervals(events, now)
  const measure = (intervals) => {
    const total = unionWithin(intervals, { start, end: now })
    return { ms: total.ms, share: length === 0 ? null : Math.round((total.ms / length) * 10000) / 10000, longestMs: total.longestMs, now: total.now }
  }
  return { stoppedForHuman: measure(human), stoppedOther: measure(other) }
}

/**
 * A duration in plain words: `0 min`, `45 min`, `3 h 20 min`.
 * @param {number} ms
 * @returns {string}
 */
export function showDuration(ms) {
  const minutes = Math.round(Math.max(0, ms) / 60000)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/**
 * One plain sentence on the time stopped waiting for the human in a window.
 * @param {{ ms: number, now: boolean }} stopped
 * @param {number} hours the window
 * @returns {string}
 */
export function stoppedSentence(stopped, hours) {
  if (stopped.ms === 0) return `Work was never stopped for operator action in the last ${hours} hours.`
  return `Work was stopped for operator action for ${showDuration(stopped.ms)} in the last ${hours} hours${stopped.now ? ', and is stopped now' : ''}.`
}

export { HOUR_MS }
