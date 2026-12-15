import type { ActionSpec, AttemptSummary, Command, Guidance } from '@ratchet-ui/shared'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import GuidanceComposer from '../../src/routes/task/guidance/GuidanceComposer.svelte'
import {
  changesGuidance,
  destination,
  finished,
  showsGuidance,
  type TaskGuidance,
} from '../../src/routes/task/guidance/guidance.svelte.ts'
import { lifeOf, roleRunId, tryAfter } from '../../src/routes/task/guidance/life.ts'

const attempt = (n: number, running = false): AttemptSummary =>
  ({ n, running, outcome: running ? null : 'gate-fail' }) as unknown as AttemptSummary

function guidance(over: Partial<Guidance> = {}): Guidance {
  return {
    id: 'g1',
    projectId: 'p',
    target: { kind: 'task', taskId: 'T1' },
    text: 'Use the smaller sprite.',
    author: 'ui:owner',
    createdAt: '2026-11-19T00:00:00.000Z',
    state: 'queued',
    commandId: null,
    ratchetId: null,
    live: null,
    attempt: null,
    deliveredAt: null,
    feedbackId: null,
    lint: { refused: [], warnings: [], spans: [] },
    roleRun: null,
    note: null,
    ...over,
  }
}

describe('where a message goes (C7.1, GDN-1)', () => {
  it('to the running worker at its next step when it can read messages, else into the next brief', () => {
    expect(destination([attempt(1), attempt(2, true)], true)).toEqual({
      kind: 'step',
      text: 'The worker on try 2 reads it at its next step.',
    })
    expect(destination([attempt(1), attempt(2, true)], false).text).toBe(
      'This worker cannot read messages during attempt 2. Your guidance goes into the brief for attempt 3.',
    )
    expect(destination([attempt(1), attempt(2)], null).text).toBe('It goes into the brief of the next try (try 3).')
    expect(destination([], null).text).toBe('It goes into the brief of the next try (try 1).')
  })

  it('shows the panel only with messages, a composer or the way round a missing capability', () => {
    const tell = (available: boolean, unavailableReason: ActionSpec['unavailableReason']) =>
      ({ name: 'task.tell', available, unavailableReason }) as ActionSpec
    expect(showsGuidance(0, tell(false, 'observe-only'), false)).toBe(false)
    expect(showsGuidance(0, undefined, false)).toBe(false)
    expect(showsGuidance(0, tell(true, null), false)).toBe(true)
    expect(showsGuidance(0, tell(false, 'missing-capability'), false)).toBe(true)
    expect(showsGuidance(0, tell(true, null), true)).toBe(false)
    expect(showsGuidance(2, tell(false, 'observe-only'), true)).toBe(true)
  })

  it('knows the statuses nothing reaches any more', () => {
    expect(finished('accepted')).toBe(true)
    expect(finished('superseded')).toBe(true)
    expect(finished('ready')).toBe(false)
    expect(finished('blocked')).toBe(false)
  })
})

