import { internalTermsIn, type TaskSummary } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import {
  actionsFor,
  admissionWords,
  applicable,
  boardLanes,
  compareDispatch,
  dependentsOf,
  effectBefore,
  falloutWords,
  nearestPlace,
  orderAfterMove,
  priorityForPosition,
  withdrawFallout,
} from '../../src/routes/work/board.ts'

const task = (id: string, status: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: `Task ${id}`,
  kind: 'change',
  status: status as TaskSummary['status'],
  statusReason: '',
  priority: 100,
  origin: 'planner',
  element: null,
  requirements: [],
  deps: [],
  replacementTaskId: null,
  flags: [],
  tries: 0,
  latestOutcome: null,
  latestFailureClass: null,
  running: null,
  accepted: null,
  reviewerChecks: 0,
  createdAt: `2026-11-18T10:00:0${id.slice(-1)}.000Z`,
  updatedAt: `2026-11-18T11:00:0${id.slice(-1)}.000Z`,
  problem: null,
  ...extra,
})

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

describe('board columns (WRK-3, WP E3.1)', () => {
  it('groups by state and keeps the ready column in run order, with positions and waits', () => {
    const tasks = [
      task('T1', 'ready'),
      task('T2', 'ready'),
      task('T3', 'running'),
      task('T4', 'merged'),
      task('T5', 'superseded'),
      task('T6', 'ready'),
    ]
    const lanes = boardLanes(tasks, {
      entries: [
        { taskId: 'T6', position: 1, waitsFor: null },
        { taskId: 'T1', position: 2, waitsFor: null },
        { taskId: 'T2', position: null, waitsFor: { kind: 'dependency', taskIds: ['T3'], detail: null } },
      ],
    } as never)
    const ready = lanes.find((l) => l.column === 'ready')
    expect(ready?.cards.map((c) => [c.task.id, c.position])).toEqual([
      ['T6', 1],
      ['T1', 2],
      ['T2', null],
    ])
    expect(ready?.cards[2]?.waitsFor?.taskIds).toEqual(['T3'])
    expect(lanes.find((l) => l.column === 'running')?.cards.map((c) => c.task.id)).toEqual(['T3'])
    expect(lanes.find((l) => l.column === 'done')?.cards.map((c) => c.task.id)).toEqual(['T4'])
    expect(lanes.find((l) => l.column === 'withdrawn')?.cards.map((c) => c.task.id)).toEqual(['T5'])
    expect(lanes.map((l) => l.column)).toEqual([
      'proposed',
      'ready',
      'running',
      'in-review',
      'for-your-look',
      'done',
      'blocked',
      'withdrawn',
    ])
  })
})

