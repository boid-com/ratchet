/**
 * Ruling 40 in the Needs you section: held tasks and set-aside work that wait for the owner are counted at the
 * top of the "for you" lane, after the questions the run stands on (ruling 39), one line per kind, counted and not
 * promoted. "No decisions needed" only when nothing at all waits. A task held on a question that is already shown
 * first and open is counted there, not named again (agreed with lane G).
 */
import type { Standing, TaskSummary } from '@ratchet-ui/shared'
import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitingForYou } from '../../src/lib/format/standing.ts'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import NeedsYou from '../../src/routes/now/NeedsYou.svelte'
import { iso, question, T0, task } from '../fixtures/project-view.ts'

const actions: ActionsState = { catalogue: {}, problem: null, available: () => null }

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
afterEach(() => vi.useRealTimers())

const heldOn = (id: string, title: string, questionId: string | null): TaskSummary =>
  task({
    id,
    title,
    status: 'blocked',
    held: {
      reason: 'check-missing',
      since: iso(-60_000),
      detail: null,
      question: questionId,
      remedy: [],
      actor: { who: 'person', at: null },
    },
  })

const work = {
  ref: 'refs/heads/ratchet/foreign/2026-11-21T13-15-11-001Z',
  commit: '3bc5a4c147478298ba53df8cb66b0fe6e72b7e97',
  subject: 'note the units by hand',
  author: 'Sandbox Human',
  at: iso(-60_000),
  how: 'restored' as const,
  adoptedAt: null,
  remedy: [],
  waits: true,
}

function needsYou(tasks: TaskSummary[], standing: Standing[] = [], questions = [] as ReturnType<typeof question>[]) {
  const waiting = waitingForYou(tasks, [work])
  return render(NeedsYou, {
    props: { projectId: 'p', questions, tasks: new Map(tasks.map((t) => [t.id, t])), actions, standing, waiting },
  })
}

describe('ruling 40: what waits for the owner while the run moves, in Needs you', () => {
  it('the held task and the set-aside commit are counted at the top of the lane, not "No decisions needed"', () => {
    needsYou([heldOn('sum', 'Add sums', null)])
    const lane = screen.getByTestId('lane-you')
    const lines = within(lane).getByTestId('needs-you-waiting')
    expect(within(lines).getByTestId('waiting-held').textContent).toBe('1 task is held and waits for you: Add sums.')
    expect(within(lines).getByTestId('waiting-set-aside').textContent).toBe(
      '1 commit no task made is set aside. See it in Review',
    )
    expect(screen.queryByText('No decisions needed')).toBeNull()
  })

  it('a task held on a question the run stands on is counted, but named only by its open card', () => {
    const stood: Standing = {
      kind: 'held',
      since: iso(-60_000),
      cause: { code: 'baseline', detail: null, records: [{ kind: 'question', id: 'E0004', label: null, at: null }] },
      remedy: [],
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    needsYou(
      [heldOn('sum', 'Add sums', 'E0004'), heldOn('mul', 'Multiply', null)],
      [stood],
      [question({ id: 'E0004', kind: 'check-missing', lane: 'operator', taskId: 'sum', summary: 'sum has no test.' })],
    )
    expect(screen.getByTestId('lane-waited-on')).toBeTruthy()
    expect(screen.getByTestId('waiting-held').textContent).toBe(
      '2 tasks are held and wait for you: Multiply and 1 more.',
    )
  })

  it('nothing waits: the lines are not there, and the empty state says nothing needs you', () => {
    render(NeedsYou, { props: { projectId: 'p', questions: [], tasks: new Map(), actions, standing: [] } })
    expect(screen.queryByTestId('needs-you-waiting')).toBeNull()
    expect(screen.getByText('No decisions needed')).toBeTruthy()
  })

  it('RS40-M2: a run that waits for a person with no question says so in the lane, never "No decisions needed"', () => {
    const paused: Standing = {
      kind: 'paused',
      since: iso(-60_000),
      cause: { code: 'person', detail: null, records: [] },
      remedy: [{ action: 'resume', command: ['ratchet', 'resume'], targets: [] }],
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    render(NeedsYou, { props: { projectId: 'p', questions: [], tasks: new Map(), actions, standing: [paused] } })
    const line = screen.getByTestId('needs-you-standing')
    expect(line.textContent).toBe('Paused, and it waits for a person to act')
    expect(line.getAttribute('href')).toBe('#standing')
    expect(screen.queryByText('No decisions needed')).toBeNull()
  })

  it('RS40-M2: Ratchet going on by itself is no wait for a person: the empty state stays', () => {
    const spent: Standing = {
      kind: 'budget-spent',
      since: iso(-60_000),
      cause: { code: 'budget', detail: null, records: [] },
      remedy: [],
      actor: { who: 'ratchet', at: iso(3_600_000) },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    render(NeedsYou, { props: { projectId: 'p', questions: [], tasks: new Map(), actions, standing: [spent] } })
    expect(screen.queryByTestId('needs-you-standing')).toBeNull()
    expect(screen.getByText('No decisions needed')).toBeTruthy()
  })
})