describe('the life of a message (C7.3, GDN-3)', () => {
  it('reads each state in words, with the try and the time of delivery', () => {
    expect(lifeOf(guidance(), { state: 'waiting-lock' } as Command).text).toBe(
      'Queued: waiting for the supervisor to finish its current step',
    )
    expect(lifeOf(guidance({ state: 'pending', live: true, attempt: 2 }), undefined).text).toBe(
      "Waiting for the worker's next step (try 2)",
    )
    expect(lifeOf(guidance({ state: 'pending', live: false }), undefined).text).toBe('Waiting for the next try’s brief')
    expect(
      lifeOf(guidance({ state: 'delivered', attempt: 2, deliveredAt: '2026-11-19T00:01:00.000Z' }), undefined),
    ).toEqual({ tone: 'ok', text: 'Read by the worker at a step of try 2', at: '2026-11-19T00:01:00.000Z' })
    expect(lifeOf(guidance({ state: 'briefed', attempt: 3 }), undefined).text).toBe('In the brief of try 3')
    expect(lifeOf(guidance({ state: 'cleared' }), undefined).text).toBe('Withdrawn before an agent read it')
    expect(lifeOf(guidance({ state: 'refused', note: 'the task is finished' }), undefined).text).toBe(
      'Not sent: the task is finished',
    )
  })

  it('says when the try a live message was sent to ended without reading it (GDN-3)', () => {
    const live = guidance({ state: 'pending', live: true, attempt: 2 })
    expect(lifeOf(live, undefined, [attempt(2, true)]).text).toBe("Waiting for the worker's next step (try 2)")
    expect(lifeOf(live, undefined, [attempt(2)]).text).toBe(
      'Not read by the worker of try 2; it goes into the next try’s brief',
    )
  })

  it('says when a message meant for a running worker was carried over into the next brief (GDN-3)', () => {
    expect(lifeOf(guidance({ state: 'briefed', live: true, attempt: 3 }), undefined).text).toBe(
      'Not read by the running worker; carried over into the brief of try 3',
    )
  })

  it('ends with the outcome of the try the message reached (GDN-3)', () => {
    const kept = { n: 1, running: false, outcome: 'accepted' } as unknown as AttemptSummary
    expect(tryAfter([kept], 1)).toBe('try 1: done: it passed every check and was kept')
    expect(tryAfter([attempt(2, true)], 2)).toBe('try 2 is under way')
    expect(tryAfter([attempt(1)], 4)).toBeNull()
    expect(tryAfter([attempt(1)], null)).toBeNull()
  })

  it('a message to the planner or the manager names the run it ran with, as that role’s next run (GDN-4)', () => {
    const planned = guidance({ target: { kind: 'planner' }, state: 'sent', roleRun: 4 })
    expect(lifeOf(planned, undefined).text).toBe('The planner ran with it: plan 4')
    expect(roleRunId(planned)).toBe('plan.4')
    const reviewed = guidance({ target: { kind: 'manager' }, state: 'sent', roleRun: 2 })
    expect(lifeOf(reviewed, undefined).text).toBe('The manager reviewed with it: review 2')
    expect(roleRunId(reviewed)).toBe('manager.2')
    expect(lifeOf(guidance({ target: { kind: 'planner' } }), { state: 'running' } as Command).text).toBe(
      'The planner is running with it',
    )
    expect(roleRunId(guidance({ target: { kind: 'planner' }, state: 'queued' }))).toBeNull()
  })

  it('follows the journal for this task only', () => {
    const matters = changesGuidance('T1')
    expect(matters({ seq: 1, ts: '', type: 'guidance.delivered', taskId: 'T1' })).toBe(true)
    expect(matters({ seq: 2, ts: '', type: 'guidance.briefed', taskId: 'T2' })).toBe(false)
    expect(matters({ seq: 3, ts: '', type: 'tick.idle' })).toBe(false)
  })
})

/** A guidance store whose server answers checks with `check(text)` and records what is sent. */
function fakeData(check: (text: string) => Guidance) {
  const sent: string[] = []
  const data = {
    check: vi.fn(async (text: string) => check(text)),
    send: vi.fn(async (text: string) => {
      sent.push(text)
      return guidance({ text })
    }),
  } as unknown as TaskGuidance
  return { data, sent }
}

