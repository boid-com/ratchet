import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import QuestionCard from '../../src/routes/now/QuestionCard.svelte'
import { iso, question } from '../fixtures/project-view.ts'

/** Ratchet's own decisions for the user, decided from their cards (ruling 14; lane R's for-you issue, part 2). */
const REVISION = 'a'.repeat(64)
const PRESENTATION = 'b'.repeat(64)

function spec(name: string) {
  return {
    name,
    label: name,
    lock: 'lock',
    capability: null,
    consequence: 'It is recorded.',
    confirm: false,
    available: true,
    unavailableReason: null,
  } as never
}
const names = ['discovery.approve', 'discovery.accept', 'discovery.feedback']
const actions: ActionsState = {
  catalogue: Object.fromEntries(names.map((n) => [n, spec(n)])),
  problem: null,
  available: (name) => (names.includes(name) ? spec(name) : null),
}

/** The plan `GET …/discovery` answers with (lane A's document, as `discovery show` gives it). */
function planDocument(revision = REVISION) {
  return {
    plan: {
      phase: 'plan-review',
      brief: 'A small shop for second-hand bicycles.',
      summary: 'A list of bicycles for sale, with prices.',
      revision,
      questions: [],
      requirements: [
        {
          id: 'R1',
          disposition: 'required',
          source: 'second-hand bicycles',
          acceptance: ['A visitor sees the bicycles'],
        },
      ],
      elements: [
        {
          id: 'shop',
          title: 'The shop page',
          state: 'specification-review',
          outcome: 'Bicycles are listed',
          reviewBy: 'client',
          isolation: 'One page',
          constraints: [],
          dependsOn: [],
          blockedBy: [],
          criteria: ['Every bicycle shows a price'],
          reviewSteps: ['Open the page'],
          presentation: null,
          technicalPassed: null,
          checkCount: 0,
          feedback: null,
        },
      ],
    },
  }
}

function capture(plan = planDocument()): unknown[] {
  const posted: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (String(url).endsWith('/discovery')) return Response.json(plan)
    const body = JSON.parse(String(init.body)) as { action: string }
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
  return posted
}

afterEach(() => vi.unstubAllGlobals())