describe('re-prioritising by dragging (WRK-4, WP E3.2)', () => {
  it('finds one priority that yields exactly the dropped order, on random queues', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const random = rng(seed)
      const n = 2 + Math.floor(random() * 7)
      const ready = Array.from({ length: n }, (_, i) => ({
        id: `T${i}`,
        priority: [0, 10, 50, 100, 100, 100, 101, 120][Math.floor(random() * 8)] as number,
        createdAt: `2026-11-18T10:00:${String(Math.floor(random() * 60)).padStart(2, '0')}.000Z`,
      })).sort(compareDispatch)
      const moving = ready[Math.floor(random() * n)] as (typeof ready)[number]
      const target = Math.floor(random() * n)
      const wanted = orderAfterMove(
        ready.map((t) => t.id),
        moving.id,
        target,
      )
      const priority = priorityForPosition(
        moving,
        ready.filter((task) => task !== moving),
        target,
      )
      if (priority === null) continue // no single priority can: the drop is refused, not mis-applied
      expect(priority, `seed ${seed}`).toBeGreaterThanOrEqual(0)
      const after = ready.map((t) => (t.id === moving.id ? { ...t, priority } : t)).sort(compareDispatch)
      expect(
        after.map((t) => t.id),
        `seed ${seed}`,
      ).toEqual(wanted)
    }
  })

  it('checks the neighbors without enumerating a wide range of priorities', () => {
    const ready = [
      { id: 'A', priority: 0, createdAt: '1' },
      { id: 'B', priority: 10_000_000_000, createdAt: '2' },
      { id: 'C', priority: 10_000_000_001, createdAt: '3' },
    ]
    expect(nearestPlace(ready, 'C', 1)).toEqual({ index: 1, priority: 5_000_000_000 })
  })

  it('keeps the current priority when the task is already there, and refuses an impossible place', () => {
    const ready = [
      { id: 'A', priority: 100, createdAt: '1' },
      { id: 'B', priority: 100, createdAt: '2' },
      { id: 'C', priority: 100, createdAt: '3' },
    ] as const
    const [a, b, c] = ready
    expect(priorityForPosition(b, [a, c], 1)).toBe(100)
    expect(priorityForPosition(c, [a, b], 0)).toBe(99)
    // Between A and B with equal priorities, C (created last) cannot sit by priority alone.
    expect(priorityForPosition(c, [a, b], 1)).toBeNull()
  })

  it('offers the nearest place a task can go, in the direction it was moved, when the dropped one is impossible', () => {
    const ready = [
      { id: 'A', priority: 100, createdAt: '1' },
      { id: 'B', priority: 100, createdAt: '2' },
      { id: 'C', priority: 100, createdAt: '3' },
      { id: 'D', priority: 100, createdAt: '4' },
    ]
    expect(nearestPlace(ready, 'B', 0)).toEqual({ index: 0, priority: 99 }) // possible: exactly there
    // D moved up between A and B: the nearest place up is the top.
    expect(nearestPlace(ready, 'D', 1)).toEqual({ index: 0, priority: 99 })
    // A moved down between B and C: the nearest place down is the end.
    expect(nearestPlace(ready, 'A', 1)).toEqual({ index: 3, priority: 101 })
    // Every result is a real move to a place the priority produces.
    for (const id of ['A', 'B', 'C', 'D'])
      for (let i = 0; i < 4; i++) {
        const place = nearestPlace(ready, id, i)
        if (!place) continue
        const after = ready.map((t) => (t.id === id ? { ...t, priority: place.priority } : t)).sort(compareDispatch)
        expect(
          after.findIndex((t) => t.id === id),
          `${id} to ${i}`,
        ).toBe(place.index)
      }
    expect(nearestPlace(ready, 'C', 2)).toEqual({ index: 2, priority: 100 }) // dropped where it is
    expect(nearestPlace(ready, 'Z', 0)).toBeNull()
  })
})

