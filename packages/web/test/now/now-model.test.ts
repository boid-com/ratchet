import type { AgentEvent, RunOrderEntry } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import {
  beingBuilt,
  laneOrder,
  lastSteps,
  latestFinished,
  nextTasks,
  notGoingWell,
  progressGroups,
  questionCards,
  waitingTasks,
  withoutLabel,
} from '../../src/routes/now/now-model.ts'
import { activity, iso, question, T0, task } from '../fixtures/project-view.ts'

const MIN = 60_000

describe('NOW-1 statements', () => {
  it('the latest finished work is the newest accepted, merged or satisfied task', () => {
    const tasks = [
      task({ id: 'T1', status: 'merged', accepted: { commit: 'a', at: iso(-60 * MIN) } }),
      task({ id: 'T2', status: 'accepted', accepted: { commit: 'b', at: iso(-25 * MIN) } }),
      task({ id: 'T3', status: 'ready' }),
      task({ id: 'T4', status: 'ready', accepted: { commit: 'c', at: iso(-1 * MIN) } }), // taken back out
    ]
    expect(latestFinished(tasks).map((t) => t.id)).toEqual(['T2'])
    expect(latestFinished(tasks, 5).map((t) => t.id)).toEqual(['T2', 'T1'])
    expect(latestFinished([])).toEqual([])
  })

  it('being built means a try is running now; work that only waits for its review is not being built', () => {
    const tasks = [
      task({ id: 'T1', status: 'running', running: { n: 2, startedAt: iso(-5 * MIN) } }),
      task({ id: 'T2', status: 'gated' }),
      task({ id: 'T3', status: 'ready' }),
    ]
    expect(beingBuilt(tasks).map((t) => t.id)).toEqual(['T1'])
  })
})

describe('NOW-4 lanes', () => {
  it('orders workers first, then reviewers and coaches, then the rest, each by start', () => {
    const lanes = laneOrder([
      activity({ id: 'a3', kind: 'baseline', startedAt: iso(-9 * MIN) }),
      activity({ id: 'a2', kind: 'verify', startedAt: iso(-2 * MIN) }),
      activity({ id: 'a1', kind: 'worker', startedAt: iso(-1 * MIN) }),
      activity({ id: 'a0', kind: 'worker', startedAt: iso(-3 * MIN) }),
    ])
    expect(lanes.map((a) => a.id)).toEqual(['a0', 'a1', 'a2', 'a3'])
  })
})

describe('NOW-5 nothing eligible', () => {
  it('lists the tasks that cannot start and what each waits for', () => {
    const entries = [
      { taskId: 'T1', position: 1, waitsFor: null },
      { taskId: 'T2', position: null, waitsFor: { kind: 'dependencies' as const, taskIds: ['T1'], detail: null } },
      { taskId: 'T3', position: null, waitsFor: null },
    ]
    expect(waitingTasks(entries).map((e) => e.taskId)).toEqual(['T2'])
  })
})

describe('NOW-9 not going well', () => {
  it('lists open tasks on their third try or with three reviewer checks, most tries first', () => {
    const rows = notGoingWell([
      task({ id: 'T1', tries: 2 }),
      task({ id: 'T2', tries: 3 }),
      task({ id: 'T3', tries: 1, reviewerChecks: 3 }),
      task({ id: 'T4', tries: 12, status: 'running' }),
      task({ id: 'T5', tries: 6, status: 'superseded' }),
      task({ id: 'T6', tries: 4, status: 'merged' }),
    ])
    expect(rows.map((r) => r.task.id)).toEqual(['T4', 'T2', 'T3'])
  })
})

describe('NOW-8 progress', () => {
  it('groups by requirement, then element, and keeps unmapped work as its own group', () => {
    const groups = progressGroups(
      [
        task({ id: 'T1', status: 'merged', requirements: ['R2', 'R10'], accepted: { commit: 'a', at: iso(0) } }),
        task({ id: 'T2', status: 'running', requirements: ['R2'], running: { n: 1, startedAt: iso(0) } }),
        task({ id: 'T3', status: 'ready', requirements: ['R10'] }),
        task({ id: 'T4', status: 'ready', element: 'platformer' }),
        task({ id: 'T5', status: 'blocked' }),
        task({ id: 'T6', status: 'superseded' }),
      ],
      [{ taskId: 'T3', position: 1, waitsFor: null }],
    )
    expect(groups.map((g) => g.key)).toEqual(['platformer', 'R2', 'R10', null])
    const byKey = Object.fromEntries(groups.map((g) => [String(g.key), g]))
    expect(byKey.R2?.finished.map((t) => t.id)).toEqual(['T1'])
    expect(byKey.R2?.building.map((t) => t.id)).toEqual(['T2'])
    expect(byKey.R10?.next.map((t) => t.id)).toEqual(['T3'])
    expect(byKey.platformer?.waiting).toBe(1)
    expect(byKey.null?.waiting).toBe(1)
  })

  it('follows Ratchet’s trace when the server sends one: a label counts under its requirement, an element is no group', () => {
    const groups = progressGroups(
      [
        task({ id: 'T1', status: 'ready', requirements: ['R2-01'], mappedTo: ['R2'] }),
        task({ id: 'T2', status: 'ready', element: 'platformer', mappedTo: [] }),
        task({ id: 'T3', status: 'ready', requirements: ['R9'], element: 'other', mappedTo: [] }),
      ],
      [],
    )
    expect(groups.map((g) => [g.key, g.waiting])).toEqual([
      ['R2', 1],
      [null, 2],
    ])
  })
})

