/**
 * Time series for the Health panel and the Settings page (PRODUCT NOW-10, SET-1; lane F, F3): what Ratchet
 * does not keep. Pure: journal events, budget samples and finished activity and waiting intervals in,
 * compact series out.
 *
 * Definitions follow Ratchet's own (`metrics.mjs`) where it has one:
 *  - a worker generating: `attempt.end` of a runner that is not frontier, its run (`ms`, ending at the
 *    event) minus `toolWaitMs`, spread over the hours it covers (`localBusyTime`, by hour)
 *  - a try's end: `attempt.end` that is not `resumed` or `reconciled` (a late verification journals a
 *    second one); its run time is `ms`, its tool calls `toolCalls`
 *  - a review's time: `verify.result` that `ran`, its `ms` (`reviewTime`)
 *  - a role's runs: the journal event each run of a role ends with (`attempt.start` for workers)
 */
import type { JournalEvent, Series } from '@ratchet-ui/shared'
import type { BudgetSample } from './summary.ts'

const HOUR_MS = 3_600_000

/** The journal event types the series read (the others are not loaded at all). */
export const SERIES_TYPES = [
  'attempt.start',
  'attempt.end',
  'verify.result',
  'coach.result',
  'canary.result',
  'plan.result',
  'sizing.result',
  'manager.result',
  'audit.result',
] as const

/** A finished interval: an activity of the full suite or a baseline, or a command waiting for the lock. */
export interface Interval {
  fromMs: number
  toMs: number
}

export interface SeriesInput {
  fromMs: number
  toMs: number
  /** When the mirrored journal starts (null: nothing mirrored): earlier hours are not known. */
  coveredFromMs?: number | null
  /** Journal events of the window, oldest first. */
  events: readonly JournalEvent[]
  budget: readonly BudgetSample[]
  /** Whether a runner is frontier (the project's configuration). */
  isFrontier(runner: string): boolean
  /** Which runner each role uses (`config.roles`), for roles whose journal event names none. */
  roles: { planner: string | null; manager: string | null; auditor: string | null }
  suiteRuns: readonly Interval[]
  commandWaits: readonly Interval[]
}

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const str = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null)
const iso = (ms: number) => new Date(ms).toISOString()

/**
 * A sample's spread: the median as Ratchet computes it (`metrics.mjs` reviewTime: the middle value, or the
 * mean of the two middle ones), other quantiles by nearest rank; two decimals; nulls while it is empty.
 */
export function distribution(values: readonly number[]): Series['distributions']['trySeconds'] {
  const sorted = [...values].sort((a, b) => a - b)
  const count = sorted.length
  const round = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100)
  const rank = (q: number) => (count === 0 ? null : (sorted[Math.min(count - 1, Math.ceil(q * count) - 1)] ?? null))
  const middle = Math.floor(count / 2)
  const median =
    count === 0
      ? null
      : count % 2 === 1
        ? (sorted[middle] ?? null)
        : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
  return {
    count,
    min: round(sorted[0] ?? null),
    p50: round(median),
    p90: round(rank(0.9)),
    p99: round(rank(0.99)),
    max: round(sorted.at(-1) ?? null),
    mean: count === 0 ? null : round(sorted.reduce((sum, value) => sum + value, 0) / count),
  }
}

/** The role a run belongs to and the runner it used, from the event that records the run. */
function runOf(event: JournalEvent, roles: SeriesInput['roles']): { role: string; runner: string | null } | null {
  switch (event.type) {
    case 'attempt.start':
      return { role: 'worker', runner: str(event.runner) }
    case 'verify.result':
      return event.ran === true ? { role: 'reviewer', runner: str(event.runner) } : null
    case 'coach.result':
      return { role: 'coach', runner: str(event.runner) }
    case 'canary.result':
      return { role: 'reviewer self-test', runner: str(event.runner) }
    case 'plan.result':
      return { role: 'planner', runner: roles.planner }
    case 'sizing.result':
      return { role: 'size check', runner: roles.planner }
    case 'manager.result':
      return { role: 'manager', runner: roles.manager }
    case 'audit.result':
      return { role: 'auditor', runner: roles.auditor }
    default:
      return null
  }
}

const isTryEnd = (event: JournalEvent) =>
  event.type === 'attempt.end' && event.resumed !== true && event.reconciled !== true

