/**
 * RS-2 in the three statements of Now: finished changes that wait for the full suite (S8) and work no task made
 * kept aside (S7) under "You can use"; and "Needs you" says the run waits for a person while its standing does,
 * where it said "No decisions needed" before (lane G, on lane Q's s1-halt fixture). Shapes as RS-1 derives them
 * for lane Q's fixtures s8-suite-waiting and s7-foreign-restored.
 */
import type { RunState, Standing, TaskSummary } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitingForYou } from '../../src/lib/format/standing.ts'
import NeedsYou from '../../src/routes/now/NeedsYou.svelte'
import RecentResults from '../../src/routes/now/RecentResults.svelte'
import { iso, question, runState, T0, task } from '../fixtures/project-view.ts'

const HOUR = 3_600_000

function show(run: Partial<RunState>, { forYou = 0, technical = 0, tasks = [] as TaskSummary[] } = {}) {
  const state = runState(run)
  // As the Now page does: the count of what waits for the owner, from the tasks and the set-aside work.
  const waiting = waitingForYou(tasks, state.foreign ?? [])
  const recent = render(RecentResults, { props: { projectId: 'demo', tasks, runState: state } })
  const needs = render(NeedsYou, {
    props: {
      projectId: 'demo',
      actions: { catalogue: {}, problem: null, available: () => null },
      questions: [
        ...Array.from({ length: forYou }, (_, i) => question({ id: `Q${i}`, lane: 'you' })),
        ...Array.from({ length: technical }, (_, i) => question({ id: `T${i}`, lane: 'operator' })),
      ],
      tasks: new Map(tasks.map((t) => [t.id, t])),
      standing: state.standing,
      waiting,
    },
  })
  return {
    unmount() {
      recent.unmount()
      needs.unmount()
    },
  }
}

const halted: Standing = {
  kind: 'halted',
  since: iso(-HOUR),
  cause: { code: 'outside-edit', detail: null, records: [] },
  remedy: [{ action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] }],
  actor: { who: 'person', at: null },
  said: { times: 0, lastAt: null, skippedCycles: 0 },
}

beforeEach(() => vi.useFakeTimers({ now: T0 }))
afterEach(() => vi.useRealTimers())

describe('the statements carry the run standing (RS-2)', () => {
  it('S8: finished changes that wait for the full suite, since when, and when it runs', () => {
    const wait = {
      changes: 2,
      taskIds: ['add', 'mul'],
      since: iso(-HOUR),
      running: false,
      due: false,
      dueAt: iso(HOUR),
    }
    const view = show({ suiteWait: wait })
    expect(screen.getByTestId('statement-suite-wait').textContent).toMatch(
      /^2 finished changes wait for the full test suite, since .+; it runs in 1 h\.$/,
    )
    view.unmount()
    show({ suiteWait: { ...wait, changes: 1, due: true, dueAt: null } })
    expect(screen.getByTestId('statement-suite-wait').textContent).toMatch(
      /^1 finished change waits .+; it runs at the next cycle\.$/,
    )
  })

  it('S8 is left out when the suite is not batched, or nothing waits', () => {
    show({ suiteWait: null })
    expect(screen.queryByTestId('statement-suite-wait')).toBeNull()
  })

  it('ruling 40: work no task made still set aside is counted under Needs you and leads to Review; work brought back is not', () => {
    const work = {
      ref: 'refs/heads/ratchet/foreign/2026-11-21T13-15-11-001Z',
      commit: '3bc5a4c147478298ba53df8cb66b0fe6e72b7e97',
      subject: 'note the units by hand',
      author: 'Sandbox Human',
      at: iso(-HOUR),
      how: 'restored' as const,
      adoptedAt: null,
      remedy: [],
      waits: true,
    }
    show({
      state: 'working',
      moving: true,
      standing: [],
      foreign: [work, { ...work, commit: 'b'.repeat(40), adoptedAt: iso(-60_000), waits: false }],
    })
    const line = screen.getByTestId('waiting-set-aside')
    expect(line.textContent).toBe('1 commit no task made is set aside. See it in Review')
    expect(line.querySelector('a')?.getAttribute('href')).toBe('/p/demo/review#set-aside')
    expect(screen.getByTestId('statement-needs').contains(line)).toBe(true)
    expect(screen.getByTestId('statement-needs').textContent).not.toContain('No decisions needed')
    expect(screen.getByTestId('statement-use').textContent).not.toContain('set aside')
  })

  it('ruling 40: held tasks are counted while the run moves, each named and leading to its task', () => {
    const held = (id: string, title: string): TaskSummary =>
      task({
        id,
        title,
        status: 'blocked',
        held: {
          reason: 'check-missing',
          since: iso(-HOUR),
          detail: 'test/sum.test.ts',
          question: null,
          remedy: [],
          actor: { who: 'person', at: null },
        },
      })
    const byItself = held('inf', 'Wait for the worker')
    if (byItself.held) byItself.held.actor = { who: 'ratchet', at: iso(HOUR) }
    show(
      { state: 'working', moving: true, standing: [] },
      { tasks: [held('sum', 'Add sums'), held('mul', 'Multiply'), byItself, task({ id: 'div' })] },
    )
    const line = screen.getByTestId('waiting-held')
    expect(line.textContent).toBe('2 tasks are held and wait for you: Add sums, Multiply.')
    expect([...line.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/p/demo/tasks/sum',
      '/p/demo/tasks/mul',
    ])
    expect(screen.getByTestId('statement-needs').textContent).not.toContain('No decisions needed')
  })

  it('Needs you: a run that waits for a person says so and leads to the standing, not "No decisions needed"', () => {
    show({ state: 'stopped', moving: false, standing: [halted] }, { technical: 1 })
    const needs = screen.getByTestId('statement-needs')
    expect(screen.getByTestId('needs-you-standing').textContent).toBe('Stopped, and it waits for a person to act')
    expect(screen.getByTestId('needs-you-standing').getAttribute('href')).toBe('#standing')
    expect(needs.textContent).not.toContain('No decisions needed')
    expect(needs.textContent).toMatch(/1\s+technical issue is open for the run operator/)
  })

  it('Needs you: with the question the run stands on counted for you (lane G), the wait is not said twice', () => {
    show({ state: 'stopped', moving: false, standing: [halted] }, { forYou: 1 })
    expect(screen.queryByTestId('needs-you-standing')).toBeNull()
    expect(screen.getByTestId('statement-needs').textContent).toContain('1 question for you')
  })

  it('Needs you: Ratchet going on by itself is no wait for a person; nothing in the way, nothing needs you', () => {
    const view = show({
      state: 'held',
      moving: false,
      standing: [{ ...halted, kind: 'budget-spent', actor: { who: 'ratchet', at: iso(HOUR) } }],
    })
    expect(screen.queryByTestId('needs-you-standing')).toBeNull()
    expect(screen.getByTestId('statement-needs').textContent).toContain('No decisions needed')
    view.unmount()
    show({ state: 'working', moving: true, standing: [] })
    expect(screen.getByTestId('statement-needs').textContent).toContain('No decisions needed')
  })
})
