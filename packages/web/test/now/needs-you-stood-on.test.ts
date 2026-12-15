/**
 * Ruling 39: a question the run stands on is shown open and first on Needs you, whatever its lane, with the
 * standing's words on what it holds up; when no standing names it, it is back in its lane (a technical issue
 * collapsed). The standing's shape is lane F's (RS-1), as `packages/server/test/standing-sandbox.test.ts`
 * derives it from a real halt.
 */
import { STANDING_HOLDS_UP_WORDS, type Standing } from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import NeedsYou from '../../src/routes/now/NeedsYou.svelte'
import { iso, question, T0 } from '../fixtures/project-view.ts'

const actions: ActionsState = { catalogue: {}, problem: null, available: () => null }

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
afterEach(() => vi.useRealTimers())

const halt: Standing = {
  kind: 'halted',
  since: iso(-41 * 60_000),
  cause: {
    code: 'outside-edit',
    detail: null,
    records: [{ kind: 'question', id: 'E0001', label: 'integrity', at: iso(-41 * 60_000) }],
  },
  remedy: [{ action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] }],
  actor: { who: 'person', at: null },
  said: { times: 1, lastAt: null, skippedCycles: 0 },
}

const questions = [
  question({
    id: 'E0001',
    kind: 'integrity',
    lane: 'operator',
    summary: 'Ratchet’s records were changed from outside.',
  }),
  question({ id: 'E0002', kind: 'flaky', lane: 'operator', summary: 'A check fails now and then.' }),
]

function needsYou(standing: Standing[]) {
  return render(NeedsYou, { props: { projectId: 'p', questions, tasks: new Map(), actions, standing } })
}

describe('ruling 39: the question the run stands on comes first and open', () => {
  it('a technical issue the standing names is out of the collapsed lane, first, with what it holds up', async () => {
    needsYou([halt])
    const first = screen.getByTestId('lane-waited-on')
    const card = within(first).getByTestId('question-E0001')
    expect(card.id).toBe('question-E0001')
    expect(card.compareDocumentPosition(screen.getByTestId('lane-you')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const stands = within(card).getByTestId('question-stood-on').textContent?.replace(/\s+/g, ' ').trim()
    expect(stands).toMatch(/^Stopped since .+\. /)
    expect(stands).toContain(STANDING_HOLDS_UP_WORDS.halted)
    expect(screen.queryByText('No decisions needed')).toBeNull()
    // A technical issue that holds up nothing stays in the collapsed lane, which counts it alone.
    const technical = screen.getByTestId('lane-technical')
    expect(within(technical).queryByTestId('question-E0002')).toBeNull()
    await fireEvent.click(within(technical).getByRole('button', { expanded: false }))
    expect(within(technical).getByTestId('question-E0002')).toBeTruthy()
    expect(within(technical).queryByTestId('question-E0001')).toBeNull()
  })

  it('once no standing names it, it is back in its lane', () => {
    needsYou([])
    expect(screen.queryByTestId('lane-waited-on')).toBeNull()
    expect(screen.queryByTestId('question-stood-on')).toBeNull()
    expect(screen.getByText('No decisions needed')).toBeTruthy()
    expect(screen.getByTestId('lane-technical').textContent).toContain('Technical issues')
  })

  it('a handled question is never shown as waited on, whatever the standing says', () => {
    render(NeedsYou, {
      props: {
        projectId: 'p',
        questions: [{ ...questions[0], status: 'resolved', resolvedAt: iso(-60_000) } as (typeof questions)[0]],
        tasks: new Map(),
        actions,
        standing: [halt],
      },
    })
    expect(screen.queryByTestId('lane-waited-on')).toBeNull()
  })
})
