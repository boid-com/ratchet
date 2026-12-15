import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import {
  NOBODY_TOLD_WORDS,
  type ProjectView,
  type RemedyStep,
  type RunState,
  type TaskSummary,
} from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import type { Sandbox } from '../../../tools/sandbox/index.ts'
import { git, RATCHET_BIN, runCli } from '../../../tools/sandbox/ratchet.ts'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { stopsOf } from '../src/history/summary.ts'
import { openLiveProject } from '../src/live/project.ts'
import { releaseCapabilities } from '../src/ratchet/capabilities.ts'
import { projectRecord } from './support/live-server.ts'

const sandbox = useSandboxes()
const INTEGRATION = 'refs/heads/ratchet/integration'

/** The vendored Ratchet the sandboxes run, as the registry would name it for their projects. */
const RELEASE = releaseCapabilities(RATCHET_BIN) ?? []
/** The project's own Ratchet line: the sandbox's state directory is the repository's default. */
const lineOf = (s: Sandbox) => ['node', RATCHET_BIN, '--repo', s.repo]

/**
 * The view a live project derives for a real Ratchet run, read fresh from its records (`laterMs` on). `raw`: the
 * remedies exactly as the server gives them; otherwise with the project's line written back as `ratchet`, so that
 * expectations read as Ratchet's words.
 */
async function viewOf(s: Sandbox, laterMs = 0, { raw = false } = {}): Promise<ProjectView> {
  const project = { ...projectRecord(s.repo, s.stateDir), ratchet: { cli: RATCHET_BIN, schedule: null } }
  const live = await openLiveProject(project, { idleAfterMs: 0, now: () => new Date(Date.now() + laterMs) })
  try {
    await live.index.refresh('reconcile')
    const view = live.index.view()
    return raw ? view : bareView(view, lineOf(s))
  } finally {
    live.close()
  }
}

function bare(steps: readonly RemedyStep[], line: readonly string[]): RemedyStep[] {
  return steps.map((step) =>
    step.command !== null && line.every((arg, i) => step.command?.[i] === arg)
      ? { ...step, command: ['ratchet', ...step.command.slice(line.length)] }
      : step,
  )
}
function bareView(view: ProjectView, line: readonly string[]): ProjectView {
  return {
    ...view,
    runState: {
      ...view.runState,
      standing: view.runState.standing?.map((entry) => ({ ...entry, remedy: bare(entry.remedy, line) })),
      foreign: view.runState.foreign?.map((work) => ({ ...work, remedy: bare(work.remedy, line) })),
    },
    tasks: view.tasks.map((task) =>
      task.held == null ? task : { ...task, held: { ...task.held, remedy: bare(task.held.remedy, line) } },
    ),
  }
}

/**
 * Run remedy steps exactly as the server gives them (RS-CMD: the line must run as given), in the sandbox's
 * environment; none may refuse. A step that is no command (words only) is skipped; `diff` exits 1 on a difference.
 */
function runAsGiven(s: Sandbox, steps: readonly RemedyStep[]): void {
  for (const step of steps) {
    if (step.command === null) continue
    const [program = '', ...args] = step.command
    const result = spawnSync(program, args, { env: s.env, encoding: 'utf8', timeout: 120_000 })
    const ok = result.status === 0 || (program === 'diff' && result.status === 1)
    expect(ok, `${step.command.join(' ')}: ${result.stdout}${result.stderr}`).toBe(true)
  }
}

/** RS-1: the standing, with the run state it extends. */
async function standingOf(s: Sandbox, laterMs = 0): Promise<RunState> {
  return (await viewOf(s, laterMs)).runState
}

async function taskOf(s: Sandbox, id: string): Promise<TaskSummary> {
  const task = (await viewOf(s)).tasks.find((entry) => entry.id === id)
  if (task === undefined) throw new Error(`no task ${id} in the view`)
  return task
}

/** One cycle as Ratchet runs it, at a wall time of our choosing (its `RATCHET_FAKE_NOW`); halted ticks exit non-zero. */
function tickAt(s: Sandbox, at: Date) {
  return runCli(s.repo, ['tick', '--json'], {
    env: { ...s.env, RATCHET_FAKE_NOW: at.toISOString() },
    timeoutMs: 120_000,
  })
}