describe('NOW-2 / NOW-3 question cards', () => {
  it('shows open questions of a lane oldest first, and recently resolved ones after them', () => {
    const cards = questionCards(
      [
        question({ id: 'E3', lane: 'you', createdAt: iso(-1 * MIN) }),
        question({ id: 'E1', lane: 'you', createdAt: iso(-30 * MIN) }),
        question({ id: 'E2', lane: 'you', status: 'resolved', resolvedAt: iso(-2 * MIN) }),
        question({ id: 'E0', lane: 'you', status: 'resolved', resolvedAt: iso(-60 * MIN) }),
        question({ id: 'E9', lane: 'operator' }),
      ],
      'you',
      T0,
    )
    expect(cards.map((q) => q.id)).toEqual(['E1', 'E3', 'E2'])
  })
})

describe('NOW-4: an agent’s last live steps in its lane', () => {
  const base = { run: 'T1.a1.worker', source: 'dsh', part: 0, ts: null, tsObserved: null, turn: null, step: null }
  const events = [
    { ...base, id: 'e1', seq: 1, kind: 'run.start' },
    { ...base, id: 'e2', seq: 2, kind: 'tool.call', callId: 'c1', name: 'read', input: {}, summary: 'src/add.mjs' },
    { ...base, id: 'e3', seq: 3, kind: 'usage' },
    {
      ...base,
      id: 'e4',
      seq: 4,
      kind: 'message',
      role: 'assistant',
      origin: 'agent',
      sourceKind: null,
      fixed: null,
      text: 'The add function is missing.\nI will write it.',
      chars: 40,
    },
    {
      ...base,
      id: 'e5',
      seq: 5,
      kind: 'tool.call',
      callId: 'c2',
      name: 'bash',
      input: {},
      summary: 'node test/add.check.mjs',
    },
    {
      ...base,
      id: 'e6',
      seq: 6,
      kind: 'tool.result',
      callId: 'c2',
      name: 'bash',
      isError: true,
      text: '',
      error: null,
      exitCode: 1,
      durationMs: 40,
      lost: false,
    },
    {
      ...base,
      id: 'e7',
      seq: 7,
      kind: 'message',
      role: 'user',
      origin: 'harness',
      sourceKind: null,
      fixed: null,
      text: 'brief',
      chars: 5,
    },
  ] as unknown as AgentEvent[]

  it('shows tool calls, what the agent said and a failed tool, newest last, three at most', () => {
    expect(lastSteps(events)).toEqual([
      { id: 'e4', text: '“The add function is missing.”', failed: false },
      { id: 'e5', text: '→ bash  node test/add.check.mjs', failed: false },
      { id: 'e6', text: '✗ bash failed', failed: true },
    ])
    expect(lastSteps(events, 5).map((s) => s.id)).toEqual(['e2', 'e4', 'e5', 'e6'])
    expect(lastSteps([])).toEqual([])
  })
})

describe('a card does not say its label twice', () => {
  it('drops a first sentence that only repeats the label', () => {
    expect(withoutLabel('A product question for you. Who is this for?', 'A product question for you')).toBe(
      'Who is this for?',
    )
    expect(withoutLabel('Who is this for?', 'A product question for you')).toBe('Who is this for?')
    expect(withoutLabel('A product question for you.', 'A product question for you')).toBe(
      'A product question for you.',
    )
  })
})

describe('Up next', () => {
  it('trusts the scheduler over task order and omits blocked, stale or running records', () => {
    const tasks = [
      task({ id: 'later' }),
      task({ id: 'first' }),
      task({ id: 'busy', status: 'running' }),
      task({ id: 'blocked', status: 'blocked' }),
      task({ id: 'waiting' }),
      task({ id: 'unranked' }),
      task({ id: 'leased', running: { n: 1, startedAt: iso(0) } }),
    ]
    const order: RunOrderEntry[] = [
      { taskId: 'later', position: 2, waitsFor: null },
      { taskId: 'unranked', position: null, waitsFor: null },
      { taskId: 'missing', position: 3, waitsFor: null },
      { taskId: 'busy', position: 4, waitsFor: null },
      { taskId: 'blocked', position: 5, waitsFor: null },
      { taskId: 'leased', position: 6, waitsFor: null },
      { taskId: 'waiting', position: 7, waitsFor: { kind: 'dependencies', taskIds: ['first'], detail: null } },
      { taskId: 'first', position: 1, waitsFor: null },
    ]
    const sorted = nextTasks(order, new Map(tasks.map((t) => [t.id, t])))
    expect(sorted.map((t) => t.id)).toEqual(['first', 'later'])
    expect(progressGroups(tasks, order).flatMap((group) => group.next.map((task) => task.id))).toEqual([
      'first',
      'later',
    ])
  })
})
