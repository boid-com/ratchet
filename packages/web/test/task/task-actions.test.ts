import { type ActionName, type ActionSpec, type Attempt, AttemptSchema, type TaskSummary } from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TaskActions from '../../src/routes/task/TaskActions.svelte'

/** The Task page's actions (FU2 item 4): what the board offers for the task, and "Cancel this try" (CORE-6). */
const task = (status: TaskSummary['status'], extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id: 'T1',
  title: 'Jump',
  kind: 'change',
  status,
  statusReason: '',
  priority: 100,
  origin: 'planner',
  element: null,
  requirements: [],
  deps: [],
  replacementTaskId: null,
  flags: [],
  tries: 1,
  latestOutcome: null,
  latestFailureClass: null,
  running: null,
  accepted: null,
  reviewerChecks: 0,
  createdAt: '2026-11-19T08:00:00.000Z',
  updatedAt: '2026-11-19T08:10:00.000Z',
  problem: null,
  ...extra,
})

function spec(name: ActionName, available = true, reason: ActionSpec['unavailableReason'] = null): ActionSpec {
  return {
    name,
    label: name,
    lock: name === 'task.cancel' ? 'no-lock' : 'lock',
    capability: name === 'task.cancel' ? 'task.cancel' : null,
    consequence: `${name} happens.`,
    confirm: name === 'task.cancel',
    available,
    unavailableReason: reason,
  }
}