/** A commit put on the integration branch by hand, as a running project's operator did on 17 November. */
function moveIntegrationByHand(s: Sandbox): { from: string; to: string } {
  const from = git(s.repo, ['rev-parse', INTEGRATION], s.env).trim()
  const tree = git(s.repo, ['rev-parse', `${from}^{tree}`], s.env).trim()
  const to = git(s.repo, ['commit-tree', tree, '-p', from, '-m', 'by hand'], s.env).trim()
  git(s.repo, ['update-ref', INTEGRATION, to], s.env)
  return { from, to }
}

const MINUTE = 60_000

describe('RS-1 S1: a halt that lasts, on a real Ratchet', () => {
  it('a branch moved by hand: stopped since the halt, why with its records, what ends it, a person must act', async () => {
    const s = await sandbox({ config: { notify: { haltRepeatMinutes: 30 } } })
    await s.addTask('add')
    await s.tickToEnd()
    expect((await standingOf(s)).standing).toEqual([])

    const { from, to } = moveIntegrationByHand(s)
    const start = new Date()
    tickAt(s, start)
    const halt = s.journal().find((event) => event.type === 'halt')
    expect(halt).toBeDefined()
    // Since when: Ratchet's own record of the halt, the time `halt.reported` repeats.
    const haltedAt = s.readState<{ halted: { at: string } }>('state.json').halted.at

    let run = await standingOf(s)
    expect(run.moving).toBe(false)
    expect(run.state).toBe('stopped')
    const [first] = run.standing ?? []
    expect(first).toMatchObject({
      kind: 'halted',
      since: haltedAt,
      cause: { code: 'outside-edit', detail: `integrity: ${INTEGRATION}` },
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    })
    expect(first?.cause.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'event', id: String(halt?.seq), label: 'halt' }),
        expect.objectContaining({ kind: 'event', label: 'integrity.violation' }),
        expect.objectContaining({ kind: 'ref', id: INTEGRATION, label: `is ${to}, expected ${from}` }),
        expect.objectContaining({ kind: 'question', label: 'integrity' }),
      ]),
    )
    // The branch back where Ratchet sealed it, the run let go on, then the commit through the same checks
    // (`integration adopt` refuses while the halt stands): with FL-19 by `ratchet restore`, before it by hand.
    const keep = `outside/moved-${haltedAt.slice(0, 19).replace(/[:T]/g, '-')}`
    expect(first?.remedy).toEqual([
      ...(RELEASE.includes('records.restore-command')
        ? [{ action: 'restore', command: ['ratchet', 'restore'], targets: [INTEGRATION], note: 'restore-may-leave' }]
        : [
            {
              action: 'keep-commits',
              command: ['git', '-C', s.repo, 'branch', keep, 'ratchet/integration'],
              targets: ['ratchet/integration'],
            },
            {
              action: 'restore-branch',
              command: ['git', '-C', s.repo, 'update-ref', INTEGRATION, from],
              targets: ['ratchet/integration'],
            },
          ]),
      { action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] },
      { action: 'integration-adopt', command: ['ratchet', 'integration', 'adopt', to], targets: [to] },
    ])

    // FL-17's form: the first halted cycle says so, the next ones within the period write nothing, then one
    // `halt.reported` a period later.
    tickAt(s, new Date(start.getTime() + MINUTE))
    tickAt(s, new Date(start.getTime() + 2 * MINUTE))
    tickAt(s, new Date(start.getTime() + 32 * MINUTE))
    const reported = s.journal().filter((event) => event.type === 'halt.reported')
    expect(reported).toHaveLength(1)
    run = await standingOf(s)
    expect(run.standing).toHaveLength(1)
    expect(run.standing?.[0]).toMatchObject({
      kind: 'halted',
      since: haltedAt,
      said: { times: 1, lastAt: reported[0]?.ts, skippedCycles: 1 },
    })

    // The remedy, run exactly as the server gives it, ends it, and the commit made by hand is on the branch.
    runAsGiven(s, (await viewOf(s, 0, { raw: true })).runState.standing?.[0]?.remedy ?? [])
    run = await standingOf(s)
    expect(run.standing).toEqual([])
    expect(run.moving).toBe(true)
    expect(git(s.repo, ['merge-base', '--is-ancestor', to, INTEGRATION], s.env)).toBe('')
    await s.tickToEnd()
    expect((await standingOf(s)).standing).toEqual([])
  }, 180_000)

  it('release da327fb’s form: every halted cycle skipped and none reported is still one standing, with its count', async () => {
    // `notify.haltRepeatMinutes: 0` makes the vendored Ratchet journal a halt as that release did: a
    // `tick.start` and a `tick.skipped { reason: "halt" }` per cycle, no `halt.reported`.
    const s = await sandbox({ config: { notify: { haltRepeatMinutes: 0 } } })
    await s.addTask('add')
    expect(s.ratchet(['halt', 'looking at the branch']).code).toBe(0)
    const start = new Date()
    for (let n = 0; n < 4; n++) tickAt(s, new Date(start.getTime() + n * MINUTE))
    expect(s.journal().filter((event) => event.type === 'tick.skipped')).toHaveLength(4)
    expect(s.journal().some((event) => event.type === 'halt.reported')).toBe(false)

    const run = await standingOf(s)
    expect(run.standing).toEqual([
      expect.objectContaining({
        kind: 'halted',
        cause: expect.objectContaining({ code: 'person', detail: 'looking at the branch' }),
        remedy: [{ action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] }],
        actor: { who: 'person', at: null },
        said: { times: 0, lastAt: null, skippedCycles: 4 },
      }),
    ])
    // History reads the same journal as one stretch, not four lines.
    const journal = s.journal()
    const stops = stopsOf(journal, Date.parse(journal[0]?.ts ?? ''), start.getTime() + 4 * MINUTE)
    expect(stops).toEqual([
      expect.objectContaining({ kind: 'halted', to: null, cause: 'person', skippedCycles: 4, reported: 0 }),
    ])
  }, 120_000)
})

