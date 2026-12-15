import { type ActionName, type ActionSpec, type Command, TaskSchema, type TaskSummary } from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commands } from '../../src/lib/live/commands.svelte.ts'
import BoardView from '../../src/routes/work/board/BoardView.svelte'
import ListView from '../../src/routes/work/board/ListView.svelte'
import SelectionBar from '../../src/routes/work/board/SelectionBar.svelte'
import TaskFormDialog from '../../src/routes/work/board/TaskFormDialog.svelte'
import TaskPanel from '../../src/routes/work/board/TaskPanel.svelte'
import { boardLanes, compareDispatch } from '../../src/routes/work/board.ts'
import { Catalogue } from '../../src/routes/work/catalogue.svelte.ts'

const task = (id: string, status: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: `Task ${id}`,
  kind: 'change',
  status: status as TaskSummary['status'],
  statusReason: '',
  priority: 100,
  origin: 'planner',
  element: null,
  requirements: [],
  deps: [],
  replacementTaskId: null,
  flags: [],
  tries: 0,
  latestOutcome: null,
  latestFailureClass: null,
  running: null,
  accepted: null,
  reviewerChecks: 0,
  createdAt: `2026-11-18T10:00:0${id.slice(-1)}.000Z`,
  updatedAt: `2026-11-18T11:00:0${id.slice(-1)}.000Z`,
  problem: null,
  ...extra,
})

function spec(
  name: ActionName,
  available = true,
  unavailableReason: ActionSpec['unavailableReason'] = null,
): ActionSpec {
  return {
    name,
    label: name,
    lock: 'lock',
    capability: null,
    consequence: `${name} happens.`,
    confirm: false,
    available,
    unavailableReason,
  }
}

function catalogue(specs: ActionSpec[]): Catalogue {
  const c = new Catalogue('p')
  c.specs = new Map(specs.map((s) => [s.name, s]))
  c.status = 'ready'
  return c
}

function command(action: ActionName, params: Record<string, unknown>, extra: Partial<Command> = {}): Command {
  return {
    id: `c-${Math.random()}`,
    projectId: 'p',
    action,
    params,
    targets: [],
    lock: 'lock',
    actor: 'ui:owner',
    via: 'ui',
    state: 'queued',
    position: 1,
    waitingFor: null,
    argv: [],
    createdAt: '2026-11-18T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    tries: 0,
    result: null,
    ...extra,
  }
}

/** The server: records each POST of a command and answers with the command it describes. */
function server(
  answer: (body: { action: ActionName; params: Record<string, unknown> }) => Command = (b) =>
    command(b.action, b.params),
) {
  const posts: { action: ActionName; params: Record<string, unknown> }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action: ActionName; params: Record<string, unknown> }
      posts.push(body)
      return new Response(JSON.stringify(answer(body)), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )
  return posts
}

afterEach(() => vi.unstubAllGlobals())

const tasks = [
  task('T1', 'ready', { priority: 100 }),
  task('T2', 'ready', { priority: 100 }),
  task('T3', 'ready', { priority: 100, deps: ['T9'] }),
  task('T4', 'running', { running: { n: 2, startedAt: null } }),
  task('T5', 'merged'),
  task('T6', 'superseded'),
]
const runOrder = {
  entries: [
    { taskId: 'T1', position: 1, waitsFor: null },
    { taskId: 'T2', position: 2, waitsFor: null },
    { taskId: 'T3', position: null, waitsFor: { kind: 'dependency' as const, taskIds: ['T9'], detail: null } },
  ],
}