/** The catalogue answers with `specs`; a command POST answers as queued and is kept for the test to read. */
function serve(specs: ActionSpec[]) {
  const posted: unknown[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/actions')) return new Response(JSON.stringify({ actions: specs }), { status: 200 })
    if (url.endsWith('/commands') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posted.push(body)
      return new Response(
        JSON.stringify({
          id: 'c1',
          project: 'p',
          action: body.action,
          params: body.params,
          targets: [{ kind: 'task', id: 'T1' }],
          state: 'queued',
          by: 'owner',
          createdAt: '2026-11-19T08:11:00.000Z',
          startedAt: null,
          finishedAt: null,
          result: null,
          argv: null,
        }),
        { status: 202 },
      )
    }
    return new Response(JSON.stringify({ commands: [] }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetch)
  return posted
}

/** Try `n` running now, at `step` (an activity kind; null between two steps). */
const tryAt = (step: Attempt['step'], n = 2): Attempt =>
  v.parse(AttemptSchema, { n, running: true, files: [], step, startedAt: '2026-11-19T08:05:00.000Z' })

/** A project of its own for each render: the last catalogue read is kept per project. */
let projects = 0

function show(props: {
  task: TaskSummary
  tasks?: TaskSummary[]
  running?: Attempt | null
  mode?: 'observe' | 'operate'
  projectId?: string
}) {
  return render(TaskActions, {
    props: {
      projectId: props.projectId ?? `p${++projects}`,
      mode: props.mode ?? 'operate',
      task: props.task,
      tasks: props.tasks ?? [props.task],
      running: props.running ?? null,
      runOrder: [],
      forbidden: ['/repo'],
    },
  })
}

const actionsShown = () => screen.queryAllByTestId('task-action').map((node) => node.dataset.action)

describe('the Task page offers what can be done to the task', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('while the worker works, its try can be cancelled, saying first what that does; the command names the try', async () => {
    const posted = serve([spec('task.cancel'), spec('task.withdraw'), spec('task.hold')])
    const runningTask = task('running', { running: { n: 2, startedAt: '2026-11-19T08:05:00.000Z' } })
    show({ task: runningTask, running: tryAt('worker') })
    const action = await vi.waitFor(() => {
      const found = screen.getAllByTestId('task-action').find((node) => node.dataset.action === 'task.cancel')
      if (found === undefined) throw new Error('no cancel yet')
      return found
    })
    expect(action.textContent).toContain('Stops try 2 now')
    await fireEvent.click(within(action).getByRole('button', { name: 'Cancel this try' }))
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('Stops try 2 of T1 now')
    expect(screen.getByTestId('confirm-consequence').textContent).toContain(
      'If this try has already ended, nothing is stopped.',
    )
    await fireEvent.input(screen.getByTestId('task-cancel-reason'), { target: { value: 'It is looping.' } })
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      action: 'task.cancel',
      params: { taskId: 'T1', attempt: 2, reason: 'It is looping.' },
    })
    // Ratchet edits, holds or withdraws a task only between tries: nothing else is offered while one runs.
    expect(actionsShown()).toEqual(['task.cancel'])
  })

  // Ratchet cancels only a try whose worker works (cancel.mjs): in every other step the page says why not.
  for (const [step, words] of [
    ['setup', 'Try 2 is preparing a fresh copy of the project now'],
    ['check', "Try 2 is running the task's own check now"],
    ['regression', 'Try 2 is running the full test suite now'],
    ['verify', 'Try 2 is being reviewed independently now'],
    ['integrate', 'Try 2 is adding the change to the branch with finished work now'],
    [null, 'Try 2 is between two steps now'],
  ] as const) {
    it(`offers no cancel while the try is at ${step ?? 'no step'}, and says why`, async () => {
      const posted = serve([spec('task.cancel')])
      const runningTask = task('running', { running: { n: 2, startedAt: '2026-11-19T08:05:00.000Z' } })
      show({ task: runningTask, running: tryAt(step) })
      const note = await vi.waitFor(() => screen.getByTestId('task-cancel-not-now'))
      expect(note.textContent).toContain(words)
      expect(note.textContent).toContain('a try can be cancelled only while its worker works')
      expect(screen.queryByRole('button', { name: 'Cancel this try' })).toBeNull()
      expect(posted).toEqual([])
    })
  }

  it('a waiting task offers what the board offers for it, each with what it will do', async () => {
    serve([spec('task.cancel'), spec('task.withdraw'), spec('task.hold'), spec('task.edit')])
    const ready = task('ready')
    const after = task('ready', { id: 'T2', deps: ['T1'] })
    show({ task: ready, tasks: [ready, after] })
    await vi.waitFor(() => expect(actionsShown()).toEqual(['task.edit', 'task.hold', 'task.withdraw']))
    const actions = screen.getAllByTestId('task-action')
    expect(actions[0]?.textContent).toContain('The next try of T1 gets the new text in its brief.')
    expect(actions[1]?.textContent).toContain('T1 will not start until you release it.')
    expect(actions[1]?.textContent).toContain('T2 needs it and will wait.')
    expect(screen.queryByRole('button', { name: 'Cancel this try' })).toBeNull()
  })

  it("Edit opens the board's edit form for this task", async () => {
    serve([spec('task.edit')])
    show({ task: task('ready') })
    const edit = await vi.waitFor(() => screen.getByTestId('task-edit'))
    await fireEvent.click(edit)
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: 'Edit T1' })).toBeTruthy())
  })

  it('Replace asks for the finished work first, then sends both', async () => {
    const posted = serve([spec('task.replace'), spec('task.retry'), spec('task.withdraw')])
    const failed = task('failed')
    const done = task('accepted', { id: 'T3', title: 'Jump, done another way' })
    show({ task: failed, tasks: [failed, done] })
    const action = await vi.waitFor(() => {
      const found = screen.getAllByTestId('task-action').find((node) => node.dataset.action === 'task.replace')
      if (found === undefined) throw new Error('no replace yet')
      return found
    })
    expect(within(action).queryByRole('button', { name: 'Replace' })).toBeNull()
    await fireEvent.change(within(action).getByTestId('replace-with'), { target: { value: 'T3' } })
    await vi.waitFor(() => expect(action.textContent).toContain('T1 is retired in favour of T3'))
    await fireEvent.click(await vi.waitFor(() => within(action).getByRole('button', { name: 'Replace' })))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({ action: 'task.replace', params: { taskId: 'T1', replacementId: 'T3' } })
  })

  it('on a project only observed, says so from the first paint and reads no catalogue (ruling 33)', () => {
    const fetch = vi.fn((_input: RequestInfo | URL) => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetch)
    const runningTask = task('running', { running: { n: 1, startedAt: '2026-11-19T08:05:00.000Z' } })
    show({ task: runningTask, running: tryAt('worker', 1), mode: 'observe' })
    // At once, not when a catalogue arrives: a line that came later would push the page under the owner.
    expect(screen.getByTestId('task-actions-observed').textContent).toContain('This project is observed only')
    expect(screen.queryByTestId('task-actions')).toBeNull()
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(fetch.mock.calls.map(([input]) => String(input)).filter((url) => url.endsWith('/actions'))).toEqual([])
  })

  it('opened again, shows the actions read last time at once while it reads them afresh (Back, Forward)', async () => {
    serve([spec('task.withdraw'), spec('task.hold')])
    const ready = task('ready')
    const first = show({ task: ready, projectId: 'again' })
    await vi.waitFor(() => expect(actionsShown()).toEqual(['task.hold', 'task.withdraw']))
    first.unmount()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    )
    show({ task: ready, projectId: 'again' })
    expect(actionsShown()).toEqual(['task.hold', 'task.withdraw'])
  })

  it('without the capability to cancel one try, offers no cancel and no note', async () => {
    serve([spec('task.cancel', false, 'missing-capability')])
    const runningTask = task('running', { running: { n: 1, startedAt: '2026-11-19T08:05:00.000Z' } })
    show({ task: runningTask, running: tryAt('worker', 1) })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('button', { name: 'Cancel this try' })).toBeNull()
    expect(screen.queryByTestId('task-cancel-not-now')).toBeNull()
  })
})