describe('RS-1: the stops the run state knew, with who must act', () => {
  it('paused: a person resumes it; no cycles coming: a person starts the schedule; a halt reads first', async () => {
    const s = await sandbox()
    await s.addTask('add')
    expect(s.ratchet(['pause']).code).toBe(0)
    let run = await standingOf(s)
    expect(run.moving).toBe(false)
    expect(run.standing).toEqual([
      expect.objectContaining({
        kind: 'paused',
        cause: expect.objectContaining({ code: 'person' }),
        remedy: [{ action: 'resume', command: ['ratchet', 'resume'], targets: [] }],
        actor: { who: 'person', at: null },
      }),
    ])
    expect(s.ratchet(['halt', 'two stops at once']).code).toBe(0)
    expect((await standingOf(s)).standing?.map((entry) => entry.kind)).toEqual(['halted', 'paused'])

    expect(s.ratchet(['unhalt']).code).toBe(0)
    expect(s.ratchet(['resume']).code).toBe(0)
    await s.tickToEnd()
    expect((await standingOf(s)).standing).toEqual([])
    // Eleven minutes without a cycle, and no timer known: the schedule has stopped and a person starts it.
    run = await standingOf(s, 11 * MINUTE)
    expect(run.state).toBe('not-scheduled')
    expect(run.standing).toEqual([
      expect.objectContaining({
        kind: 'not-scheduled',
        cause: expect.objectContaining({ code: 'no-cycles' }),
        remedy: [{ action: 'start-schedule', command: ['ratchet', 'timer', 'install'], targets: [] }],
        actor: { who: 'person', at: null },
      }),
    ])
  }, 120_000)
})

