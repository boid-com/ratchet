import type { Command } from '@ratchet-ui/shared'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import { textFields } from '../../src/lib/live/command-text.ts'
import { commands } from '../../src/lib/live/commands.svelte.ts'
import CommandsWaiting from '../../src/routes/now/CommandsWaiting.svelte'
import { iso, T0 } from '../fixtures/project-view.ts'

/** NOW-7 (lane R audit): a command this interface queued can be edited until it starts. */
const actions: ActionsState = { catalogue: {}, problem: null, available: () => null }

let seq = 0
/** The client's store is one per page: each test's commands are settled after it. */
const made: Command[] = []
function waiting(over: Partial<Command> = {}): Command {
  seq += 1
  const command: Command = {
    id: `cw${seq}`,
    projectId: 'p',
    action: 'question.answer',
    params: { questionId: 'E0041', answer: 'Retry with the old fixture.', follow: 'retry' },
    targets: [{ kind: 'question', id: 'E0041' }],
    lock: 'lock',
    actor: 'ui:owner',
    via: 'ui',
    state: 'waiting-lock',
    position: 1,
    waitingFor: null,
    argv: ['decide', 'E0041', 'Retry with the old fixture.'],
    createdAt: iso(-60_000),
    startedAt: null,
    finishedAt: null,
    tries: 1,
    result: null,
    ...over,
  }
  made.push(command)
  return command
}

