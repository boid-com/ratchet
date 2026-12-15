/**
 * GDN-5 while it matters (follow-up FU2, lane D item 2): a running try says "guided" as soon as its runner has
 * given the worker a message, not only when Ratchet collects the run. The real vendored Ratchet, a stand-in for
 * Claude Code that keeps working 15 s after a hook hands it the message, and the two indexes the pages read over
 * the sandbox: the live index (the try's flag: the board, the list, the map, the try ladder) and the run index
 * (the run's flag: the Agents tree, the transcript header, the palette).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLiveProject } from '../src/live/project.ts'
import { RunIndex } from '../src/runs/index.ts'
import { createSandbox, type Sandbox, until } from './helpers/sandbox.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function rig() {
  const sandbox = createSandbox({ worker: 'claude', workerLingerSeconds: 15 })
  cleanups.push(() => sandbox.dispose())
  const live = await openLiveProject(
    {
      id: sandbox.project.id,
      name: 'sandbox',
      repo: sandbox.repo,
      stateDir: sandbox.stateDir,
      workRoot: join(sandbox.dir, 'work'),
      mode: 'operate',
      ratchet: { cli: null, schedule: null },
      scheduleUnit: null,
      addedAt: '2026-11-19T00:00:00.000Z',
    },
    { extraRoots: [join(sandbox.dir, 'work')], debounceMs: 20 },
  )
  cleanups.push(() => live.close())
  const added = sandbox.ratchet([
    'task',
    'add',
    '--id',
    'B',
    '--title',
    'B',
    '--goal',
    'make B',
    '--check',
    'sh test/check.sh B',
  ])
  if (added.code !== 0) throw new Error(added.stderr)
  const runs = new RunIndex(live.context.files, { id: sandbox.project.id, stateDir: sandbox.stateDir })
  return { sandbox, index: live.index, runs }
}

/** Whether the worker run of try 1 of task B says guided, as the runs route would answer now. */
async function runGuided(runs: RunIndex): Promise<boolean | undefined> {
  return (await runs.refresh()).runs.find((run) => run.id === 'B.a1.worker')?.steered
}

/** Wait until `probe` answers true (an async `until`). */
async function eventually(probe: () => Promise<boolean | undefined>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/** The inbox of the worker running task `taskId`, once its runner has made it. */
async function inboxOf(sandbox: Sandbox, taskId: string): Promise<string> {
  return until(
    () => {
      const file = join(sandbox.stateDir, 'activity.json')
      if (!existsSync(file)) return null
      const { activities = [] } = JSON.parse(readFileSync(file, 'utf8')) as {
        activities?: Array<{ kind?: string; taskId?: string; io?: string }>
      }
      const io = activities.find((entry) => entry.kind === 'worker' && entry.taskId === taskId)?.io
      return io !== undefined && existsSync(join(io, 'inbox')) ? join(io, 'inbox') : null
    },
    'the worker to start',
    30_000,
  )
}

describe('a running try says "guided" as soon as a message is delivered (GDN-5)', () => {
  it('guided from the runner’s receipt, while Ratchet has journaled nothing, and still so once the run is collected', async () => {
    const { sandbox, index, runs } = await rig()
    const tick = sandbox.tick()
    cleanups.push(() => tick.done)
    await inboxOf(sandbox, 'B')
    const running = () => index.task('B')?.attempts.find((attempt) => attempt.running) ?? null
    const summary = () => index.view().tasks.find((task) => task.id === 'B')
    expect(running()).toMatchObject({ n: 1, steered: false })
    expect(summary()?.guidedTries).toBe(0)
    await eventually(async () => (await runGuided(runs)) === false, 'the worker run, not guided')

    // The operator's own `ratchet task tell`, not the interface's: the mark is Ratchet's facts, not our records.
    const told = sandbox.ratchet(['task', 'tell', 'B', 'Write the file in one go.'])
    expect(told.code, told.stderr).toBe(0)
    await until(() => running()?.steered === true, 'the running try to say guided', 10_000)
    expect(summary()?.guidedTries).toBe(1)
    await eventually(() => runGuided(runs), 'the running worker run to say guided')
    expect(sandbox.journal().filter((event) => event.type === 'guidance.delivered')).toEqual([])
    expect(running()?.running).toBe(true)
    expect((await runs.refresh()).runs.find((run) => run.id === 'B.a1.worker')?.status).toBe('running')

    await tick.done
    await until(
      () => index.task('B')?.attempts.find((attempt) => attempt.n === 1 && !attempt.running),
      'the try to end',
    )
    // Ratchet's record takes over: the same try, guided.
    await until(() => index.task('B')?.attempts.find((attempt) => attempt.n === 1)?.steered === true, 'the record')
    expect(summary()?.guidedTries).toBe(1)
    expect(await runGuided(runs)).toBe(true)
  }, 90_000)

  it('a receipt for a message Ratchet never wrote to the inbox does not make the try guided', async () => {
    const { sandbox, index, runs } = await rig()
    const tick = sandbox.tick()
    cleanups.push(() => tick.done)
    const inbox = await inboxOf(sandbox, 'B')
    // The worker owns its inbox: a receipt it writes itself is not one of the task's messages.
    writeFileSync(join(inbox, 'G7.delivered'), JSON.stringify({ id: 'G7', deliveredAt: new Date().toISOString() }))
    const running = () => index.task('B')?.attempts.find((attempt) => attempt.running) ?? null
    // Several reconcile passes (1.5 s each) see the file and pass it over.
    await new Promise((resolve) => setTimeout(resolve, 4000))
    expect(running()).toMatchObject({ n: 1, steered: false })
    expect(index.view().tasks.find((task) => task.id === 'B')?.guidedTries).toBe(0)
    await eventually(async () => (await runGuided(runs)) === false, 'the worker run, not guided')
    // The stand-in gives up waiting for a message after 60 s; stop the cycle sooner.
    expect(sandbox.ratchet(['halt', 'test over']).code).toBe(0)
    await tick.done
  }, 120_000)
})