describe('RS-1: a hold says who must act, and its remedy ends it', () => {
  it('the branch with the finished work checked out by hand: a person switches that checkout away', async () => {
    const s = await sandbox()
    await s.addTask('add')
    await s.tickToEnd()
    const checkout = join(s.root, 'by-hand')
    git(s.repo, ['worktree', 'add', '-q', checkout, 'ratchet/integration'], s.env)
    // Holds are weighed when there is work to start.
    await s.addTask('mul')
    await s.tickToEnd()
    expect(s.task('mul').status).toBe('ready')

    let run = await standingOf(s)
    expect(run.moving).toBe(false)
    const held = run.standing?.find((entry) => entry.kind === 'held')
    expect(held).toMatchObject({
      cause: { code: 'integration-checked-out' },
      remedy: [
        { action: 'remove-checkout', command: ['git', '-C', checkout, 'switch', '--detach'], targets: [checkout] },
      ],
      actor: { who: 'person', at: null },
    })
    runAsGiven(s, held?.remedy ?? [])
    await s.tickToEnd()
    run = await standingOf(s)
    expect(run.standing).toEqual([])
    expect(s.task('mul').status).toBe('accepted')
  }, 120_000)
})

describe('RS-1 S9: commands queued for the cycle', () => {
  it('a command given while a cycle works waits in the queue, by whom and since when, until the cycle applies it', async () => {
    const s = await sandbox({
      worker: 'solve-slowly',
      stepMs: 100,
      config: { commands: { inbox: 'on' }, monitor: { killGraceSeconds: 30 } },
    })
    await s.addTask('add', { steps: 40 })
    await s.addTask('mul', { override: { deps: ['add'] } })
    const tick = s.tick()
    await s.until((journal) => journal.find((event) => event.type === 'attempt.start'))
    const given = s.ratchet(['--no-wait', '--by', 'owner', 'task', 'hold', 'mul', 'after the review'])
    expect(given.code, given.stderr).toBe(0)
    const queuedAt = s.journal().find((event) => event.type === 'command.queued')

    expect((await standingOf(s)).queued).toEqual([
      {
        request: queuedAt?.request,
        command: 'task hold',
        args: ['mul', 'after the review'],
        by: 'owner',
        since: expect.any(String),
        state: 'queued',
        reason: null,
      },
    ])
    await tick.done
    expect(s.journal().some((event) => event.type === 'command.applied')).toBe(true)
    expect((await standingOf(s)).queued).toEqual([])
  }, 120_000)
})

describe('RS-1 S2: a stall', () => {
  /** Two ready tasks that cannot start: the one they need is held by a person. Nothing moves; cycles come. */
  async function stuckBehindAHold(stallMinutes: number) {
    const s = await sandbox({ config: { notify: { stallMinutes } } })
    await s.addTask('add')
    await s.addTask('mul', { override: { deps: ['add'] } })
    await s.addTask('sum', { override: { deps: ['add'] } })
    expect(s.ratchet(['task', 'hold', 'add', 'not yet']).code).toBe(0)
    return s
  }

  it('Ratchet says so (notify.stallMinutes): stalled since nothing moved, how many are ready; a person must look', async () => {
    const s = await stuckBehindAHold(5)
    const start = new Date()
    tickAt(s, start)
    tickAt(s, new Date(start.getTime() + 6 * MINUTE))
    const said = s.journal().find((event) => event.type === 'run.stalled')
    expect(said).toMatchObject({ ready: 2 })
    const run = await standingOf(s)
    expect(run.moving).toBe(false)
    expect(run.standing).toEqual([
      {
        kind: 'stalled',
        since: said?.since,
        cause: expect.objectContaining({
          code: 'stall',
          // The likeliest cause: the two ready tasks wait for one a person holds.
          records: [
            expect.objectContaining({ kind: 'event', id: String(said?.seq), label: 'run.stalled' }),
            { kind: 'task', id: 'mul', label: 'ready', at: null },
            { kind: 'task', id: 'sum', label: 'ready', at: null },
            { kind: 'task', id: 'add', label: 'human-hold', at: null },
          ],
        }),
        remedy: [{ action: 'find-stall', command: ['ratchet', 'status'], targets: [] }],
        actor: { who: 'person', at: null },
        said: { times: 1, lastAt: said?.ts, skippedCycles: 0 },
      },
    ])
  }, 120_000)

  it('without notify.stallMinutes, the interface’s own facts: work in line and no worker for ten minutes while cycles come', async () => {
    const s = await stuckBehindAHold(0)
    let offset = 0
    const live = await openLiveProject(projectRecord(s.repo, s.stateDir), {
      idleAfterMs: 0,
      now: () => new Date(Date.now() + offset),
    })
    try {
      const start = new Date()
      tickAt(s, start)
      await live.index.refresh('reconcile')
      expect(live.index.view().runState.standing).toEqual([])
      offset = 11 * MINUTE
      tickAt(s, new Date(start.getTime() + offset))
      await live.index.refresh('reconcile')
      expect(s.journal().some((event) => event.type === 'run.stalled')).toBe(false)
      expect(live.index.view().runState.standing).toEqual([
        expect.objectContaining({
          kind: 'stalled',
          cause: expect.objectContaining({
            code: 'stall',
            records: expect.arrayContaining([{ kind: 'task', id: 'add', label: 'human-hold', at: null }]),
          }),
        }),
      ])
    } finally {
      live.close()
    }
  }, 120_000)
})