describe('board (WP E3.1, E3.2)', () => {
  it('shows tasks by state with the ready column in run order and positions', () => {
    render(BoardView, {
      props: {
        project: 'p',
        lanes: boardLanes(tasks, runOrder as never),
        catalogue: catalogue([spec('task.priority')]),
        selection: new Set<string>(),
        onselect: () => {},
        onopen: () => {},
      },
    })
    const ready = screen.getAllByTestId('board-lane').find((lane) => lane.dataset.column === 'ready') as HTMLElement
    const cards = within(ready).getAllByTestId('task-card')
    expect(cards.map((c) => c.dataset.task)).toEqual(['T1', 'T2', 'T3'])
    expect(cards[0]?.textContent).toContain('#1')
    expect(cards[2]?.textContent).toMatch(/: T9/)
    const running = screen.getAllByTestId('board-lane').find((lane) => lane.dataset.column === 'running') as HTMLElement
    expect(within(running).getByTestId('task-card').textContent).toContain('try 2 running')
  })

  it('moving a ready task shows the new order and the effect, and one confirmation issues one priority command', async () => {
    const posts = server()
    render(BoardView, {
      props: {
        project: 'p',
        lanes: boardLanes(tasks, runOrder as never),
        catalogue: catalogue([spec('task.priority')]),
        selection: new Set<string>(),
        onselect: () => {},
        onopen: () => {},
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Move T2 up' }))
    const strip = screen.getByTestId('reorder-strip')
    expect(strip.textContent).toContain('T2 will run before T1')
    const ready = screen.getAllByTestId('board-lane').find((lane) => lane.dataset.column === 'ready') as HTMLElement
    expect(
      within(ready)
        .getAllByTestId('task-card')
        .map((c) => c.dataset.task),
    ).toEqual(['T2', 'T1', 'T3'])
    expect(posts).toHaveLength(0)
    await fireEvent.click(within(strip).getByTestId('reorder-confirm-press'))
    await vi.waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]?.action).toBe('task.priority')
    const { taskId, priority } = (posts[0]?.params ?? {}) as { taskId: string; priority: number }
    expect(taskId).toBe('T2')
    // The priority sent yields exactly the order shown.
    const after = tasks
      .filter((t) => t.status === 'ready')
      .map((t) => (t.id === 'T2' ? { ...t, priority } : t))
      .sort(compareDispatch)
    expect(after.map((t) => t.id)).toEqual(['T2', 'T1', 'T3'])
  })

  it('without the capability, the order cannot be dragged and the board says why', () => {
    render(BoardView, {
      props: {
        project: 'p',
        lanes: boardLanes(tasks, runOrder as never),
        catalogue: catalogue([spec('task.priority', false, 'missing-capability')]),
        selection: new Set<string>(),
        onselect: () => {},
        onopen: () => {},
      },
    })
    expect(screen.getByTestId('reorder-unavailable').textContent).toMatch(/task priority/)
    expect(screen.queryByRole('button', { name: /Move T2/ })).toBeNull()
    for (const card of screen.getAllByTestId('task-card')) expect(card.getAttribute('draggable')).toBeNull()
  })
})

describe('several tasks at once (WP E3.4)', () => {
  it('one confirmation lists the tasks it applies to, skips the rest with why, then issues one command each', async () => {
    const posts = server()
    const onclear = vi.fn()
    const all = [...tasks, task('T7', 'ready', { deps: ['T1'] })]
    render(SelectionBar, {
      props: {
        project: 'p',
        selected: [all[0] as TaskSummary, all[3] as TaskSummary],
        tasks: all,
        catalogue: catalogue([spec('task.withdraw')]),
        onclear,
      },
    })
    await fireEvent.click(screen.getByTestId('multi-task.withdraw'))
    expect(
      within(screen.getByTestId('multi-targets'))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['T1 · Task T1'])
    expect(screen.getByTestId('multi-skipped').textContent).toContain('T4 (running now)')
    expect(screen.getByTestId('confirm-consequence').textContent).toBe(
      'T1 will not run. T7 needs it: Ratchet blocks it and asks you a question about it. Nothing that is running is stopped.',
    )
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({ action: 'task.withdraw', params: { taskId: 'T1' } })
    await vi.waitFor(() => expect(onclear).toHaveBeenCalled())
  })
})

describe('task form (WP E3.3, E3.6)', () => {
  const context = {
    deps: new Map([['T1', []]]) as Map<string, string[]>,
    requirements: new Set<string>(),
    forbidden: ['/home/x/repo'],
  }

  it('explains the failing check, validates before saving, and reports admission in words', async () => {
    const posts = server((body) =>
      command(body.action, body.params, {
        state: 'done',
        result: {
          outcome: 'no',
          exitCode: 4,
          code: null,
          message: null,
          document: { tasks: [{ taskId: 'T80', admitted: false, result: 'check-passes-on-baseline', detail: null }] },
          stderrTail: '',
          ms: 50,
        },
      }),
    )
    render(TaskFormDialog, { props: { open: true, project: 'p', mode: 'add', context } })
    expect(screen.getByTestId('task-form').textContent).toMatch(/check fails today/)
    await fireEvent.click(screen.getByTestId('form-save'))
    expect(screen.getByTestId('error-title').textContent).toMatch(/title is needed/i)
    expect(screen.getByTestId('error-check').textContent).toMatch(/check is needed/i)
    expect(posts).toHaveLength(0)

    await fireEvent.input(screen.getByTestId('field-title'), { target: { value: 'Implement mul' } })
    await fireEvent.input(screen.getByTestId('field-goal'), { target: { value: 'mul(a, b) returns the product' } })
    await fireEvent.input(screen.getByTestId('field-check'), { target: { value: 'node test/mul.check.mjs' } })
    await fireEvent.input(screen.getByTestId('field-deps'), { target: { value: 'T1' } })
    await fireEvent.click(screen.getByTestId('form-save'))
    await vi.waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({
      action: 'task.add',
      params: {
        title: 'Implement mul',
        goal: 'mul(a, b) returns the product',
        check: 'node test/mul.check.mjs',
        deps: ['T1'],
      },
    })
    await vi.waitFor(() =>
      expect(screen.getByTestId('form-admission').textContent).toBe(
        'T80 not admitted: its check already passes today, so it cannot show the change.',
      ),
    )
  })

  it('editing: shows no field until the task arrives, so nothing typed is lost to the loaded text (live L4)', async () => {
    let arrive: (response: Response) => void = () => {}
    const posts: { action: ActionName; params: Record<string, unknown> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith('/tasks/add')) return new Promise<Response>((resolve) => (arrive = resolve))
        const body = JSON.parse(String(init?.body ?? '{}')) as { action: ActionName; params: Record<string, unknown> }
        posts.push(body)
        return new Response(JSON.stringify(command(body.action, body.params)), { status: 202 })
      }),
    )
    render(TaskFormDialog, { props: { open: true, project: 'p', mode: 'edit', taskId: 'add', context } })
    expect(screen.getByTestId('form-loading').textContent).toBe('Loading the task…')
    expect(screen.queryByTestId('field-goal')).toBeNull()
    expect((screen.getByTestId('form-save') as HTMLButtonElement).disabled).toBe(true)

    const stored = v.parse(TaskSchema, { id: 'add', title: 'Implement add', goal: 'add(a, b) returns a + b.' })
    arrive(
      new Response(JSON.stringify({ rev: 1, view: { task: stored, attempts: [], questions: [] }, history: null }), {
        headers: { 'content-type': 'application/json' },
      }),
    )
    const goal = (await screen.findByTestId('field-goal')) as HTMLTextAreaElement
    expect(goal.value).toBe('add(a, b) returns a + b.')
    await fireEvent.input(goal, { target: { value: 'add(a, b) returns a + b. Keep it pure.' } })
    await fireEvent.click(screen.getByTestId('form-save'))
    await vi.waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]?.action).toBe('task.edit')
    expect(posts[0]?.params).toMatchObject({ taskId: 'add', goal: 'add(a, b) returns a + b. Keep it pure.' })
  })

  it('refuses text that names the repository before anything is sent', async () => {
    const posts = server()
    render(TaskFormDialog, { props: { open: true, project: 'p', mode: 'add', context } })
    await fireEvent.input(screen.getByTestId('field-title'), { target: { value: 'Fix it' } })
    await fireEvent.input(screen.getByTestId('field-goal'), { target: { value: 'Edit /home/x/repo/src/a.js' } })
    await fireEvent.input(screen.getByTestId('field-check'), { target: { value: 'node t.mjs' } })
    await fireEvent.click(screen.getByTestId('form-save'))
    expect(screen.getByTestId('error-goal').textContent).toMatch(/names \/home\/x\/repo/)
    expect(posts).toHaveLength(0)
  })
})