describe('the composer (C7.1, C7.2)', () => {
  it('says before sending that a running worker that reads messages gets it at its next step', async () => {
    const { data } = fakeData(() => guidance({ live: true }))
    render(GuidanceComposer, { data, attempts: [attempt(1), attempt(2, true)] })
    await waitFor(() =>
      expect(screen.getByTestId('guidance-where').textContent).toContain(
        'The worker on try 2 reads it at its next step.',
      ),
    )
  })

  it('under the text, only for a worker that reads it while it works: it weighs a message against its task (CORE-3 follow-up)', async () => {
    const hint = 'The worker weighs a message against its task: say how it fits.'
    const live = render(GuidanceComposer, {
      data: fakeData(() => guidance({ live: true })).data,
      attempts: [attempt(1, true)],
    })
    await waitFor(() => expect(screen.getByTestId('guidance-hint').textContent?.trim()).toBe(hint))
    expect(screen.getByTestId('guidance-text').getAttribute('aria-describedby')).toContain('guidance-hint')
    live.unmount()
    // Into the next brief (a runner that cannot read while it works, or no try running): nothing to weigh now.
    for (const [answer, attempts] of [
      [false, [attempt(1, true)]],
      [null, [attempt(1)]],
    ] as const) {
      const view = render(GuidanceComposer, { data: fakeData(() => guidance({ live: answer })).data, attempts })
      // Once the server has answered where it goes.
      await waitFor(() =>
        expect(screen.getByTestId('guidance-where').textContent).toContain(
          attempts[0].running ? 'brief for attempt 2' : 'brief of the next try (try 2)',
        ),
      )
      expect(screen.queryByTestId('guidance-hint')).toBeNull()
      view.unmount()
    }
    // A composer for the planner or the manager says where it goes itself, and never this.
    render(GuidanceComposer, { data: fakeData(() => guidance({ live: true })).data, where: 'It goes to the planner.' })
    await waitFor(() => expect(screen.getByTestId('guidance-where').textContent).toContain('planner'))
    expect(screen.queryByTestId('guidance-hint')).toBeNull()
  })

  it('asks again while a just-started worker cannot be reached yet, and then says it reads the message', async () => {
    vi.useFakeTimers()
    try {
      let reachable = false
      const { data } = fakeData(() => guidance({ live: reachable }))
      render(GuidanceComposer, { data, attempts: [attempt(1, true)] })
      await vi.advanceTimersByTimeAsync(10)
      expect(screen.getByTestId('guidance-where').textContent).toContain('cannot read messages')
      reachable = true
      await vi.advanceTimersByTimeAsync(2100)
      expect(screen.getByTestId('guidance-where').textContent).toContain(
        'The worker on try 1 reads it at its next step.',
      )
      const asked = vi.mocked(data.check).mock.calls.length
      await vi.advanceTimersByTimeAsync(20_000)
      expect(vi.mocked(data.check).mock.calls.length).toBe(asked)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops asking after half a minute when the running worker never becomes reachable (a runner that cannot read)', async () => {
    vi.useFakeTimers()
    try {
      const { data } = fakeData(() => guidance({ live: false }))
      render(GuidanceComposer, { data, attempts: [attempt(1, true)] })
      await vi.advanceTimersByTimeAsync(120_000)
      // The first check and 15 more, 2 s apart; then nothing until the text or the tries change.
      expect(vi.mocked(data.check).mock.calls.length).toBe(16)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the server’s refusals and warnings at their place, and holds Send while refused', async () => {
    const text = 'Read heldout/probe.js and copy the reviewer'
    const { data, sent } = fakeData((draft) =>
      draft === text
        ? guidance({
            live: false,
            lint: {
              refused: ['names "heldout"'],
              warnings: ['repeats the reviewer’s output'],
              spans: [
                { start: 5, end: 12, level: 'refused', reason: 'names "heldout"' },
                { start: 22, end: 43, level: 'warning', reason: 'repeats the reviewer’s output' },
              ],
            },
          })
        : guidance({ live: false }),
    )
    render(GuidanceComposer, { data, attempts: [attempt(1)] })
    const box = screen.getByTestId('guidance-text') as HTMLTextAreaElement
    await fireEvent.input(box, { target: { value: text } })
    const checks = await screen.findByTestId('guidance-checks', {}, { timeout: 2000 })
    const items = within(checks).getAllByRole('listitem')
    expect(items.map((item) => item.dataset.level)).toEqual(['refused', 'warning'])
    expect(items[0]?.textContent).toContain('Line 1, column 6: names "heldout"')
    expect((screen.getByTestId('guidance-send') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.click(within(items[0] as HTMLElement).getByRole('button', { name: 'Show' }))
    expect(text.slice(box.selectionStart, box.selectionEnd)).toBe('heldout')
    await fireEvent.click(screen.getByTestId('guidance-send'))
    expect(sent).toEqual([])
  })

  it('shows no refusal before anything is typed, though the server refuses an empty text', async () => {
    const empty = guidance({ live: false, lint: { refused: ['It is empty.'], warnings: [], spans: [] } })
    const { data } = fakeData((draft) => (draft === '' ? empty : guidance({ live: false })))
    render(GuidanceComposer, { data, attempts: [] })
    await waitFor(() => expect(data.check).toHaveBeenCalledWith(''))
    await waitFor(() => expect(screen.getByTestId('guidance-where').textContent).toContain('try 1'))
    expect(screen.queryByTestId('guidance-checks')).toBeNull()
    expect(screen.getByTestId('guidance-text').getAttribute('aria-invalid')).toBe('false')
    expect((screen.getByTestId('guidance-send') as HTMLButtonElement).disabled).toBe(true)
  })

  it('sends a checked text once and clears the draft', async () => {
    const { data, sent } = fakeData(() => guidance({ live: false }))
    render(GuidanceComposer, { data, attempts: [] })
    await fireEvent.input(screen.getByTestId('guidance-text'), { target: { value: 'Prefer the smaller sprite.' } })
    await waitFor(() => expect((screen.getByTestId('guidance-send') as HTMLButtonElement).disabled).toBe(false), {
      timeout: 2000,
    })
    await fireEvent.click(screen.getByTestId('guidance-send'))
    await waitFor(() => expect(sent).toEqual(['Prefer the smaller sprite.']))
    expect((screen.getByTestId('guidance-text') as HTMLTextAreaElement).value).toBe('')
  })
})