describe('RS-1 S4: a goal claim', () => {
  it('the planner proposed nothing and the owner is asked: planning waits for the answer; the run still moves', async () => {
    const s = await sandbox({
      planner: ['empty'],
      config: {
        plan: { auto: true, autoWhenEmpty: true, approval: 'contract-gate' },
        goalClaims: { mode: 'check' },
      },
    })
    for (let i = 0; i < 3 && !s.journal().some((event) => event.type === 'plan.claim'); i++) tickAt(s, new Date())
    const claim = s.journal().find((event) => event.type === 'plan.claim')
    expect(claim).toMatchObject({ decision: 'asked' })
    const asked = s.escalations().find((question) => question.kind === 'goal-claim')
    const run = await standingOf(s)
    expect(run.standing?.find((entry) => entry.kind === 'goal-claimed')).toMatchObject({
      since: claim?.ts,
      cause: {
        code: 'goal-claim',
        records: expect.arrayContaining([
          expect.objectContaining({ kind: 'event', id: String(claim?.seq), label: 'plan.claim' }),
          expect.objectContaining({ kind: 'question', id: asked?.id, label: 'goal-claim' }),
        ]),
      },
      remedy: [
        { action: 'answer', command: ['ratchet', 'decide', asked?.id, '<what is missing>'], targets: [asked?.id] },
        { action: 'pause', command: ['ratchet', 'pause'], targets: [] },
      ],
      actor: { who: 'person', at: null },
    })
    expect(run.moving).toBe(true)
  }, 120_000)
})

