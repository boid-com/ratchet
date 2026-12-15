import type { AgentRun } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { outcomeWords } from '../../src/lib/transcript/format.ts'
import { filtersFromQuery, filtersToQuery, NO_FILTERS, treeRows } from '../../src/routes/agents/tree.ts'

const NOW = Date.parse('2026-11-19T02:00:00Z')

function run(overrides: Partial<AgentRun> & Pick<AgentRun, 'id' | 'role'>): AgentRun {
  return {
    project: 'p',
    purpose: overrides.role,
    taskId: null,
    attempt: null,
    record: null,
    variant: null,
    runtime: 'dsh',
    runner: 'local',
    model: 'swift',
    sessionId: null,
    cwd: null,
    startedAt: '2026-11-19T01:00:00Z',
    endedAt: '2026-11-19T01:10:00Z',
    limitSeconds: 3600,
    status: 'finished',
    ended: 'normal',
    killReason: null,
    outcome: 'accepted',
    usage: {
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 10,
      totalTokens: null,
      usd: null,
      toolCalls: 3,
      toolErrors: null,
      usdEstimated: false,
    },
    steered: false,
    sources: [],
    ...overrides,
  }
}

const RUNS: AgentRun[] = [
  run({
    id: 'T1.a1.worker',
    role: 'worker',
    taskId: 'T1',
    attempt: 1,
    outcome: 'verify-fail',
    startedAt: '2026-11-19T00:00:00Z',
  }),
  run({ id: 'T1.a2.worker', role: 'worker', taskId: 'T1', attempt: 2, startedAt: '2026-11-19T00:30:00Z' }),
  run({
    id: 'T2.a1.worker',
    role: 'worker',
    taskId: 'T2',
    attempt: 1,
    status: 'running',
    outcome: null,
    endedAt: null,
  }),
  run({ id: 'T1.a1.verify', role: 'verify', taskId: 'T1', attempt: 1, runtime: 'codex', outcome: 'verify-fail' }),
  run({ id: 'manager.24', role: 'manager', record: 24, runtime: 'codex', outcome: 'ok' }),
  run({
    id: 'plan.98',
    role: 'plan',
    record: 98,
    runtime: 'codex',
    outcome: 'admitted',
    startedAt: '2026-11-12T00:00:00Z',
    endedAt: '2026-11-12T00:01:00Z',
  }),
]
const TITLES = new Map([
  ['T1', 'Desert sand jet'],
  ['T2', 'Charging scarab'],
])

describe('agents tree (WP C6.1)', () => {
  it('groups by role, then task for task runs; running first at every level; counts per group', () => {
    const rows = treeRows(RUNS, NO_FILTERS, TITLES, new Set(), NOW)
    expect(rows.map((row) => (row.kind === 'run' ? `  ${row.key}` : row.key))).toEqual([
      'role:worker',
      'task:worker:T2',
      '  T2.a1.worker',
      'task:worker:T1',
      '  T1.a2.worker',
      '  T1.a1.worker',
      'role:verify',
      'task:verify:T1',
      '  T1.a1.verify',
      'role:plan',
      '  plan.98',
      'role:manager',
      '  manager.24',
    ])
    expect(rows[0]).toMatchObject({ kind: 'role', count: 3, running: 1 })
    expect(rows.find((row) => row.key === 'task:worker:T1')).toMatchObject({ title: 'Desert sand jet', count: 2 })
    expect(rows.find((row) => row.key === 'manager.24')).toMatchObject({ label: 'Manager 24' })
    expect(rows.find((row) => row.key === 'T1.a2.worker')).toMatchObject({ label: 'Try 2' })
  })

  it('folds a group', () => {
    const rows = treeRows(RUNS, NO_FILTERS, TITLES, new Set(['role:worker', 'task:verify:T1']), NOW)
    expect(rows.filter((row) => row.kind === 'run').map((row) => row.key)).toEqual(['plan.98', 'manager.24'])
  })
})

describe('agents filters (WP C6.2, AGT-7)', () => {
  const ids = (filters: Partial<typeof NO_FILTERS>) =>
    treeRows(RUNS, { ...NO_FILTERS, ...filters }, TITLES, new Set(), NOW)
      .filter((row) => row.kind === 'run')
      .map((row) => row.key)
      .sort()

  it('by role, runtime, outcome, task and time', () => {
    expect(ids({ roles: ['manager', 'plan'] })).toEqual(['manager.24', 'plan.98'])
    expect(ids({ runtime: 'codex' })).toEqual(['T1.a1.verify', 'manager.24', 'plan.98'])
    expect(ids({ outcome: 'verify-fail' })).toEqual(['T1.a1.verify', 'T1.a1.worker'])
    expect(ids({ task: 't2' })).toEqual(['T2.a1.worker'])
    expect(ids({ time: 'day' })).not.toContain('plan.98')
  })

  it('by text: task title, id, runtime words, outcome words, all words required', () => {
    expect(ids({ text: 'scarab' })).toEqual(['T2.a1.worker'])
    expect(ids({ text: 'codex manager' })).toEqual(['manager.24'])
    expect(ids({ text: 'sand jet reviewer' })).toEqual(['T1.a1.verify'])
  })

  it('round-trips through the query string, so a filtered view can be linked', () => {
    const filters = {
      roles: ['worker' as const],
      runtime: 'dsh' as const,
      outcome: 'accepted',
      task: 'T1',
      text: 'jet',
      time: 'day' as const,
    }
    const query = filtersToQuery(filters, new URLSearchParams('run=T1.a1.worker'))
    expect(query.get('run')).toBe('T1.a1.worker')
    expect(filtersFromQuery(query)).toEqual(filters)
    expect(filtersToQuery(NO_FILTERS, query).toString()).toBe('run=T1.a1.worker')
  })
})

describe('a worker’s try on the Agents page is a failure only when the change failed (live L6, the held try)', () => {
  it('tones a kept try ok, a held, stopped or waiting one as a warning, and a failed one as bad', () => {
    const tone = (outcome: string) => outcomeWords(run({ id: outcome, role: 'worker', outcome })).tone
    expect(['accepted', 'satisfied'].map(tone)).toEqual(['ok', 'ok'])
    expect(['verify-held', 'aborted', 'check-missing'].map(tone)).toEqual(['warn', 'warn', 'warn'])
    expect(['gate-fail', 'verify-fail', 'no-change'].map(tone)).toEqual(['bad', 'bad', 'bad'])
  })
})