describe('what an action did stays said after the task changes (issue board-retry-outcome-vanishes)', () => {
  it('keeps “Try again: done at …” when the task’s new state arrives before the command reports done', async () => {
    let issued: Command | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(url).endsWith('/commands')) {
          const body = JSON.parse(String(init.body)) as { action: ActionName; params: Record<string, unknown> }
          // The server names the task a command concerns (its target), as the real queue does.
          issued = command(body.action, body.params, { targets: [{ kind: 'task', id: String(body.params.taskId) }] })
          return new Response(JSON.stringify(issued), { status: 202, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404 }) // feedback and the rest: nothing here
      }),
    )
    const blocked = task('T7', 'blocked', { tries: 1 })
    const view = render(TaskPanel, {
      props: {
        project: 'p',
        task: blocked,
        tasks: [blocked],
        catalogue: catalogue([spec('task.retry')]),
        onedit: () => {},
      },
    })
    await fireEvent.click(screen.getByTestId('task-command-press'))
    await vi.waitFor(() => expect(issued).not.toBeNull())
    // The task is ready again before the command says it is done: the Try again row goes away…
    const ready = { ...blocked, status: 'ready' as const }
    await view.rerender({
      project: 'p',
      task: ready,
      tasks: [ready],
      catalogue: catalogue([spec('task.retry')]),
      onedit: () => {},
    })
    expect(screen.queryByTestId('task-command-press')).toBeNull()
    // …and when the command reports, the panel still says what happened.
    commands.receive({
      ...(issued as unknown as Command),
      state: 'done',
      finishedAt: '2026-11-19T02:57:00.000Z',
      result: { outcome: 'ok', exitCode: 0, code: null, message: null, document: null, stderrTail: '', ms: 10 },
    })
    await vi.waitFor(() => expect(screen.getByTestId('task-happened').textContent).toMatch(/^Try again: done at /))
  })
})

