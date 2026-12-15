import type { IntegrationEntry, TaskNode } from '@ratchet-ui/shared'
import { internalTermsIn } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { ackTargets, entriesBetween, entryWords, failingSince, suiteWords } from '../../src/routes/review/entries.ts'

const c = (n: number) => n.toString(16).padStart(40, '0')
const entry = (n: number, extra: Partial<IntegrationEntry> = {}): IntegrationEntry => ({
  seq: n,
  at: '2026-11-19T00:00:00.000Z',
  kind: 'accept',
  from: c(n - 1),
  to: c(n),
  taskId: `T${n}`,
  attempt: 1,
  title: null,
  replayed: false,
  main: null,
  batch: null,
  reverted: [],
  culprit: null,
  takenOut: null,
  suite: { state: 'passed', on: c(n), batch: 1, at: null, failedBefore: null, byTry: false, since: null },
  fix: null,
  outside: null,
  changed: null,
  previews: 0,
  ...extra,
})
const task = (id: string, status: string, title = `Title of ${id}`): TaskNode => ({
  id: `task:${id}`,
  kind: 'task',
  taskId: id,
  title,
  status,
  statusReason: null,
  priority: 100,
  tries: 1,
  guidedTries: 0,
  lastOutcome: 'accepted',
  runningTry: null,
  runningGuided: false,
  flags: [],
  withdrawn: false,
  element: null,
  requirementIds: [],
  unresolvedLinks: [],
  deps: [],
  acceptedCommit: null,
  updatedAt: null,
})

describe('timeline words (REV-1)', () => {
  const tasks = new Map([['T1', task('T1', 'merged', 'Walk')]])
  it('says what each move added, in the task’s words, and what was taken back out and why', () => {
    expect(entryWords(entry(1), tasks)).toMatchObject({ title: 'Walk', detail: 'T1, try 1' })
    expect(entryWords(entry(2, { title: 'Jump', replayed: true }), tasks).detail).toBe(
      'T2, try 1, fitted onto newer work',
    )
    expect(entryWords(entry(3, { kind: 'sync', taskId: null, attempt: null, main: c(99) }), tasks)).toMatchObject({
      title: 'Your main branch, merged in',
    })
    expect(
      entryWords(entry(4, { kind: 'revert', taskId: null, reverted: ['T2', 'T3'], batch: 15, culprit: 'T2' }), tasks),
    ).toEqual({
      title: 'Taken back out: T2, T3',
      detail: 'the full suite failed (run 15); it started failing with T2',
      glyph: '↺',
    })
  })

  it('says whether the suite ran on this version or a later one, in plain words', () => {
    expect(suiteWords(entry(1)).words).toBe('The full test suite passed.')
    expect(
      suiteWords(
        entry(1, {
          suite: { state: 'passed', on: c(5), batch: 2, at: null, failedBefore: null, byTry: false, since: null },
        }),
      ).words,
    ).toBe(`The full test suite passed on a later version (${c(5).slice(0, 8)}).`)
    expect(
      suiteWords(
        entry(1, {
          suite: { state: 'not-run', on: null, batch: null, at: null, failedBefore: null, byTry: false, since: null },
        }),
      ).tone,
    ).toBe('wait')
    expect(
      suiteWords(
        entry(1, {
          suite: {
            state: 'passed',
            on: c(5),
            batch: 8,
            at: null,
            failedBefore: { batch: 7, at: null },
            byTry: false,
            since: null,
          },
        }),
      ).words,
    ).toBe(`The full test suite passed on a later version (${c(5).slice(0, 8)}). It had failed in run 7 before that.`)
    const fixes = new Map<string, TaskNode>()
    expect(entryWords(entry(6, { kind: 'test-fix', taskId: 'T9', attempt: null, fix: 2 }), fixes)).toMatchObject({
      title: 'Tests of T9 repaired',
      detail: 'an approved repair of its protected tests (fix 2)',
    })
    expect(
      suiteWords(
        entry(1, {
          suite: { state: 'passed', on: c(77), batch: null, at: null, failedBefore: null, byTry: true, since: null },
        }),
      ).words,
    ).toBe('The full test suite passed in its try’s own check, before the work joined.')
    expect(
      suiteWords(
        entry(1, {
          suite: { state: 'none', on: null, batch: null, at: null, failedBefore: null, byTry: false, since: null },
        }),
      ),
    ).toMatchObject({ label: 'No full suite', tone: 'mute' })
    for (const state of ['passed', 'failed', 'not-run', 'undetermined', 'none'] as const) {
      const words = suiteWords(
        entry(1, { suite: { state, on: null, batch: null, at: null, failedBefore: null, byTry: false, since: null } }),
      )
      expect(internalTermsIn(`${words.label} ${words.words}`)).toEqual([])
    }
  })
})

