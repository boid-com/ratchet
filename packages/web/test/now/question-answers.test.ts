import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import QuestionCard from '../../src/routes/now/QuestionCard.svelte'
import { iso, question, T0, task } from '../fixtures/project-view.ts'

/** NOW-2 (lane R audit): every answer a card offers sends what it says, and the card says what and how old. */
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

let posted: Record<string, unknown>[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  posted = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    posted.push(body)
    return Response.json(
      {
        id: `c${posted.length}`,
        projectId: 'p',
        action: body.action,
        params: {},
        targets: [],
        lock: 'lock',
        actor: 'ui:owner',
        via: 'ui',
        state: 'queued',
        position: 1,
        waitingFor: null,
        argv: null,
        createdAt: iso(0),
        startedAt: null,
        finishedAt: null,
        tries: 0,
        result: null,
      },
      { status: 202 },
    )
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const blocked = task({ id: 'T0074', status: 'blocked', title: 'Charging scarab' })

async function answer(kind: string, text: string) {
  render(QuestionCard, {
    props: {
      projectId: 'p',
      question: question({
        id: 'E0041',
        kind: kind as never,
        taskId: 'T0074',
        summary: 'The reviewer and the worker disagree about the scarab’s charge.',
        createdAt: iso(-34 * 60_000),
      }),
      task: blocked,
      actions,
    },
  })
  await fireEvent.click(screen.getByTestId('answer-open'))
  await fireEvent.input(screen.getByTestId('answer-text'), { target: { value: text } })
}

describe('NOW-2 a question card', () => {
  it('shows its summary, the task it concerns and how long it has been open', async () => {
    await answer('task-blocked', 'x')
    expect(document.body.textContent).toContain('The reviewer and the worker disagree about the scarab’s charge.')
    expect(document.body.textContent).toContain('T0074')
    expect(document.body.textContent).toContain('open 34 min')
  })

  it('"Answer and withdraw the task" asks first, then sends the answer with withdraw', async () => {
    await answer('task-blocked', 'Drop it; the beetle covers this.')
    await fireEvent.click(screen.getByTestId('answer-withdraw-press'))
    expect(posted).toHaveLength(0)
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('withdraws T0074')
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      action: 'question.answer',
      params: { questionId: 'E0041', answer: 'Drop it; the beetle covers this.', follow: 'withdraw' },
    })
  })

  it('"Apply the proposed test fix" is offered for a test-fix question and sends apply-fix', async () => {
    await answer('test-fix', 'Yes, the expected value was wrong.')
    await fireEvent.click(screen.getByTestId('answer-apply-fix-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      action: 'question.answer',
      params: { questionId: 'E0041', answer: 'Yes, the expected value was wrong.', follow: 'apply-fix' },
    })
  })

  it('a technical issue says what is broken, in Ratchet’s words, not "Read the output in the context" (live run, E0045)', () => {
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'E0045',
          kind: 'infra',
          lane: 'operator',
          taskId: null,
          summary: 'Something in the setup or on a machine is broken. Read the output in the context.',
          question:
            'The full test suite (remote-run -- python3 suite.py --jobs 1) fails on the finished work at 9fa0cab9d7ba45c61a7be4f54bbe8ec8b64e30ea, and ratchet could not take the cause out: the suite does not pass now on cc0bec7e11ecd91e98981aafc2a001884e14379c either, where it passed before (fail: exit code 1). What is wrong with the suite, its environment or the change?',
          recommendation:
            'Read the output in the context. Repair the environment, or fix the cause on the main branch and run "ratchet sync". The supervisor runs the suite again and carries on by itself once it passes.',
        }),
        task: undefined,
        actions,
      },
    })
    const text = document.body.textContent ?? ''
    expect(text).toContain(
      'The full test suite (remote-run -- python3 suite.py --jobs 1) fails on the finished work at 9fa0cab,',
    )
    expect(text).toContain('does not pass now on cc0bec7 either')
    expect(text).not.toContain('in the context')
    expect(text).toContain('Repair the environment, or fix the cause on the main branch')
  })

  it('offers no test fix for a question that is not about one', async () => {
    await answer('task-blocked', 'x')
    expect(screen.queryByTestId('answer-apply-fix-press')).toBeNull()
  })
})
