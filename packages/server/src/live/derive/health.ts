/**
 * Health (PRODUCT NOW-10): the numbers of `ratchet metrics`, computed from the records the index holds, with
 * Ratchet's own definitions (`metrics.mjs` windowCounts, localBusyTime, suiteStatus; `stopped.mjs`
 * stoppedTime; release da327fb). They are mirrored, not imported: every vendored module's imports reach
 * `lock.mjs`, which looks at `/proc` when it loads (RULINGS 12 asks that an imported module touch no file).
 * A test compares the results with `ratchet metrics --json` on a sandbox.
 */
import type { JournalEvent, RunHealth, StateRecord, Task } from '@ratchet-ui/shared'
import type { ConfigFacts } from '../../ratchet/read/config.ts'
import { pricingOf } from './pricing.ts'

const HOUR_MS = 3_600_000
export const WINDOW_HOURS = 24
const DONE_HONOURED = new Set(['accepted', 'verify-held', 'integration-conflict'])
/** Holds only a person can clear (`holds.mjs` HUMAN_HOLD_KINDS). */
const HUMAN_HOLD_KINDS = new Set(['review-queue', 'escalations', 'no-progress', 'audit', 'integration-checked-out'])
/** The journal events health is computed from (the index keeps these for the whole retained journal). */
export const HEALTH_EVENT_TYPES = new Set(['attempt.end', 'halt', 'unhalt', 'hold', 'hold.cleared', 'batch.result'])

/** `metrics.mjs` ratio: four decimals; null for an empty denominator. */
export function ratio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null
  return Math.round((numerator / denominator) * 10_000) / 10_000
}

const timeOf = (iso: string | null | undefined) => {
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
  return Number.isFinite(at) ? at : null
}
const inWindow = (iso: string | null | undefined, since: number | null) =>
  since === null || (timeOf(iso) ?? -1) >= since

/** Attempts, accepted tasks and the two rates of `windowCounts`. */
export function windowCounts(tasks: readonly Task[], since: number | null) {
  let attempts = 0
  let workerRan = 0
  let claimedDone = 0
  let falseDone = 0
  let acceptedAttempts = 0
  let accepted = 0
  for (const task of tasks) {
    if (task.accepted !== null && inWindow(task.accepted.at, since)) accepted += 1
    for (const attempt of task.attempts) {
      if (!inWindow(attempt.endedAt ?? attempt.startedAt, since)) continue
      attempts += 1
      if (attempt.ended !== null) workerRan += 1
      if (attempt.claimedDone === true) {
        claimedDone += 1
        if (!DONE_HONOURED.has(attempt.outcome ?? '')) falseDone += 1
      }
      if (attempt.outcome === 'accepted') acceptedAttempts += 1
    }
  }
  return {
    attempts,
    accepted,
    acceptRate: ratio(acceptedAttempts, workerRan),
    falseDoneRate: ratio(falseDone, claimedDone),
  }
}

/** `localBusyTime`: time a non-frontier worker was generating within the window (all time from `first`). */
export function localBusy(
  events: readonly JournalEvent[],
  since: number | null,
  now: number,
  facts: ConfigFacts,
  first: number,
) {
  const start = since ?? first
  let ms = 0
  for (const event of events) {
    if (event.type !== 'attempt.end' || event.resumed === true || event.reconciled === true) continue
    if (typeof event.runner !== 'string' || facts.runners[event.runner]?.frontier === true) continue
    const runMs = typeof event.ms === 'number' && Number.isFinite(event.ms) ? event.ms : 0
    if (runMs <= 0) continue
    const end = timeOf(event.ts)
    if (end === null) continue
    const inside = Math.max(0, Math.min(end, now) - Math.max(end - runMs, start))
    if (inside === 0) continue
    const toolWait = typeof event.toolWaitMs === 'number' && Number.isFinite(event.toolWaitMs) ? event.toolWaitMs : 0
    ms += Math.max(0, runMs - toolWait) * (inside / runMs)
  }
  const length = Math.max(0, now - start)
  return { ms: Math.round(ms), share: length === 0 ? null : ratio(ms, length) }
}

