/**
 * Usage and cost roll-ups (lane F, C8): what agent runs used, summed per task, per role and per day, from the
 * usage each run carries (`AgentRun.usage`, lane C's run index). A runtime that reports no figure leaves it
 * `null`, and a sum keeps that difference: a total is `null` ("not reported") when no run reported it, and
 * `reportedBy` says how many runs a total covers, so "1,200 tokens" is never shown for runs that reported none.
 *
 * Pure, and shared: the server and the browser sum the same way.
 */
import type { AgentRun, Usage } from './entities/runs.ts'

/** The figures a roll-up sums. */
export const USAGE_FIGURES = ['inputTokens', 'outputTokens', 'totalTokens', 'toolCalls', 'usd'] as const
export type UsageFigure = (typeof USAGE_FIGURES)[number]

export interface UsageTotals {
  runs: number
  /** Runs that reported no figure at all. */
  unreported: number
  /** The sum of each figure over the runs that reported it; null when none did. */
  sums: Record<UsageFigure, number | null>
  /** How many runs reported each figure. */
  reportedBy: Record<UsageFigure, number>
  /** Some of the dollars are Ratchet's budget estimate, not a bill. */
  usdEstimated: boolean
}

export interface UsageGroup {
  key: string
  totals: UsageTotals
}

export interface UsageRollup {
  total: UsageTotals
  byTask: UsageGroup[]
  byRole: UsageGroup[]
  byDay: UsageGroup[]
}

/**
 * A run's total tokens: the runtime's own total, else what it read plus what it wrote (with the cache parts it
 * reported), but only when it reported both. A runtime that reports only what it wrote (the local workers)
 * has no known total: counting its output as a total would mix two different figures in one sum.
 */
export function runTotalTokens(usage: Usage): number | null {
  if (usage.totalTokens !== null) return usage.totalTokens
  if (usage.inputTokens === null || usage.outputTokens === null) return null
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
}

function figureOf(run: AgentRun, figure: UsageFigure): number | null {
  if (figure === 'totalTokens') return runTotalTokens(run.usage)
  return run.usage[figure]
}

function emptyTotals(): UsageTotals {
  const none = () => Object.fromEntries(USAGE_FIGURES.map((figure) => [figure, null])) as Record<UsageFigure, null>
  const zero = () => Object.fromEntries(USAGE_FIGURES.map((figure) => [figure, 0])) as Record<UsageFigure, number>
  return { runs: 0, unreported: 0, sums: none(), reportedBy: zero(), usdEstimated: false }
}

function add(totals: UsageTotals, run: AgentRun): void {
  totals.runs += 1
  let any = false
  for (const figure of USAGE_FIGURES) {
    const value = figureOf(run, figure)
    if (value === null) continue
    any = true
    totals.sums[figure] = (totals.sums[figure] ?? 0) + value
    totals.reportedBy[figure] += 1
  }
  if (!any) totals.unreported += 1
  if (run.usage.usd !== null && run.usage.usdEstimated) totals.usdEstimated = true
}

/** The UTC day of a moment (`2026-11-19`); the browser passes the viewer's own day instead. */
export const utcDay = (iso: string): string => iso.slice(0, 10)

/** The words for a run without a time (it has not started, or nothing recorded when). */
export const NO_DAY = 'no time recorded'

/**
 * Sum the runs: all of them, per task (runs of no task left out), per role, and per day of each run's start
 * (`dayOf` names the day; groups of days in order, the others by their total cost, tokens and then name).
 */
export function rollUpUsage(runs: readonly AgentRun[], dayOf: (iso: string) => string = utcDay): UsageRollup {
  const total = emptyTotals()
  const groups = {
    task: new Map<string, UsageTotals>(),
    role: new Map<string, UsageTotals>(),
    day: new Map<string, UsageTotals>(),
  }
  const into = (map: Map<string, UsageTotals>, key: string, run: AgentRun) => {
    let totals = map.get(key)
    if (totals === undefined) {
      totals = emptyTotals()
      map.set(key, totals)
    }
    add(totals, run)
  }
  for (const run of runs) {
    add(total, run)
    if (run.taskId !== null) into(groups.task, run.taskId, run)
    into(groups.role, run.role, run)
    const at = run.startedAt ?? run.endedAt
    into(groups.day, at === null ? NO_DAY : dayOf(at), run)
  }
  const list = (map: Map<string, UsageTotals>) => [...map].map(([key, totals]) => ({ key, totals }))
  // By cost, then tokens (a group that reported only what it wrote still used more than one that reported
  // nothing), then name.
  const byCost = (a: UsageGroup, b: UsageGroup) =>
    (b.totals.sums.usd ?? -1) - (a.totals.sums.usd ?? -1) ||
    (b.totals.sums.totalTokens ?? -1) - (a.totals.sums.totalTokens ?? -1) ||
    (b.totals.sums.outputTokens ?? -1) - (a.totals.sums.outputTokens ?? -1) ||
    a.key.localeCompare(b.key, undefined, { numeric: true })
  return {
    total,
    byTask: list(groups.task).sort(byCost),
    byRole: list(groups.role).sort(byCost),
    byDay: list(groups.day).sort((a, b) => (a.key === NO_DAY ? 1 : b.key === NO_DAY ? -1 : a.key.localeCompare(b.key))),
  }
}
