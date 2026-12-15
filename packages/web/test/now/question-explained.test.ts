import {
  FOREIGN_CAUSE_WORDS,
  QUESTION_EXPLAIN_WORDS,
  QUESTION_NO_LONGER_WAITS_WORDS,
  QUESTION_WAITS_WORDS,
  type Question,
  type QuestionFacts,
  type RatchetLine,
  type Standing,
  UNKNOWN_RATCHET,
} from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import QuestionCard from '../../src/routes/now/QuestionCard.svelte'
import { iso, question, T0 } from '../fixtures/project-view.ts'

/**
 * RS-3: the flow packages' question kinds are never a bare question: each says what it means, the facts
 * behind it, who must act and what ends it. The facts below are the server's reading of the records
 * (`packages/server/test/question-facts*.test.ts`, on RS-0's S3 fixture and a real Ratchet).
 */
const answerSpec = {
  name: 'question.answer' as const,
  label: 'Answer',
  lock: 'lock' as const,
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

let copied: string[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  copied = []
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: async (text: string) => void copied.push(text) } })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** The project's own Ratchet line (RS-CMD), which every command to copy starts with. */
const LINE: RatchetLine = { argv: ['node', '/r/ratchet.mjs', '--repo', '/p'], line: 'node /r/ratchet.mjs --repo /p' }
const BASELINE = 'the check already passes on the baseline: there is nothing to do, or the check cannot fail'
const COMMIT = '0123456789abcdef0123456789abcdef01234567'

function card(
  kind: Question['kind'],
  facts: QuestionFacts | null,
  over: Partial<Question> = {},
  standing?: Standing | null,
  ratchetLine: RatchetLine | null = LINE,
) {
  return render(QuestionCard, {
    props: {
      projectId: 'p',
      question: question({
        id: 'E0001',
        kind,
        taskId: kind === 'ambiguity' ? 'T0003' : null,
        question: 'Ratchet’s own question.',
        recommendation: 'Tell the planner what it keeps getting wrong: ratchet decide <id> "<what to do instead>".',
        createdAt: iso(-12 * 60_000),
        facts,
        ...over,
      }),
      task: undefined,
      actions,
      standing,
      ratchetLine,
    },
  })
}

const commands = () => screen.queryAllByTestId('question-remedy-command').map((el) => el.textContent)

