/**
 * FL-20: a foreign-set-aside question on a release with `integration discard` is settled by what happens to its
 * work, never by an answer (Ratchet refuses `decide` while the work waits). The remedies are lane F's shape:
 * adopt then discard where the release has discard; adopt then decide where it has not.
 */
import type { ActionSpec, ForeignWork, Question, RemedyStep } from '@ratchet-ui/shared'
import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import QuestionCard from '../../src/routes/now/QuestionCard.svelte'
import { settledByWork } from '../../src/routes/now/set-aside.ts'
import { iso, question, T0 } from '../fixtures/project-view.ts'

const LINE = ['node', '/v/ratchet.mjs', '--repo', '/p']
const COMMIT = '7321b88eb9b6697b8347dbe8e2dc297f0a25e592'
const REF = 'refs/heads/ratchet/foreign/2026-11-21T18-22-08-367Z'
const adopt: RemedyStep = {
  action: 'integration-adopt',
  command: [...LINE, 'integration', 'adopt', COMMIT],
  targets: [COMMIT],
}
const discard: RemedyStep = {
  action: 'integration-discard',
  command: [...LINE, 'integration', 'discard', 'ratchet/foreign/2026-11-21T18-22-08-367Z'],
  targets: [REF],
}
const decline: RemedyStep = { action: 'decline', command: [...LINE, 'decide', 'E0001', '<answer>'], targets: ['E0001'] }

const work = (remedy: RemedyStep[], over: Partial<ForeignWork> = {}): ForeignWork => ({
  ref: REF,
  commit: COMMIT,
  subject: 'mul by hand',
  author: 'Sandbox Human',
  at: iso(-10 * 60_000),
  how: 'suite',
  adoptedAt: null,
  remedy,
  question: 'E0001',
  state: 'waiting',
  waits: true,
  ...over,
})

const asked = (over: Partial<Question> = {}) =>
  question({
    id: 'E0001',
    kind: 'foreign-set-aside',
    question: 'The full test suite failed … Does it belong on the integration branch?',
    recommendation: 'If it adds test files, give them to their tasks. Otherwise resolve this question.',
    facts: {
      kind: 'foreign-set-aside',
      setAside: [{ commit: COMMIT, author: 'Sandbox Human', subject: 'mul by hand', branch: REF.slice(11) }],
    },
    ...over,
  })

const answerSpec: ActionSpec = {
  name: 'question.answer',
  label: 'Answer',
  lock: 'lock',
  capability: null,
  consequence: 'Records your answer.',
  confirm: false,
  available: true,
  unavailableReason: null,
}
const actions: ActionsState = {
  catalogue: { 'question.answer': answerSpec },
  problem: null,
  available: (name) => (name === 'question.answer' ? answerSpec : null),
}

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
afterEach(() => vi.useRealTimers())

describe('which questions their set-aside work settles (FL-20)', () => {
  it('a foreign-set-aside question whose waiting work offers discard; never another kind or another question’s work', () => {
    expect(settledByWork(asked(), [work([adopt, discard])])).toHaveLength(1)
    // A release without discard: lane F offers decide instead, and the question stays answerable.
    expect(settledByWork(asked(), [work([adopt, decline])])).toEqual([])
    expect(settledByWork(asked({ kind: 'infra' }), [work([adopt, discard])])).toEqual([])
    expect(settledByWork(asked(), [work([adopt, discard], { question: 'E0002' })])).toEqual([])
    expect(settledByWork(asked(), [])).toEqual([])
  })
})

describe('the card of set-aside work on a release with discard (FL-20)', () => {
  const card = (setAside: ForeignWork[]) =>
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: asked(),
        task: undefined,
        actions,
        setAside,
        // The same line lane F's commands start with: both come from the run's RunState.ratchet.
        ratchetLine: { argv: LINE, line: LINE.join(' ') },
      },
    })

  it('offers no answer; each piece shows adopt, give to a task, or discard, and that the question closes by itself', () => {
    card([work([adopt, discard])])
    expect(screen.queryByTestId('answer-open')).toBeNull()
    expect(screen.queryByTestId('use-recommendation')).toBeNull()
    const piece = screen.getByTestId('set-aside-piece')
    expect(piece.textContent?.replace(/\s+/g, ' ')).toContain(
      'Kept on its own branch: ratchet/foreign/2026-11-21T18-22-08-367Z · 7321b88eb9b6 mul by hand',
    )
    expect(
      within(piece)
        .getAllByTestId('question-remedy-command')
        .map((code) => code.textContent),
    ).toEqual([
      `node /v/ratchet.mjs --repo /p integration adopt ${COMMIT}`,
      `node /v/ratchet.mjs --repo /p task contract <task> --contract-ref ${COMMIT}`,
      'node /v/ratchet.mjs --repo /p integration discard ratchet/foreign/2026-11-21T18-22-08-367Z',
    ])
    expect(piece.textContent).toContain('If it is not wanted, say so; its branch stays')
    expect(screen.getByTestId('set-aside-settles').textContent).toContain('closes by itself once each piece')
  })

  it('a release without discard keeps the card as it was: answering closes the question', () => {
    card([work([adopt, decline])])
    expect(screen.getByTestId('answer-open')).toBeTruthy()
    expect(screen.queryByTestId('set-aside-piece')).toBeNull()
    expect(screen.queryByTestId('set-aside-settles')).toBeNull()
  })
})