let sent: { method: string; url: string; body: unknown }[] = []
let answer: (body: Record<string, unknown>) => Response

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  sent = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body === undefined ? null : (JSON.parse(String(init.body)) as Record<string, unknown>)
    sent.push({ method: String(init.method), url, body })
    return answer(body ?? {})
  })
})
afterEach(() => {
  for (const command of made.splice(0)) commands.receive({ ...command, state: 'cancelled' })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function show(command: Command) {
  commands.receive(command)
  render(CommandsWaiting, { props: { projectId: 'p', others: [], actions } })
}

describe('NOW-7 commands typed elsewhere', () => {
  const outside = (pid: number, command: string, minutes: number) => ({
    pid,
    pidStartedAt: null,
    command,
    since: iso(-minutes * 60_000),
  })

  it('several are said in one line, with which commands and the oldest wait, and each under it (live run: five, one cycle)', () => {
    render(CommandsWaiting, {
      props: {
        projectId: 'p',
        others: [
          outside(1, 'sync', 50),
          outside(2, 'decide', 46),
          outside(3, 'review ack', 38),
          outside(4, 'review ack', 30),
          outside(5, 'review ack', 28),
        ],
        actions,
      },
    })
    const row = screen.getByTestId('waiting-outside')
    expect(row.textContent).toContain('5 commands from outside this interface')
    expect(row.textContent).toContain('sync, decide, review ack ×3')
    expect(row.textContent).toContain('the oldest has waited 50 min')
    expect(row.querySelectorAll('details li')).toHaveLength(5)
  })

  // FU2 item 2: a running project showed "has waited 2 h 21 min for the current cycle to finish" beside a cycle
  // 1 h 4 min old. A cycle holds the lock most of the time; a command can wait through several.
  const cycle = (minutesAgo: number) => ({ mode: 'tick', startedAt: iso(-minutesAgo * 60_000), stale: false })

  it('a command that cycles passed over says it waits for the lock and that others went first (live run)', () => {
    render(CommandsWaiting, {
      props: { projectId: 'p', others: [outside(1, 'sync', 141)], actions, lock: cycle(64) },
    })
    const row = screen.getByTestId('waiting-1')
    expect(row.textContent).toContain(
      "Has waited 2 h 21 min for Ratchet's lock; others took it first, and the cycle holding it now started 1 h 4 min ago",
    )
    expect(row.textContent).not.toContain('current cycle')
  })

  it('a command that began waiting during the cycle that holds the lock waits for that cycle', () => {
    render(CommandsWaiting, { props: { projectId: 'p', others: [outside(1, 'decide', 5)], actions, lock: cycle(30) } })
    expect(screen.getByTestId('waiting-1').textContent).toContain('Has waited 5 min for the current cycle to finish')
  })

  it('with nothing holding the lock, or a holder with no sign of life, it says so', () => {
    const { unmount } = render(CommandsWaiting, {
      props: { projectId: 'p', others: [outside(1, 'decide', 5)], actions, lock: null },
    })
    expect(screen.getByTestId('waiting-1').textContent).toContain("for Ratchet's lock, which nothing holds right now")
    unmount()
    render(CommandsWaiting, {
      props: { projectId: 'p', others: [outside(1, 'decide', 5)], actions, lock: { ...cycle(30), stale: true } },
    })
    expect(screen.getByTestId('waiting-1').textContent).toContain('held by a process with no sign of life')
  })

  it('several in one line say it of the oldest', () => {
    render(CommandsWaiting, {
      props: {
        projectId: 'p',
        others: [outside(1, 'sync', 141), outside(2, 'decide', 46), outside(3, 'review ack', 38)],
        actions,
        lock: cycle(64),
      },
    })
    expect(screen.getByTestId('waiting-outside-why').textContent).toBe(
      "They wait for Ratchet's lock; the oldest has waited 2 h 21 min: others took it first, and the cycle holding it now started 1 h 4 min ago.",
    )
  })

  it('one or two are each a row of their own', () => {
    render(CommandsWaiting, {
      props: { projectId: 'p', others: [outside(1, 'sync', 5), outside(2, 'decide', 4)], actions },
    })
    expect(screen.queryByTestId('waiting-outside')).toBeNull()
    expect(screen.getByTestId('waiting-1').textContent).toContain('ratchet sync')
    expect(screen.getByTestId('waiting-2').textContent).toContain('Has waited 4 min')
  })
})

describe('NOW-7 editing a waiting command', () => {
  it('finds the free text of an action and leaves out ids, hashes and choices', () => {
    expect(textFields('question.answer')).toEqual([{ key: 'answer', max: 8000 }])
    expect(textFields('run.stop')).toEqual([{ key: 'reason', max: 500 }])
    expect(textFields('discovery.feedback')).toEqual([{ key: 'feedback', max: 8000 }])
    expect(textFields('task.retry')).toEqual([])
    expect(textFields('config.set')).toEqual([])
  })

  it('Edit opens the text as queued; Save sends only the new text, with the same question and follow-up', async () => {
    const command = waiting()
    answer = (body) => Response.json({ ...command, params: { ...command.params, ...(body.params as object) } })
    show(command)
    await fireEvent.click(screen.getByTestId('command-edit'))
    const field = screen.getByTestId('command-edit-answer') as HTMLTextAreaElement
    expect(field.value).toBe('Retry with the old fixture.')
    await fireEvent.input(field, { target: { value: 'Retry with the fixed fixture.' } })
    await fireEvent.click(screen.getByTestId('command-edit-save'))
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      method: 'PATCH',
      url: `/api/projects/p/commands/${command.id}`,
      body: { params: { questionId: 'E0041', answer: 'Retry with the fixed fixture.', follow: 'retry' } },
    })
    await vi.waitFor(() => expect(screen.queryByTestId('command-edit-form')).toBeNull())
    expect(commands.get(command.id)?.params.answer).toBe('Retry with the fixed fixture.')
  })

  it('an empty answer is refused on the page and nothing is sent', async () => {
    show(waiting())
    await fireEvent.click(screen.getByTestId('command-edit'))
    await fireEvent.input(screen.getByTestId('command-edit-answer'), { target: { value: '   ' } })
    await fireEvent.click(screen.getByTestId('command-edit-save'))
    expect(screen.getByTestId('command-edit-problem').textContent).toContain('must not be empty')
    expect(sent).toHaveLength(0)
  })

  it('a command that started before the change reached it says it runs as it was', async () => {
    answer = () =>
      Response.json(
        { error: { code: 'conflict', message: 'only a command that has not started can be edited' } },
        { status: 409 },
      )
    show(waiting())
    await fireEvent.click(screen.getByTestId('command-edit'))
    await fireEvent.input(screen.getByTestId('command-edit-answer'), { target: { value: 'Something else.' } })
    await fireEvent.click(screen.getByTestId('command-edit-save'))
    await vi.waitFor(() =>
      expect(screen.getByTestId('command-edit-problem').textContent).toBe(
        'It started before the change reached it, so it runs as it was.',
      ),
    )
  })

  it('offers no Edit for a command without text, nor for one that runs', () => {
    show(waiting({ action: 'task.retry', params: { taskId: 'T1' }, targets: [{ kind: 'task', id: 'T1' }] }))
    commands.receive(waiting({ state: 'running' }))
    expect(screen.queryAllByTestId('command-edit')).toHaveLength(0)
    expect(screen.getAllByTestId('command-cancel')).toHaveLength(1)
  })
})