describe('a running try while the supervisor looks stuck (issue task-page-calls-a-dead-try-running, board part)', () => {
  it('is not said to be running: the card says it shows no sign of life', async () => {
    const props = (stuck: boolean) => ({
      project: 'p',
      lanes: boardLanes(tasks, runOrder as never),
      catalogue: catalogue([]),
      selection: new Set<string>(),
      onselect: () => {},
      onopen: () => {},
      stuck,
    })
    const view = render(BoardView, { props: props(false) })
    const card = () => screen.getByText('Task T4').closest('[data-testid="task-card"]') as HTMLElement
    expect(card().textContent).toContain('try 2 running')
    await view.rerender(props(true))
    expect(within(card()).getByTestId('task-stuck').textContent).toBe('try 2: no sign of life')
    expect(card().textContent).not.toContain('running')
  })
})

describe('the list sorts by any column (WRK-3, lane R audit)', () => {
  it('sorts by the column whose header is pressed, then the other way on a second press, and says so', async () => {
    const rows = [
      task('T1', 'ready', { tries: 2, priority: 100 }),
      task('T2', 'failed', { tries: 5, priority: 50 }),
      task('T3', 'merged', { tries: 1, priority: 70 }),
    ]
    const cards = boardLanes(rows, null).flatMap((lane) => lane.cards)
    render(ListView, {
      props: { cards, selection: new Set<string>(), onselect: () => {}, onopen: () => {}, selected: null },
    })
    const order = () =>
      within(screen.getByTestId('work-table'))
        .getAllByRole('row')
        .slice(1)
        .map((row) => row.querySelector('.mono')?.textContent)
    const header = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) })
    await fireEvent.click(header('Tries'))
    expect(order()).toEqual(['T3', 'T1', 'T2'])
    expect(header('Tries').closest('th')?.getAttribute('aria-sort')).toBe('ascending')
    await fireEvent.click(header('Tries'))
    expect(order()).toEqual(['T2', 'T1', 'T3'])
    expect(header('Tries').closest('th')?.getAttribute('aria-sort')).toBe('descending')
    await fireEvent.click(header('Priority'))
    expect(order()).toEqual(['T2', 'T3', 'T1'])
  })
})