/** `stoppedTime(…).stoppedForHuman`: time no new work could start until a person acted. */
export function stoppedForPerson(events: readonly JournalEvent[], since: number | null, now: number, first: number) {
  const start = since ?? first
  const intervals: { from: number; to: number }[] = []
  let halted: number | null = null
  const holds = new Map<string, number>()
  for (const event of events) {
    const at = timeOf(event.ts)
    if (at === null) continue
    const kind = typeof event.kind === 'string' ? event.kind : null
    if (event.type === 'halt' && halted === null) halted = at
    else if (event.type === 'unhalt' && halted !== null) {
      intervals.push({ from: halted, to: at })
      halted = null
    } else if (event.type === 'hold' && kind !== null && !holds.has(kind)) holds.set(kind, at)
    else if (event.type === 'hold.cleared' && kind !== null && holds.has(kind)) {
      if (HUMAN_HOLD_KINDS.has(kind)) intervals.push({ from: holds.get(kind) ?? at, to: at })
      holds.delete(kind)
    }
  }
  if (halted !== null) intervals.push({ from: halted, to: Math.max(halted, now) })
  for (const [kind, from] of holds) if (HUMAN_HOLD_KINDS.has(kind)) intervals.push({ from, to: Math.max(from, now) })
  const clipped = intervals
    .map((interval) => ({ from: Math.max(interval.from, start), to: Math.min(interval.to, now) }))
    .filter((interval) => interval.to > interval.from)
    .sort((a, b) => a.from - b.from)
  let ms = 0
  let current: { from: number; to: number } | null = null
  for (const interval of clipped) {
    if (current !== null && interval.from <= current.to) {
      current.to = Math.max(current.to, interval.to)
      continue
    }
    if (current !== null) ms += current.to - current.from
    current = { ...interval }
  }
  if (current !== null) ms += current.to - current.from
  const length = Math.max(0, now - start)
  return { ms, share: length === 0 ? null : Math.round((ms / length) * 10_000) / 10_000 }
}

/** `suiteStatus`: when the full suite last passed, since when it fails, the newest run. */
export function suiteState(state: StateRecord | null, events: readonly JournalEvent[]): RunHealth['suite'] {
  const batch = state?.batch ?? null
  const last = events.findLast((event) => event.type === 'batch.result') ?? null
  if (batch?.failing) {
    const failing = batch.failing
    const since =
      events.find((event) => event.type === 'batch.result' && event.result !== 'pass' && event.tip === failing.tip)
        ?.ts ?? failing.at
    return { state: 'failing', since, lastRunAt: last?.ts ?? null }
  }
  if (batch?.at) {
    // Ratchet rewrites `batch.at` at every pass; the green streak began at the first pass after the last failure.
    const results = events.filter((event) => event.type === 'batch.result')
    const lastBad = results.findLastIndex((event) => event.result !== 'pass')
    const streak = results.slice(lastBad + 1).find((event) => event.result === 'pass')?.ts ?? batch.at
    return { state: 'passing', since: streak, lastRunAt: last?.ts ?? null }
  }
  return { state: 'unknown', since: null, lastRunAt: last?.ts ?? null }
}

export interface HealthInput {
  tasks: readonly Task[]
  /** Journal events of `HEALTH_EVENT_TYPES`, oldest first, over the whole retained journal. */
  events: readonly JournalEvent[]
  /** The time of the first retained journal event of any type: the start of "all time". */
  firstAt: string | null
  state: StateRecord | null
  facts: ConfigFacts
  now: Date
}

/** Whether a worker of this project can run on a local runner (`metrics.mjs` counts busy time of those only). */
function hasLocalWorker(facts: ConfigFacts): boolean {
  return facts.roles.worker.some((runner) => facts.runners[runner]?.frontier !== true)
}

export function healthOf({ tasks, events, firstAt, state, facts, now }: HealthInput): RunHealth {
  const at = now.getTime()
  // With only cloud workers the local share is always 0: say nothing rather than a misleading 0 %.
  const local = hasLocalWorker(facts)
  const first = timeOf(firstAt) ?? at
  const window = (since: number | null) => {
    const counts = windowCounts(tasks, since)
    const busy = localBusy(events, since, at, facts, first)
    const stopped = stoppedForPerson(events, since, at, first)
    return {
      localBusyShare: local ? busy.share : null,
      attempts: counts.attempts,
      accepted: counts.accepted,
      acceptRate: counts.acceptRate,
      falseDoneRate: counts.falseDoneRate,
      triesPerAccepted: counts.accepted === 0 ? null : Math.round((counts.attempts / counts.accepted) * 100) / 100,
      stoppedForPersonMs: stopped.ms,
      stoppedForPersonShare: stopped.share,
    }
  }
  const day = now.toISOString().slice(0, 10)
  const today = state !== null && state.budget.day === day
  const usd = today ? (state?.budget.frontierUsd ?? 0) : 0
  const hours = (at - Date.parse(`${day}T00:00:00.000Z`)) / HOUR_MS
  return {
    last24h: window(at - WINDOW_HOURS * HOUR_MS),
    allTime: window(null),
    frontierToday: {
      calls: today ? (state?.budget.frontierCalls ?? 0) : 0,
      usd,
      maxCalls: facts.budget.frontier.maxCallsPerDay,
      maxUsd: facts.budget.frontier.maxUsdPerDay,
      usdPerHour: hours <= 0 ? null : Math.round((usd / hours) * 100) / 100,
      pricing: pricingOf(facts),
    },
    suite: suiteState(state, events),
  }
}