describe('RS-1 S7: work no task made, kept aside on its branch', () => {
  it('a hand commit on the branch put back (onOutsideEdit "restore"): kept on ratchet/foreign/…, brought back by adopt', async () => {
    const s = await sandbox({ config: { limits: { onOutsideEdit: 'restore' } } })
    await s.addTask('add')
    await s.tickToEnd()
    const { to } = moveIntegrationByHand(s)
    await s.addTask('mul')
    await s.tickToEnd()
    const restored = s.journal().find((event) => event.type === 'integration.restored')
    expect(restored).toMatchObject({ from: to })

    let run = await standingOf(s)
    expect(run.standing?.some((entry) => entry.kind === 'halted')).toBe(false)
    expect(run.foreign).toEqual([
      {
        ref: restored?.kept,
        commit: to,
        // The journal does not describe it; the server asks git (read-only).
        subject: 'by hand',
        author: expect.any(String),
        at: restored?.ts,
        how: 'restored',
        adoptedAt: null,
        remedy: RELEASE.includes('integration.discard')
          ? [
              { action: 'integration-adopt', command: ['ratchet', 'integration', 'adopt', to], targets: [to] },
              {
                action: 'integration-discard',
                command: ['ratchet', 'integration', 'discard', String(restored?.kept).replace('refs/heads/', '')],
                targets: [restored?.kept],
              },
            ]
          : [
              {
                action: 'integration-adopt',
                command: ['ratchet', 'integration', 'adopt', to],
                targets: [to],
                note: 'no-discard-command',
              },
            ],
        question: null,
        state: 'waiting',
        waits: true,
      },
    ])
    // An adopt that does not bring it in leaves it waiting (lane R, RS40-M1): with the branch checked out by hand,
    // Ratchet answers "not adopted" and leaves the branch unchanged.
    const checkout = join(s.root, 'by-hand')
    git(s.repo, ['worktree', 'add', '-q', checkout, 'ratchet/integration'], s.env)
    expect(s.ratchet(['integration', 'adopt', to]).code).not.toBe(0)
    const tried = s.journal().filter((event) => event.type === 'human.action' && event.action === 'integration.adopt')
    expect(tried).toHaveLength(1)
    expect(['advanced', 'up-to-date']).not.toContain(tried[0]?.result)
    expect((await standingOf(s)).foreign?.[0]).toMatchObject({ state: 'waiting', waits: true })
    git(s.repo, ['worktree', 'remove', '--force', checkout], s.env)

    // Bring it in, the first way out (the other, where the release has it, says it is not wanted).
    const ways = (await viewOf(s, 0, { raw: true })).runState.foreign?.[0]?.remedy ?? []
    runAsGiven(
      s,
      ways.filter((step) => step.action === 'integration-adopt'),
    )
    run = await standingOf(s)
    expect(run.foreign?.[0]).toMatchObject({ adoptedAt: expect.any(String), remedy: [] })
  }, 120_000)

  it("FL-20: not wanted is said with the discard step, run as given: the work is dismissed, as Ratchet's status says", async () => {
    expect(RELEASE, 'the vendored Ratchet has FL-20').toContain('integration.discard')
    const s = await sandbox({ config: { limits: { onOutsideEdit: 'restore' } } })
    await s.addTask('add')
    await s.tickToEnd()
    const { to } = moveIntegrationByHand(s)
    await s.addTask('mul')
    await s.tickToEnd()
    const kept = s.journal().find((event) => event.type === 'integration.restored')?.kept as string
    const work = (await viewOf(s, 0, { raw: true })).runState.foreign?.[0]
    expect(work).toMatchObject({ how: 'restored', commit: to, state: 'waiting', waits: true })
    runAsGiven(
      s,
      (work?.remedy ?? []).filter((step) => step.action === 'integration-discard'),
    )
    expect(s.journal().find((event) => event.type === 'integration.discarded')).toMatchObject({ ref: kept, commit: to })
    expect((await standingOf(s)).foreign?.[0]).toMatchObject({ state: 'dismissed', waits: false, remedy: [] })
    // The server's reading agrees with Ratchet's own: status --json says dismissed too, and the branch stays.
    const status = s.json<{ foreign: { ref: string; state: string }[] }>(['status'])
    expect(status.foreign.find((entry) => entry.ref === kept)?.state).toBe('dismissed')
    expect(git(s.repo, ['rev-parse', kept], s.env).trim()).toBe(to)
  }, 120_000)
})

describe('RS-1 S8: accepted work waiting for the full suite', () => {
  it('counts what was integrated since the suite last passed, says when it falls due, and empties when it passes', async () => {
    const s = await sandbox({
      config: {
        project: {
          regression: { cmd: 'node test/suite.mjs', schedule: 'batched', batch: { minutes: 60, accepted: 3 } },
        },
      },
    })
    expect((await standingOf(s)).suiteWait).toMatchObject({ changes: 0 })
    const start = new Date()
    tickAt(s, start) // the first batched run measures the starting point
    await s.addTask('add')
    tickAt(s, new Date(start.getTime() + MINUTE))
    expect(s.task('add').status).toBe('accepted')
    const green = s.readState<{ batch: { at: string } }>('state.json').batch.at

    let wait = (await standingOf(s)).suiteWait
    expect(wait).toEqual({
      changes: 1,
      taskIds: ['add'],
      since: s.journal().find((event) => event.type === 'integrate.result')?.ts,
      running: false,
      due: false,
      dueAt: new Date(Date.parse(green) + 60 * MINUTE).toISOString(),
    })
    tickAt(s, new Date(start.getTime() + 62 * MINUTE))
    expect(s.journal().filter((event) => event.type === 'batch.result' && event.result === 'pass')).toHaveLength(2)
    wait = (await standingOf(s, 62 * MINUTE)).suiteWait
    expect(wait).toMatchObject({ changes: 0, taskIds: [], since: null })
  }, 120_000)

  it('is null when the suite runs on every try', async () => {
    const s = await sandbox()
    expect((await standingOf(s)).suiteWait).toBeNull()
  }, 60_000)
})

