import { describe, expect, it } from 'vitest'
import type { AgentRun, RunUsage } from '../src/entities/runs.ts'
import { NO_DAY, rollUpUsage, runTotalTokens } from '../src/usage.ts'

const NOTHING: RunUsage = {
  inputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  outputTokens: null,
  totalTokens: null,
  usd: null,
  toolCalls: null,
  toolErrors: null,
  usdEstimated: false,
}

function run(
  id: string,
  role: AgentRun['role'],
  taskId: string | null,
  usage: Partial<RunUsage>,
  startedAt: string | null = '2026-11-18T23:30:00Z',
): AgentRun {
  return {
    id,
    project: 'p',
    role,
    purpose: role,
    taskId,
    attempt: taskId === null ? null : 1,
    record: null,
    variant: null,
    runtime: 'dsh',
    runner: 'local',
    model: null,
    sessionId: null,
    cwd: null,
    startedAt,
    endedAt: null,
    limitSeconds: null,
    status: 'finished',
    ended: 'normal',
    killReason: null,
    outcome: null,
    usage: { ...NOTHING, ...usage },
    steered: false,
    sources: [],
  }
}

const RUNS = [
  // A local worker: output tokens and tool calls from the journal, no cost.
  run('w1', 'worker', 'T1', { outputTokens: 1000, toolCalls: 20 }),
  run('w2', 'worker', 'T1', { outputTokens: 500, toolCalls: 5 }, '2026-11-19T01:00:00Z'),
  // A cloud reviewer: tokens and Ratchet's cost estimate.
  run('v1', 'verify', 'T1', { inputTokens: 2000, outputTokens: 300, usd: 0.5, usdEstimated: true }),
  // A runtime that reported nothing at all.
  run('c1', 'coach', 'T2', {}),
  // A planner run of no task, and one with no time recorded.
  run('p1', 'plan', null, { totalTokens: 9000, usd: 1.25 }, '2026-11-19T02:00:00Z'),
  run('p2', 'plan', null, { usd: 0.25 }, null),
]

describe('usage and cost roll-ups (C8)', () => {
  it('sums each figure over the runs that reported it, and says how many did', () => {
    const { total } = rollUpUsage(RUNS)
    expect(total.runs).toBe(6)
    expect(total.unreported).toBe(1)
    expect(total.sums).toEqual({
      inputTokens: 2000,
      outputTokens: 1800,
      // Each run's own total, else input plus output when both are known: 2300 + 9000. The workers reported
      // only their output, which is not a total (it was counted as one before 04:50, 19 Nov).
      totalTokens: 11_300,
      toolCalls: 25,
      usd: 2,
    })
    expect(total.reportedBy).toEqual({ inputTokens: 1, outputTokens: 3, totalTokens: 2, toolCalls: 2, usd: 3 })
    expect(total.usdEstimated).toBe(true)
  })

  it('a figure no run reported is null ("not reported"), never 0', () => {
    const coach = rollUpUsage(RUNS).byRole.find((group) => group.key === 'coach')
    expect(coach?.totals.sums).toEqual({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      toolCalls: null,
      usd: null,
    })
    expect(coach?.totals.unreported).toBe(1)
  })

  it('per task (runs of no task left out), per role by cost, per day of the start', () => {
    const rollup = rollUpUsage(RUNS)
    expect(rollup.byTask.map((group) => [group.key, group.totals.runs, group.totals.sums.usd])).toEqual([
      ['T1', 3, 0.5],
      ['T2', 1, null],
    ])
    expect(rollup.byRole.map((group) => group.key)).toEqual(['plan', 'verify', 'worker', 'coach'])
    expect(rollup.byDay.map((group) => [group.key, group.totals.runs])).toEqual([
      ['2026-11-18', 3],
      ['2026-11-19', 2],
      [NO_DAY, 1],
    ])
    // The viewer's own day (UTC+7 here) moves a run across midnight.
    const local = rollUpUsage(RUNS, (iso) => new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(0, 10))
    expect(local.byDay.map((group) => [group.key, group.totals.runs])).toEqual([
      ['2026-11-19', 5],
      [NO_DAY, 1],
    ])
  })

  it('a run’s total tokens: its own total, else input plus output when both are known, else not reported', () => {
    expect(runTotalTokens({ ...NOTHING, totalTokens: 7, outputTokens: 3 })).toBe(7)
    expect(runTotalTokens({ ...NOTHING, inputTokens: 4, outputTokens: 3 })).toBe(7)
    expect(runTotalTokens({ ...NOTHING, inputTokens: 4, cacheReadTokens: 10, outputTokens: 3 })).toBe(17)
    // Only what it wrote (a running project's local workers), or only what it read: no total.
    expect(runTotalTokens({ ...NOTHING, outputTokens: 3 })).toBeNull()
    expect(runTotalTokens({ ...NOTHING, inputTokens: 4 })).toBeNull()
    expect(runTotalTokens(NOTHING)).toBeNull()
  })
})