export function seriesOf(input: SeriesInput): Series {
  const { fromMs, toMs } = input
  const firstHour = Math.floor(fromMs / HOUR_MS) * HOUR_MS
  const hours: Series['hours'] = []
  for (let at = firstHour; at < toMs; at += HOUR_MS) hours.push({ hour: iso(at), workerBusyShare: 0, tries: {} })
  const hourOf = (ms: number) => hours[Math.floor((ms - firstHour) / HOUR_MS)]
  const busyMs = new Array<number>(hours.length).fill(0)

  const days = new Map<string, Series['days'][number]>()
  const day = (name: string) => {
    let entry = days.get(name)
    if (entry === undefined) {
      entry = { day: name, calls: null, usd: null, runs: [] }
      days.set(name, entry)
    }
    return entry
  }

  const trySeconds: number[] = []
  const toolCalls: number[] = []
  const reviewSeconds: number[] = []

  for (const event of input.events) {
    const at = Date.parse(event.ts)
    if (!Number.isFinite(at) || at < fromMs || at >= toMs) continue
    if (isTryEnd(event)) {
      const outcome = str(event.outcome) ?? 'unknown'
      const bucket = hourOf(at)
      if (bucket) bucket.tries[outcome] = (bucket.tries[outcome] ?? 0) + 1
      const ms = num(event.ms)
      if (ms !== null) trySeconds.push(ms / 1000)
      const calls = num(event.toolCalls)
      if (calls !== null) toolCalls.push(calls)
      // Generating time of a local worker, spread over the hours its run covered (within the window).
      const runner = str(event.runner)
      if (ms !== null && ms > 0 && runner !== null && !input.isFrontier(runner)) {
        const generating = Math.max(0, ms - (num(event.toolWaitMs) ?? 0))
        const start = at - ms
        for (let h = Math.max(firstHour, Math.floor(start / HOUR_MS) * HOUR_MS); h < at; h += HOUR_MS) {
          const inside = Math.min(at, h + HOUR_MS, toMs) - Math.max(start, h, fromMs)
          const index = Math.floor((h - firstHour) / HOUR_MS)
          if (inside > 0 && index >= 0 && index < busyMs.length)
            busyMs[index] = (busyMs[index] ?? 0) + generating * (inside / ms)
        }
      }
    }
    if (event.type === 'verify.result' && event.ran === true) {
      const ms = num(event.ms)
      if (ms !== null && ms >= 0) reviewSeconds.push(ms / 1000)
    }
    const run = runOf(event, input.roles)
    if (run !== null) {
      const entry = day(event.ts.slice(0, 10))
      const frontier = run.runner !== null && input.isFrontier(run.runner)
      const found = entry.runs.find((item) => item.role === run.role && item.frontier === frontier)
      if (found) found.runs += 1
      else entry.runs.push({ role: run.role, frontier, runs: 1 })
    }
  }
  const covered = input.coveredFromMs === undefined ? fromMs : input.coveredFromMs
  hours.forEach((hour, index) => {
    const start = Date.parse(hour.hour)
    // An hour that ended before the journal was mirrored is not known: not 0 %.
    if (covered === null || start + HOUR_MS <= covered) {
      hour.workerBusyShare = null
      return
    }
    const length = Math.min(start + HOUR_MS, toMs) - Math.max(start, fromMs)
    hour.workerBusyShare = length <= 0 ? 0 : Math.round(((busyMs[index] ?? 0) / length) * 10_000) / 10_000
  })

  // Spend: Ratchet's counters per UTC day only grow (the day's last sample is its total).
  const budget: Series['budget'] = []
  for (const sample of input.budget) {
    if (sample.atMs < fromMs || sample.atMs > toMs) continue
    budget.push({ at: iso(sample.atMs), day: sample.day, calls: sample.calls, usd: sample.usd })
    if (sample.day !== null) {
      const entry = day(sample.day)
      entry.calls = Math.max(entry.calls ?? 0, sample.calls)
      entry.usd = Math.max(entry.usd ?? 0, sample.usd)
    }
  }

  const seconds = (intervals: readonly Interval[]) =>
    intervals
      .filter((interval) => interval.toMs >= fromMs && interval.toMs < toMs)
      .map((interval) => (interval.toMs - interval.fromMs) / 1000)
  return {
    from: iso(fromMs),
    to: iso(toMs),
    coveredFrom: covered === null ? null : iso(Math.max(covered, fromMs)),
    budget,
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    hours,
    distributions: {
      trySeconds: distribution(trySeconds),
      toolCallsPerTry: distribution(toolCalls),
      reviewSeconds: distribution(reviewSeconds),
      suiteSeconds: distribution(seconds(input.suiteRuns)),
      commandWaitSeconds: distribution(seconds(input.commandWaits)),
    },
  }
}