describe('actions, effects and admission in words (WRK-6, WRK-7, WRK-8)', () => {
  it('offers only actions that fit the state', () => {
    expect(actionsFor(task('T', 'ready'))).toEqual(['task.edit', 'task.hold', 'task.withdraw'])
    expect(actionsFor(task('T', 'running'))).toEqual([])
    expect(actionsFor(task('T', 'failed'))).toContain('task.retry')
    // Release and Retry are one Ratchet command: a held task is released, another blocked task tried again.
    expect(actionsFor(task('T', 'blocked', { statusReason: 'human-hold' }))).toEqual([
      'task.release',
      'task.edit',
      'task.withdraw',
    ])
    expect(actionsFor(task('T', 'blocked', { statusReason: 'blocked-report' }))).toEqual([
      'task.retry',
      'task.edit',
      'task.replace',
      'task.withdraw',
    ])
    expect(applicable('task.hold', [task('A', 'ready'), task('B', 'running'), task('C', 'ready')])).toEqual(['A', 'C'])
    // Listed in task-id order whatever order the live store holds them in (lane R audit: a flaky confirmation).
    expect(
      applicable('task.withdraw', [
        task('T10', 'ready'),
        task('slugify', 'ready'),
        task('T2', 'ready'),
        task('mul', 'ready'),
      ]),
    ).toEqual(['mul', 'slugify', 'T2', 'T10'])
  })

  it('says what an action will do, and to whom, in plain words', () => {
    const ready = task('T7', 'ready')
    expect(effectBefore('task.withdraw', ready)).toBe('T7 will not run. Nothing else depends on it.')
    expect(effectBefore('task.hold', ready, { dependents: ['T8', 'T9'] })).toMatch(/T8 and T9 need it and will wait\.$/)
    expect(effectBefore('task.priority', ready, { before: 'T3' })).toMatch(
      /^T7 will run before T3\. .*nothing that is running is stopped\.$/,
    )
    expect(effectBefore('task.edit', ready)).toMatch(/next try of T7 gets the new text/)
    for (const action of [
      'task.priority',
      'task.edit',
      'task.hold',
      'task.release',
      'task.withdraw',
      'task.retry',
      'task.replace',
      'task.approve',
    ] as const) {
      expect(internalTermsIn(effectBefore(action, ready)), action).toEqual([])
    }
    expect(dependentsOf('T1', [task('T2', 'ready', { deps: ['T1'] }), task('T3', 'ready')])).toEqual(['T2'])
  })

  it('lists each affected task only once and excludes tasks already selected to hold', () => {
    const tasks = [
      task('A', 'ready'),
      task('B', 'ready', { deps: ['A'] }),
      task('C', 'ready', { deps: ['A', 'B'] }),
      task('D', 'ready', { deps: ['C'] }),
    ]
    expect(dependentsOf(new Set(['A', 'B']), tasks)).toEqual(['C'])
    expect(dependentsOf(new Set(), tasks)).toEqual([])
  })

  it('says what a withdrawal does to the tasks that need it, as Ratchet settles them', () => {
    const tasks = [
      task('T1', 'ready'),
      task('T2', 'ready', { deps: ['T1'] }), // blocked, with a question
      task('T3', 'proposed', { deps: ['T1'] }), // rejected for good…
      task('T4', 'proposed', { deps: ['T3'] }), // …and so is what needs it
      task('T5', 'ready', { deps: ['T3'] }), // blocked through T3
      task('T6', 'held', { deps: ['T1'] }), // cannot run while it needs T1
      task('T7', 'merged', { deps: ['T1'] }), // finished: untouched
      task('T8', 'ready', { deps: ['T2'] }), // T2 is blocked, not dead: untouched
    ]
    const fallout = withdrawFallout(['T1'], tasks)
    expect(fallout).toEqual({ blocked: ['T2', 'T5'], rejected: ['T3', 'T4'], stuck: ['T6'] })
    expect(effectBefore('task.withdraw', tasks[0] as TaskSummary, { fallout })).toBe(
      'T1 will not run. T2 and T5 need it: Ratchet blocks them and asks you a question about each. ' +
        'T3 and T4, only proposed, are rejected for good. T6 cannot run while it needs it.',
    )
    expect(falloutWords(withdrawFallout(['T2', 'T3'], tasks), 'them')).toBe(
      ' T5 and T8 need them: Ratchet blocks them and asks you a question about each. T4, only proposed, is rejected for good.',
    )
    expect(internalTermsIn(falloutWords(fallout, 'it'))).toEqual([])
  })

  it('reaches each dependency once through a reversed chain and stops at ready work', () => {
    const chain = Array.from({ length: 1000 }, (_, index) =>
      task(`P${index + 1}`, 'proposed', { deps: [`P${index}`] }),
    ).reverse()
    const changes = withdrawFallout(
      ['P0'],
      [task('A', 'ready', { deps: ['P999', 'P1000'] }), task('B', 'ready', { deps: ['A'] }), ...chain],
    )
    expect(changes.blocked).toEqual(['A'])
    expect(changes.rejected).toHaveLength(1000)
    expect(changes.stuck).toEqual([])
  })

  it('says when a task is next to start what its next try sees, and which task starts in its place (WRK-7)', () => {
    const ready = task('T5', 'ready')
    const order = { nextInLine: true, following: 'T6' }
    expect(effectBefore('task.edit', ready, order)).toMatch(
      /^T5 is next to start: its next try, the next one Ratchet starts, reads the new text/,
    )
    expect(effectBefore('task.hold', ready, order)).toBe(
      'T5 is next to start; held, it will not start until you release it. T6 starts in its place. Nothing that is running is stopped.',
    )
    expect(effectBefore('task.withdraw', ready, order)).toBe(
      'T5 is next to start; withdrawn, it will not run. T6 starts in its place. Nothing else depends on it.',
    )
    expect(effectBefore('task.hold', ready, { nextInLine: false, following: 'T6' })).not.toContain('T6')
  })

  it('offers Replace only where Ratchet accepts it', () => {
    expect(actionsFor(task('T', 'rejected'))).toEqual([])
    expect(actionsFor(task('T', 'superseded'))).toEqual(['task.replace'])
    expect(actionsFor(task('T', 'superseded', { replacementTaskId: 'T9' }))).toEqual([])
  })

  it('reports admission results of task add in words', () => {
    expect(
      admissionWords({
        tasks: [
          { taskId: 'T80', admitted: true, result: 'admitted', detail: null },
          { taskId: 'T81', admitted: false, result: 'check-passes-on-baseline', detail: 'exit 0' },
          { taskId: 'T82', admitted: false, result: 'dependency-superseded' },
        ],
      }),
    ).toEqual([
      'T80 admitted: its check fails today as it should, so the task is ready to run.',
      'T81 not admitted: its check already passes today, so it cannot show the change — exit 0.',
      'T82 not admitted: a task it depends on is superseded.',
    ])
    expect(admissionWords(null)).toEqual([])
  })
})