describe('what an agent will see, and when it saw it (WRK-7, lane R audit)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('says that a running try is told only through guidance, at its next step', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 404 })),
    )
    const running = task('T4', 'running', { running: { n: 2, startedAt: '2026-11-19T04:00:00.000Z' } })
    render(TaskPanel, {
      props: {
        project: 'p',
        task: running,
        tasks: [running],
        catalogue: catalogue([spec('task.hold')]),
        onedit: () => {},
      },
    })
    expect(screen.getByTestId('task-running-note').textContent?.replace(/\s+/g, ' ')).toMatch(
      /Try 2 is running now\. Ratchet edits, holds or withdraws a task only between tries; the worker on try 2 .* told at its next step/,
    )
  })

  it('after an edit, says when the next try took it up', async () => {
    const edited = command(
      'task.edit',
      { taskId: 'T9', title: 'New title' },
      {
        targets: [{ kind: 'task', id: 'T9' }],
        state: 'done',
        createdAt: '2026-11-19T04:00:00.000Z',
        finishedAt: '2026-11-19T04:00:05.000Z',
        result: { outcome: 'ok', exitCode: 0, code: null, message: null, document: null, stderrTail: '', ms: 5 },
      },
    )
    commands.receive(edited)
    const attempt = (n: number, startedAt: string) => ({
      n,
      tier: null,
      runner: null,
      startedAt,
      endedAt: null,
      ended: null,
      outcome: null,
      cause: null,
      commit: null,
      claimedDone: false,
      feedback: null,
      files: [],
      step: null,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              rev: 1,
              history: null,
              view: {
                task: { id: 'T9' },
                attempts: [attempt(1, '2026-11-19T03:00:00.000Z'), attempt(2, '2026-11-19T04:10:00.000Z')],
                questions: [],
              },
            }),
            { status: 200 },
          ),
      ),
    )
    const t = task('T9', 'running', { tries: 2, running: { n: 2, startedAt: '2026-11-19T04:10:00.000Z' } })
    render(TaskPanel, { props: { project: 'p', task: t, tasks: [t], catalogue: catalogue([]), onedit: () => {} } })
    expect(screen.getByTestId('task-happened').textContent).toMatch(/^Edit: done at /)
    await vi.waitFor(() =>
      expect(screen.getByTestId('task-took-up').textContent).toMatch(
        /^Then try 2 started at .*, with it in its brief\.$/,
      ),
    )
  })
})

describe('a try the operator guided is marked on the board and in the list (GDN-5)', () => {
  const guided = [
    task('T1', 'ready', { tries: 3, guidedTries: 1, latestOutcome: 'gate-fail' }),
    task('T2', 'running', { tries: 2, guidedTries: 1, running: { n: 2, startedAt: null, steered: true } }),
    task('T3', 'running', { tries: 1, guidedTries: 0, running: { n: 1, startedAt: null, steered: false } }),
    task('T4', 'merged', { tries: 2, guidedTries: 2, latestOutcome: 'accepted' }),
  ]

  it('the board card says "guided", and which tries, beside the tries it counts', () => {
    render(BoardView, {
      props: {
        project: 'p',
        lanes: boardLanes(guided, null),
        catalogue: catalogue([]),
        selection: new Set<string>(),
        onselect: () => {},
        onopen: () => {},
      },
    })
    const mark = (id: string) =>
      (screen.getByText(`Task ${id}`).closest('[data-testid="task-card"]') as HTMLElement).querySelector(
        '[data-testid="task-guided"]',
      )
    expect(mark('T1')?.textContent).toBe('guided')
    expect(mark('T1')?.getAttribute('title')).toBe('The operator guided 1 of its 3 tries.')
    // The running try is marked as soon as the server knows the worker read the message.
    expect(mark('T2')?.getAttribute('title')).toBe('The operator guided try 2, running now.')
    expect(mark('T3')).toBeNull()
    expect(mark('T4')?.textContent).toBe('2 guided')
    expect(mark('T4')?.getAttribute('title')).toBe('The operator guided all 2 of its tries.')
  })

  it('the list marks them in its Tries column', () => {
    const cards = boardLanes(guided, null).flatMap((lane) => lane.cards)
    render(ListView, {
      props: { cards, selection: new Set<string>(), onselect: () => {}, onopen: () => {}, selected: null },
    })
    const tries = (id: string) =>
      within(screen.getByTestId('work-table'))
        .getAllByRole('row')
        .find((row) => row.querySelector('.mono')?.textContent === id)
        ?.querySelector('[data-testid="row-guided"]')
    expect(tries('T1')?.textContent).toBe('guided')
    expect(tries('T2')?.getAttribute('title')).toBe('The operator guided try 2, running now.')
    expect(tries('T3')).toBeNull()
    expect(tries('T4')?.textContent).toBe('2 guided')
  })
})