describe('work no task made inside the finished work (RS38-M2)', () => {
  const hand = entry(2, {
    kind: 'outside',
    taskId: null,
    attempt: null,
    outside: { by: 'trust', commits: [{ commit: c(2), subject: 'mul by hand', author: 'Sandbox Human' }] },
    suite: { state: 'failed', on: c(2), batch: 2, at: null, failedBefore: null, byTry: false, since: c(2) },
  })
  const onTop = entry(3, {
    suite: { state: 'failed', on: c(3), batch: 2, at: null, failedBefore: null, byTry: false, since: c(2) },
  })

  it('says what it is: its subject, no task made, taken as it is by trust, unchecked', () => {
    expect(entryWords(hand, new Map())).toEqual({
      title: 'mul by hand',
      detail: 'no task made · taken as it is by ratchet trust, unchecked',
      glyph: '⚠',
    })
    const unknown = entry(2, {
      kind: 'outside',
      taskId: null,
      outside: { by: 'trust', commits: [{ commit: c(2), subject: null, author: null }] },
    })
    expect(entryWords(unknown, new Map()).title).toBe(`Commit ${c(2).slice(0, 8)}`)
  })

  it('a failure that came with it is said on the version on top, which is not read as its cause', () => {
    expect(suiteWords(hand, [hand, onTop]).words).toBe(
      'The full test suite failed. It is the first version that fails.',
    )
    expect(suiteWords(onTop, [hand, onTop]).words).toBe(
      `The full test suite failed. It fails since an earlier version, ${c(2).slice(0, 8)}, work no task made: “mul by hand”, which this one contains.`,
    )
    expect(failingSince(onTop, [hand, onTop])?.entry).toBe(hand)
    expect(failingSince(hand, [hand, onTop])).toBeNull()
    for (const shown of [hand, onTop]) {
      const words = `${entryWords(shown, new Map()).detail} ${suiteWords(shown, [hand, onTop]).words}`
      expect(internalTermsIn(words)).toEqual([])
    }
  })

  it('a version a failing run names that is not on the timeline is still named, by its commit', () => {
    expect(suiteWords(onTop, [onTop]).words).toBe(
      `The full test suite failed. It fails since an earlier version, ${c(2).slice(0, 8)}, which this one contains.`,
    )
  })

  it('is never a task to acknowledge', () => {
    expect(ackTargets([hand], 0, new Map([['T2', task('T2', 'accepted')]]))).toEqual([])
  })
})

describe('acknowledging from an entry (REV-7, WP E5.4)', () => {
  it('covers exactly the finished tasks up to that version still waiting for a look, with their suite state', () => {
    const entries = [
      entry(1),
      entry(2, {
        suite: { state: 'failed', on: c(2), batch: 3, at: null, failedBefore: null, byTry: false, since: null },
      }),
      entry(3, { takenOut: { seq: 9, at: 'x', batch: 3 } }),
      entry(4, { kind: 'sync', taskId: null }),
      entry(5, {
        suite: { state: 'not-run', on: null, batch: null, at: null, failedBefore: null, byTry: false, since: null },
      }),
      entry(6),
    ]
    const tasks = new Map([
      ['T1', task('T1', 'merged')],
      ['T2', task('T2', 'accepted')],
      ['T3', task('T3', 'ready')],
      ['T5', task('T5', 'accepted')],
      ['T6', task('T6', 'accepted')],
    ])
    expect(ackTargets(entries, 4, tasks)).toEqual([
      { taskId: 'T2', title: 'Title of T2', suite: 'failed', suiteOn: c(2) },
      { taskId: 'T5', title: 'Title of T5', suite: 'not-run', suiteOn: null },
    ])
    expect(ackTargets(entries, 0, tasks)).toEqual([])
  })

  it('lists what changed between two versions, in either order', () => {
    const entries = [entry(1), entry(2), entry(3), entry(4)]
    expect(entriesBetween(entries, 0, 2).map((e) => e.taskId)).toEqual(['T2', 'T3'])
    expect(entriesBetween(entries, 3, 1).map((e) => e.taskId)).toEqual(['T3', 'T4'])
  })
})