describe('RS-3: a question of the flow packages’ kinds explains itself', () => {
  it('plan-refused: what it means, each refused plan and why, that planning waits for you, and what ends it', async () => {
    card('plan-refused', {
      kind: 'plan-refused',
      count: 3,
      plans: [1, 2, 3].map((n) => ({
        n,
        roots: [{ taskId: `T000${4 * n - 3}`, title: `make p${n}root`, detail: BASELINE }],
        dependents: 3,
      })),
    })
    expect(screen.getByTestId('question-explain').textContent).toBe(QUESTION_EXPLAIN_WORDS['plan-refused'])
    const facts = screen.getByTestId('question-facts')
    expect(facts.textContent).toContain('3 plans in a row were refused')
    const plans = within(facts).getAllByTestId('refused-plan')
    expect(plans).toHaveLength(3)
    expect(plans[2]?.textContent?.replace(/\s+/g, ' ')).toContain(
      `Plan 3: T0009 “make p3root”: ${BASELINE} (3 tasks that depended on it fell with it)`,
    )
    expect(
      within(plans[0] as HTMLElement)
        .getByRole('link', { name: 'T0001' })
        .getAttribute('href'),
    ).toBe('/p/p/tasks/T0001')
    const waits = screen.getByTestId('question-waits')
    expect(waits.textContent).toBe(QUESTION_WAITS_WORDS['plan-refused'].words)
    expect(waits.dataset.waits).toBe('true')
    expect(commands()).toEqual([
      'node /r/ratchet.mjs --repo /p plan --guidance "<what to do instead>"',
      'node /r/ratchet.mjs --repo /p resume',
    ])
    // Ratchet's suggestion names commands with placeholders: it is in the details, not offered as an answer.
    expect(screen.queryByTestId('question-advice')).toBeNull()
    expect(screen.queryByTestId('use-recommendation')).toBeNull()
    expect(screen.getByTestId('answer-open')).toBeTruthy()

    await fireEvent.click(screen.getAllByRole('button', { name: 'Copy the command' })[1] as HTMLElement)
    expect(copied).toEqual(['node /r/ratchet.mjs --repo /p resume'])
  })

  it('foreign-set-aside: each commit, by whom, the branch it is kept on, and the command that brings it back', () => {
    card('foreign-set-aside', {
      kind: 'foreign-set-aside',
      setAside: [
        {
          commit: COMMIT,
          author: 'The Owner',
          subject: 'tests for the jump',
          branch: 'ratchet/foreign/2026-11-21T12-00-00-000Z',
        },
      ],
    })
    const commit = screen.getByTestId('set-aside-commit').textContent?.replace(/\s+/g, ' ')
    expect(commit).toContain(
      '0123456789ab tests for the jump · by The Owner · kept on ratchet/foreign/2026-11-21T12-00-00-000Z',
    )
    expect(screen.getByTestId('question-waits').dataset.waits).toBe('false')
    expect(commands()).toEqual([
      `node /r/ratchet.mjs --repo /p integration adopt ${COMMIT}`,
      `node /r/ratchet.mjs --repo /p task contract <task> --contract-ref ${COMMIT}`,
    ])
  })

  it('goal-claim: the plan that proposed nothing, what the audit found not working, and how often the planner saw it', () => {
    card('goal-claim', { kind: 'goal-claim', plan: 7, audit: 3, gaps: ['R2', 'R5'], handbacks: 2 })
    expect(screen.getByTestId('question-facts').textContent?.replace(/\s+/g, ' ')).toContain(
      'Plan 7 proposed no task. The requirement audit (run 3) found 2 requirements not working yet: R2, R5; the planner was shown them 2 times before you were asked.',
    )
    expect(screen.getByTestId('question-waits').dataset.waits).toBe('true')
    expect(commands()).toEqual([
      'node /r/ratchet.mjs --repo /p pause',
      'node /r/ratchet.mjs --repo /p audit requirements --show last',
    ])
  })

  it('goal-claim without an audit says it could not be checked', () => {
    card('goal-claim', { kind: 'goal-claim', plan: 7, audit: null, gaps: [], handbacks: 0 })
    expect(screen.getByTestId('question-facts').textContent).toContain(
      'The requirement audit could not run to check the claim.',
    )
  })

  it('ambiguity: the try whose reviewer could not decide, one tap away; nothing waits', () => {
    card('ambiguity', { kind: 'ambiguity', attempt: 2 })
    const link = within(screen.getByTestId('question-facts')).getByRole('link', { name: 'try 2 of T0003' })
    expect(link.getAttribute('href')).toBe('/p/p/tasks/T0003?try=2&tab=result')
    expect(screen.getByTestId('question-waits').textContent).toBe(QUESTION_WAITS_WORDS.ambiguity.words)
    expect(commands()).toEqual([])
  })

  it('a record the server could not read still explains its kind; a handled one keeps its facts, not its remedy', () => {
    const { unmount } = card('foreign-set-aside', null)
    expect(screen.getByTestId('question-explain').textContent).toBe(QUESTION_EXPLAIN_WORDS['foreign-set-aside'])
    expect(screen.queryByTestId('question-facts')).toBeNull()
    expect(commands()).toEqual([
      'node /r/ratchet.mjs --repo /p integration adopt <commit>',
      'node /r/ratchet.mjs --repo /p task contract <task> --contract-ref <commit>',
    ])
    unmount()

    card(
      'ambiguity',
      { kind: 'ambiguity', attempt: 1 },
      { status: 'resolved', answer: 'Refuse them.', resolvedAt: iso(-60_000), resolvedBy: 'ui:owner' },
    )
    expect(screen.getByTestId('question-facts')).toBeTruthy()
    expect(screen.queryByTestId('question-waits')).toBeNull()
    expect(screen.queryByTestId('question-remedy')).toBeNull()
  })

  it('ruling 39: a refused plan waits for you only while the run stands on it; then it says nothing waits', () => {
    const facts: QuestionFacts = { kind: 'plan-refused', count: 3, plans: [] }
    const refused: Standing = {
      kind: 'planning-refused',
      since: iso(-12 * 60_000),
      cause: {
        code: 'plan-refused',
        detail: null,
        records: [{ kind: 'question', id: 'E0001', label: null, at: null }],
      },
      remedy: [{ action: 'answer', command: null, targets: ['E0001'] }],
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    const { unmount } = card('plan-refused', facts, {}, refused)
    expect(screen.getByTestId('question-waits').dataset.waits).toBe('true')
    expect(screen.getByTestId('question-stood-on').textContent).toContain('Planning refused')
    unmount()

    // Planning resumed (or a later plan admitted work): the question is still open, but nothing waits on it.
    card('plan-refused', facts, {}, null)
    const waits = screen.getByTestId('question-waits')
    expect(waits.textContent).toBe(QUESTION_NO_LONGER_WAITS_WORDS)
    expect(waits.dataset.waits).toBe('false')
    expect(screen.queryByTestId('question-stood-on')).toBeNull()
  })

  it('RS-CMD: without the project’s own line, a command says so instead of naming a bare ratchet', () => {
    card('goal-claim', { kind: 'goal-claim', plan: 7, audit: 3, gaps: [], handbacks: 0 }, {}, undefined, null)
    expect(commands()).toEqual([`${UNKNOWN_RATCHET} pause`, `${UNKNOWN_RATCHET} audit requirements --show last`])
  })

  it('ruling 39: an open question whose stop has ended is shown as past, never as waiting', () => {
    card('integrity', null, {
      question: 'ratchet’s own records were changed from outside',
      causeEnded: { at: iso(-5 * 60_000), by: 'unhalt' },
    })
    const past = screen.getByTestId('question-past').textContent?.replace(/\s+/g, ' ').trim()
    expect(past).toMatch(/^Past: the stop that asked this ended .+, when the run was let go on \(“ratchet unhalt”\)\./)
    expect(screen.getByTestId('question-E0001').classList.contains('past')).toBe(true)
    expect(screen.getByTestId('question-E0001').textContent).not.toContain('open 12 min')
    // Ratchet's suggestion urges action on a stop that is over: it is in the details only.
    expect(screen.queryByTestId('question-advice')).toBeNull()
    expect(screen.queryByTestId('use-recommendation')).toBeNull()
    // Still open in Ratchet's records: it can be answered, which closes it.
    expect(screen.getByTestId('answer-open')).toBeTruthy()
  })

  it('RS38-L1: a question whose facts name work no task made as the cause is headed so, whatever its kind', () => {
    card('infra', {
      kind: 'suite-foreign',
      foreign: [
        { commit: 'd21bad8f4fefa000fdf463e40d887349f388c952', author: 'Sandbox Human', subject: 'mul by hand' },
      ],
    })
    expect(screen.getByTestId('question-E0001').querySelector('header .kind')?.textContent).toBe(FOREIGN_CAUSE_WORDS)
  })

  it('other kinds keep Ratchet’s suggestion as before', () => {
    card('task-blocked', null, { taskId: 'T0003', recommendation: 'Look at the check output.' })
    expect(screen.queryByTestId('question-explained')).toBeNull()
    expect(screen.getByTestId('question-advice').textContent).toContain('Look at the check output.')
  })
})