describe('RS-1 S5, S6: one task held while the rest of the run goes on', () => {
  it('S5: a check that names a test file existing nowhere holds that task, with the contract command', async () => {
    const s = await sandbox()
    await s.addTask('add', { override: { check: 'node test/nowhere.check.mjs' } })
    await s.addTask('mul')
    await s.tickToEnd()
    expect(s.task('add')).toMatchObject({ status: 'blocked', statusReason: 'check-missing' })
    const run = await standingOf(s)
    const add = await taskOf(s, 'add')
    expect(add.held).toEqual({
      reason: 'check-missing',
      since: expect.any(String),
      detail: 'test/nowhere.check.mjs',
      question: expect.stringMatching(/^E\d+$/),
      remedy: [
        {
          action: 'task-contract',
          command: ['ratchet', 'task', 'contract', 'add', '--contract-ref', '<commit>'],
          targets: ['test/nowhere.check.mjs'],
        },
      ],
      actor: { who: 'person', at: null },
    })
    // The rest of the run goes on: no whole-run standing, and the other task was done.
    expect(run.standing?.filter((entry) => entry.kind !== 'not-scheduled')).toEqual([])
    expect(s.task('mul').status).toBe('accepted')
    expect((await taskOf(s, 'mul')).held).toBeNull()
  }, 120_000)

  it('S6: a task whose try the supervisor died in three cycles in a row is held, with what ends it', async () => {
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 200, config: { limits: { onCrashLoop: 'hold-task' } } })
    await s.addTask('add', { steps: 100 })
    for (let n = 1; n <= 3; n++) {
      const tick = s.tick()
      await s.until((journal) => journal.filter((event) => event.type === 'attempt.start').length >= n)
      tick.child.kill('SIGKILL')
      await tick.done.catch(() => {})
    }
    await s.tickToEnd().catch(() => {})
    expect(s.task('add')).toMatchObject({ status: 'blocked', statusReason: 'crash-loop' })
    const add = await taskOf(s, 'add')
    expect(add.held).toMatchObject({
      reason: 'crash-loop',
      detail: '3 crashes',
      remedy: [
        { action: 'find-crash', command: null, targets: [] },
        { action: 'task-retry', command: ['ratchet', 'task', 'retry', 'add'], targets: [] },
      ],
    })
    expect((await standingOf(s)).standing?.some((entry) => entry.kind === 'halted')).toBe(false)
  }, 180_000)
})

describe('RS-1 S10: whether anybody is told', () => {
  it('no notification set: a stop tells nobody; one set: when it last went out', async () => {
    const quiet = await sandbox()
    expect((await standingOf(quiet)).told).toEqual({
      configured: false,
      haltRepeatMinutes: 30,
      stallMinutes: 0,
      last: null,
    })
    expect(NOBODY_TOLD_WORDS).toBe('Ratchet itself tells nobody when this run stops.')

    // A person's own halt tells nobody at once; the reminder a period later does.
    const told = await sandbox({ config: { notify: { cmd: 'true', stallMinutes: 20 } } })
    await told.addTask('add')
    expect(told.ratchet(['halt', 'for the test']).code).toBe(0)
    const start = new Date()
    tickAt(told, start)
    tickAt(told, new Date(start.getTime() + 31 * MINUTE))
    const notified = told.journal().filter((event) => event.type === 'notify')
    expect(notified.length).toBeGreaterThan(0)
    const last = notified.at(-1)
    expect((await standingOf(told)).told).toEqual({
      configured: true,
      haltRepeatMinutes: 30,
      stallMinutes: 20,
      last: { at: last?.ts, event: last?.event, state: last?.state },
    })
  }, 120_000)
})