describe('a command in Ratchet’s own inbox (FL-1)', () => {
  const inbox = (deferred: boolean) =>
    waiting({ waitingFor: { kind: 'inbox', request: 'cw-req', deferred, since: iso(-5_000) } })

  it('says the running cycle applies it at its next step, offers Cancel and no Edit (it runs as sent)', () => {
    show(inbox(false))
    expect(screen.getByText('Queued in Ratchet: the running cycle applies it at its next step')).toBeTruthy()
    expect(screen.queryAllByTestId('command-edit')).toHaveLength(0)
    expect(screen.getAllByTestId('command-cancel')).toHaveLength(1)
  })

  it('a deferred one says it is applied when the try of its task ends', () => {
    show(inbox(true))
    expect(screen.getByText('Queued in Ratchet: it is applied when the try of its task ends')).toBeTruthy()
  })
})

describe("RS-2 S9: commands queued in Ratchet's inbox for the running cycle", () => {
  // As lane Q's fixture s9-commands-queued has it: a rejection sent from this site while the task's try runs.
  const deferred = {
    request: 'Rmwqfkhx7-0a032c2e',
    command: 'task reject',
    args: ['add', '--reason', 'not this way'],
    by: 'ui:owner',
    since: iso(-3 * 60_000),
    state: 'deferred' as const,
    reason: 'task add is being worked on; this is applied when its try has ended',
  }

  it('each is listed as the command typed, by whom, how long, its state and why it waits', () => {
    render(CommandsWaiting, { props: { projectId: 'p', others: [], actions, queued: [deferred] } })
    const row = screen.getByTestId('queued-Rmwqfkhx7-0a032c2e')
    expect(row.querySelector('code')?.textContent).toBe("ratchet task reject add --reason 'not this way'")
    expect(row.textContent).toContain('by ui:owner')
    expect(row.textContent).toContain('Queued in Ratchet: it is applied when the try of its task ends')
    expect(row.textContent).toContain('3 min')
    expect(screen.getByTestId('queued-reason').textContent).toBe(deferred.reason)
    expect(screen.getByTestId('commands-waiting').textContent).not.toContain('No command is waiting')
  })

  it('one of ours that is queued there is shown once, as ours; its waiting process is not counted again', () => {
    commands.receive(
      waiting({
        id: 'Rmwqfkhx7-0a032c2e',
        argv: ['task', 'reject', 'add'],
        waitingFor: { kind: 'inbox', request: 'Rmwqfkhx7-0a032c2e', deferred: true, since: iso(-3 * 60_000) },
      }),
    )
    render(CommandsWaiting, {
      props: {
        projectId: 'p',
        others: [{ pid: 7, pidStartedAt: null, command: 'decide', since: iso(-60_000) }],
        actions,
        queued: [
          deferred,
          { ...deferred, request: 'Rzzz-1', command: 'decide', args: ['E0003', 'yes'], by: 'cli', state: 'queued' },
        ],
      },
    })
    expect(screen.queryByTestId('queued-Rmwqfkhx7-0a032c2e')).toBeNull()
    expect(screen.getByTestId('command-Rmwqfkhx7-0a032c2e')).toBeTruthy()
    // The `decide` queued from a terminal waits for its answer as a process too: one row, not two.
    expect(screen.getByTestId('queued-Rzzz-1').textContent).toContain(
      'Queued in Ratchet: the running cycle applies it at its next step',
    )
    expect(screen.queryByTestId('waiting-7')).toBeNull()
  })
})