describe('deciding Ratchet’s own decisions from their cards', () => {
  it('approves exactly the plan revision shown, with the user’s own words', async () => {
    const posted = capture()
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:plan',
          kind: 'plan-review',
          lane: 'you',
          clientDecision: { kind: 'plan', revision: REVISION },
        }),
        task: undefined,
        actions,
      },
    })
    expect(screen.queryByTestId('decision-help')).toBeNull()
    // Nothing to approve before the plan is read on the card (lane R, NOW-2 high, part 2).
    expect(screen.queryByTestId('decision-approve-open')).toBeNull()
    expect(screen.getByTestId('decision-read-first')).toBeTruthy()
    const reading = screen.getByTestId('plan-reading') as HTMLDetailsElement
    reading.open = true
    await fireEvent(reading, new Event('toggle'))
    await vi.waitFor(() => expect(reading.textContent).toContain('A list of bicycles for sale, with prices.'))
    expect(screen.getByTestId('plan-requirements').textContent).toContain('A visitor sees the bicycles')
    expect(screen.getByTestId('plan-elements').textContent).toContain('Every bicycle shows a price')
    await fireEvent.click(screen.getByTestId('decision-approve-open'))
    expect(screen.queryByTestId('decision-approve-press')).toBeNull()
    await fireEvent.input(screen.getByTestId('decision-words'), { target: { value: 'I read it; go ahead.' } })
    await fireEvent.click(screen.getByTestId('decision-approve-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toEqual({
      action: 'discovery.approve',
      params: { revision: REVISION, confirmation: 'I read it; go ahead.' },
      seen: { 'question:discovery:plan': REVISION },
    })
  })

  it('a plan read that is not the version the card approves says so, is not offered, and can be read again', async () => {
    capture(planDocument('c'.repeat(64)))
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:plan',
          kind: 'plan-review',
          lane: 'you',
          clientDecision: { kind: 'plan', revision: REVISION },
        }),
        task: undefined,
        actions,
      },
    })
    const reading = screen.getByTestId('plan-reading') as HTMLDetailsElement
    reading.open = true
    await fireEvent(reading, new Event('toggle'))
    await vi.waitFor(() => expect(screen.getByTestId('plan-newer')).toBeTruthy())
    expect(screen.queryByTestId('decision-approve-open')).toBeNull()
    // Read again: now the plan read is the one the card approves.
    capture(planDocument())
    await fireEvent.click(screen.getByRole('button', { name: 'Read it again' }))
    await vi.waitFor(() => expect(screen.getByTestId('decision-approve-open')).toBeTruthy())
    expect(screen.queryByTestId('plan-newer')).toBeNull()
  })

  it('links the preview itself: Review at the commit it was made on, with that presentation open (part 3)', () => {
    capture()
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:hero',
          kind: 'element-review',
          lane: 'you',
          clientDecision: {
            kind: 'element',
            element: 'hero',
            presentation: PRESENTATION,
            criteria: 1,
            commit: 'abc1234',
          },
        }),
        task: undefined,
        actions,
      },
    })
    expect(screen.getByTestId('decision-look').getAttribute('href')).toBe(
      `/p/p/review/abc1234?presentation=${PRESENTATION}`,
    )
  })

  it('accepts a preview only with every criterion confirmed, or sends it back with the change wanted', async () => {
    const posted = capture()
    const props = {
      projectId: 'p',
      question: question({
        id: 'discovery:hero',
        kind: 'element-review',
        lane: 'you',
        clientDecision: { kind: 'element', element: 'hero', presentation: PRESENTATION, criteria: 3 },
      }),
      task: undefined,
      actions,
    }
    const { unmount } = render(QuestionCard, { props })
    await fireEvent.click(screen.getByTestId('decision-accept-open'))
    await fireEvent.input(screen.getByTestId('decision-words'), { target: { value: 'Looks right.' } })
    expect(screen.queryByTestId('decision-accept-press')).toBeNull()
    await fireEvent.click(screen.getByTestId('decision-criteria'))
    await fireEvent.click(screen.getByTestId('decision-accept-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toEqual({
      action: 'discovery.accept',
      params: { elementId: 'hero', presentation: PRESENTATION, criteria: [1, 2, 3], feedback: 'Looks right.' },
      seen: { 'question:discovery:hero': PRESENTATION },
    })
    unmount()

    render(QuestionCard, { props })
    await fireEvent.click(screen.getByTestId('decision-change-open'))
    await fireEvent.input(screen.getByTestId('decision-words'), { target: { value: 'The jump is too short.' } })
    await fireEvent.click(screen.getByTestId('decision-change-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(2))
    expect(posted[1]).toEqual({
      action: 'discovery.feedback',
      params: { elementId: 'hero', presentation: PRESENTATION, feedback: 'The jump is too short.' },
      seen: { 'question:discovery:hero': PRESENTATION },
    })
  })

  it('lists how to check the preview and one box per review criterion with its text; accepts only with every one ticked (lane R, NOW-2 high)', async () => {
    const posted = capture()
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:listing',
          kind: 'element-review',
          lane: 'you',
          clientDecision: {
            kind: 'element',
            element: 'listing',
            presentation: PRESENTATION,
            criteria: 2,
            reviewCriteria: ['Each function has its file', 'The listing is readable'],
            reviewSteps: ['Open listing.txt', 'Read it top to bottom'],
          },
        }),
        task: undefined,
        actions,
      },
    })
    await fireEvent.click(screen.getByTestId('decision-accept-open'))
    expect(screen.getByTestId('decision-steps').textContent).toContain('Open listing.txt')
    expect(screen.getByTestId('decision-steps').textContent).toContain('Read it top to bottom')
    const list = screen.getByTestId('decision-criteria-list')
    expect(list.textContent).toContain('1. Each function has its file')
    expect(list.textContent).toContain('2. The listing is readable')
    // No single box for all of them.
    expect(screen.queryByTestId('decision-criteria')).toBeNull()
    await fireEvent.input(screen.getByTestId('decision-words'), { target: { value: 'Both hold.' } })
    await fireEvent.click(screen.getByTestId('decision-criterion-1'))
    expect(screen.queryByTestId('decision-accept-press')).toBeNull()
    expect(document.body.textContent).toContain('Accepting needs every criterion')
    await fireEvent.click(screen.getByTestId('decision-criterion-2'))
    await fireEvent.click(screen.getByTestId('decision-accept-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      action: 'discovery.accept',
      params: { elementId: 'listing', presentation: PRESENTATION, criteria: [1, 2], feedback: 'Both hold.' },
    })
  })

  it('without the actions, or without what the server read, the card says what to do instead', () => {
    const none: ActionsState = { catalogue: {}, problem: null, available: () => null }
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({ id: 'discovery:plan', kind: 'plan-review', lane: 'you', clientDecision: null }),
        task: undefined,
        actions: none,
      },
    })
    expect(screen.getAllByTestId('decision-help-command').map((code) => code.textContent)).toEqual([
      "<this project's ratchet> discovery show",
      "<this project's ratchet> discovery approve",
    ])
    expect(screen.queryByTestId('decision-approve-open')).toBeNull()
  })
})
