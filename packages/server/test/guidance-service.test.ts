/**
 * WP D6.2 and D6.3: a message's life, followed from the command's answer and Ratchet's journal only, with
 * the real vendored Ratchet, a real cycle and lane A's live index over the sandbox (no file of ours is
 * read for it). D6.3's prompt contents are Ratchet's own tests (`test/unit/guidance.test.mjs`, 11.6); here
 * the planner and manager routes and the record a message ran with.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Guidance, Project } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandsService } from '../src/commands/service.ts'
import { GuidanceService } from '../src/guidance/service.ts'
import { openLiveProject } from '../src/live/project.ts'
import { createRatchetCli, vendoredEntry } from '../src/ratchet/cli.ts'
import { createSandbox, type Sandbox, type SandboxOptions, until } from './helpers/sandbox.ts'

const cli = createRatchetCli({ entry: vendoredEntry() })
const cleanups: Array<() => unknown> = []
// A cleanup waits for its sandbox's cycle to end: a scripted worker may still work up to 30 s after a message.
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}, 60_000)

interface Rig {
  sandbox: Sandbox
  db: DatabaseSync
  live: Awaited<ReturnType<typeof openLiveProject>>
  guidance: GuidanceService
  commands: CommandsService
  /** The row as the service keeps it now. */
  row(id: string): Guidance
}

async function rig(options: SandboxOptions = {}): Promise<Rig> {
  const sandbox = createSandbox(options)
  cleanups.push(() => sandbox.dispose())
  const record: Project = {
    id: sandbox.project.id,
    name: 'sandbox',
    repo: sandbox.repo,
    stateDir: sandbox.stateDir,
    workRoot: join(sandbox.dir, 'work'),
    mode: 'operate',
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: '2026-11-19T00:00:00.000Z',
  }
  const live = await openLiveProject(record, { extraRoots: [join(sandbox.dir, 'work')], debounceMs: 20 })
  cleanups.push(() => live.close())
  const db = new DatabaseSync(join(sandbox.dir, 'ui.sqlite'))
  const commands = new CommandsService({
    db,
    projects: (id) => (id === sandbox.project.id ? sandbox.project : null),
    cli: () => cli,
    dataDir: join(sandbox.dir, 'data'),
    lockWaitSeconds: 5,
  })
  cleanups.push(() => commands.stop())
  const guidance = new GuidanceService({
    db,
    commands,
    project: (id) => (id === sandbox.project.id ? live.context : null),
  })
  guidance.start([live.context])
  cleanups.push(() => guidance.stop())
  const row = (id: string) => guidance.list(sandbox.project.id).find((g) => g.id === id) as Guidance
  return { sandbox, db, live, guidance, commands, row }
}

function addTask(sandbox: Sandbox, id: string): void {
  const added = sandbox.ratchet([
    'task',
    'add',
    '--id',
    id,
    '--title',
    id,
    '--goal',
    `make ${id}`,
    '--check',
    `sh test/check.sh ${id}`,
  ])
  if (added.code !== 0) throw new Error(added.stderr)
}

const author = 'ui:owner'

describe('guidance service (WP D6)', () => {
  it('D6.2 a waiting task: queued, then stored, then in the brief of try 1, from the command and the journal alone', async () => {
    const r = await rig()
    addTask(r.sandbox, 'A')
    const p = r.sandbox.project.id
    const check = await r.guidance.check(
      p,
      { target: { kind: 'task', taskId: 'A' }, text: 'Use the helper in src/lib.mjs.' },
      author,
    )
    expect(check).toMatchObject({ id: '', state: 'queued', live: false, lint: { refused: [] } })
    expect(r.guidance.list(p)).toEqual([])

    const sent = await r.guidance.send(
      p,
      { target: { kind: 'task', taskId: 'A' }, text: 'Use the helper in src/lib.mjs.', feedbackId: 'F1' },
      author,
    )
    expect(sent).toMatchObject({ state: 'queued', author, feedbackId: 'F1', target: { kind: 'task', taskId: 'A' } })
    await until(() => r.row(sent.id).state === 'pending', 'Ratchet to store the message')
    expect(r.row(sent.id)).toMatchObject({ ratchetId: 'G1', live: false })

    const tick = r.sandbox.tick()
    await tick.done
    await until(() => r.row(sent.id).state === 'briefed', 'the journal to say the message is in a brief', 30_000)
    expect(r.row(sent.id)).toMatchObject({ attempt: 1, deliveredAt: null })
    const brief = readFileSync(join(r.sandbox.stateDir, 'evidence', 'A', '1', 'brief.md'), 'utf8')
    expect(brief).toContain('Use the helper in src/lib.mjs.')
    expect(r.guidance.list(p, { kind: 'task', taskId: 'A' }).map((g) => g.id)).toEqual([sent.id])
  }, 60_000)

  it('D6.2 a running Claude Code worker: the message is live and delivered at its next tool call', async () => {
    const r = await rig({ worker: 'claude' })
    addTask(r.sandbox, 'B')
    const p = r.sandbox.project.id
    const tick = r.sandbox.tick()
    cleanups.push(() => tick.done)
    // The check says a running worker can read it now once the live index shows the worker's activity.
    const deadline = Date.now() + 30_000
    const probe = { target: { kind: 'task' as const, taskId: 'B' }, text: 'probe' }
    while (!(await r.guidance.check(p, probe, author)).live) {
      if (Date.now() > deadline) throw new Error('the worker did not become reachable')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const sent = await r.guidance.send(
      p,
      { target: { kind: 'task', taskId: 'B' }, text: 'Write the file in one go.' },
      author,
    )
    await until(() => r.row(sent.id).state === 'delivered', 'the message to reach the worker', 30_000).catch(
      (error: Error) => {
        // Say where it stopped: the message as the service has it and what Ratchet recorded.
        const told = r.sandbox.journal().filter((e) => e.type === 'task.told' || e.type.startsWith('guidance.'))
        const row = r.row(sent.id)
        throw new Error(
          `${error.message}; the message is ${row.state} (live ${row.live}); Ratchet: ${JSON.stringify(told)}`,
        )
      },
    )
    const delivered = r.row(sent.id)
    expect(delivered).toMatchObject({ ratchetId: 'G1', live: true, attempt: 1 })
    expect(Date.parse(delivered.deliveredAt ?? '')).toBeGreaterThan(Date.parse(delivered.createdAt) - 1000)
    await tick.done
    // Ratchet's evidence of what the worker was given, and after which of its tool calls (AGT-6: Claude Code
    // writes no trace of a hook's context into its stream, so this is where a transcript can show it).
    const steer = readFileSync(join(r.sandbox.stateDir, 'evidence', 'B', '1', 'steer.jsonl'), 'utf8')
    expect(JSON.parse(steer.trim().split('\n')[0] ?? '{}')).toMatchObject({
      id: 'G1',
      text: 'Write the file in one go.',
      via: 'claude-post-tool-use',
      toolUseId: expect.stringMatching(/^toolu_sandbox\d+$/),
    })
  }, 90_000)

  it('a message read by a running worker shows as read at once, not when the try ends (issue guidance-read-shows-only-when-the-try-ends)', async () => {
    // The stand-in keeps working 30 s after a hook hands it the message; Ratchet journals the delivery only then.
    // The receipt is read within about 2 s: the margin is for a loaded machine (at a load of 50 the receipt took
    // over 15 s to show, after the stand-in had already stopped; ruling 31: wait generously, assert the same).
    const r = await rig({ worker: 'claude', workerLingerSeconds: 30 })
    addTask(r.sandbox, 'B')
    const p = r.sandbox.project.id
    const tick = r.sandbox.tick()
    cleanups.push(() => tick.done)
    const deadline = Date.now() + 30_000
    const probe = { target: { kind: 'task' as const, taskId: 'B' }, text: 'probe' }
    while (!(await r.guidance.check(p, probe, author)).live) {
      if (Date.now() > deadline) throw new Error('the worker did not become reachable')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const sent = await r.guidance.send(
      p,
      { target: { kind: 'task', taskId: 'B' }, text: 'Write it in one go.' },
      author,
    )
    await until(() => r.row(sent.id).state === 'delivered', 'the receipt to mark the message read', 28_000)
    const early = r.row(sent.id)
    expect(early).toMatchObject({ ratchetId: 'G1', attempt: 1 })
    // Read while the worker still works: Ratchet has not journaled the delivery yet.
    expect(r.sandbox.journal().filter((e) => e.type === 'guidance.delivered')).toEqual([])
    await tick.done
    const journaled = r.sandbox.journal().find((e) => e.type === 'guidance.delivered')
    expect(journaled).toMatchObject({ taskId: 'B', attempt: 1, guidanceId: 'G1', at: early.deliveredAt })
    expect(r.row(sent.id)).toMatchObject({ state: 'delivered', attempt: 1, deliveredAt: early.deliveredAt })
  }, 90_000)

  it('D6.3 the planner and the manager run now with the text, and the message names the plan or review it ran with', async () => {
    const r = await rig({ roles: true })
    const p = r.sandbox.project.id
    const prompts = (role: string) =>
      readFileSync(join(r.sandbox.dir, `prompts-${role}.jsonl`), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { prompt: string })

    const plan = await r.guidance.send(
      p,
      { target: { kind: 'planner' }, text: 'Build the first level before polish.' },
      author,
    )
    await until(() => r.row(plan.id).state === 'sent', 'the planner to run', 30_000)
    expect(r.row(plan.id)).toMatchObject({ roleRun: 1, ratchetId: null })
    expect(prompts('planner')[0]?.prompt).toContain(
      'Operator guidance (a hypothesis, not a requirement change):\nBuild the first level before polish.',
    )

    // The first review is due anyway; the second is not, and runs only because it is asked for.
    expect(r.sandbox.ratchet(['manager', '--json']).code).toBe(0)
    expect(r.sandbox.ratchet(['manager', '--json']).json).toEqual({ state: 'not-due' })
    const note = await r.guidance.send(
      p,
      { target: { kind: 'manager' }, text: 'The level editor matters most.' },
      author,
    )
    await until(() => r.row(note.id).state === 'sent', 'the manager to run', 30_000)
    expect(r.row(note.id).roleRun).toBe(2)
    expect(prompts('manager')).toHaveLength(2)
    expect(prompts('manager')[1]?.prompt).toContain('The level editor matters most.')
    expect(r.guidance.list(p, { kind: 'manager' }).map((g) => g.id)).toEqual([note.id])
  }, 90_000)

  it('after a restart, a message whose command and brief happened while nobody followed them is caught up', async () => {
    const r = await rig()
    addTask(r.sandbox, 'D')
    const p = r.sandbox.project.id
    const sent = await r.guidance.send(p, { target: { kind: 'task', taskId: 'D' }, text: 'Keep it small.' }, author)
    // The service stops at once: the command's answer and the cycle's brief happen without it.
    r.guidance.stop()
    await r.commands.settled(p)
    await r.sandbox.tick().done
    await until(
      () => r.live.index.events(0, 1000, 'guidance.briefed').events.length > 0,
      'the live index to read the brief event',
      30_000,
    )
    expect(r.row(sent.id).state).toBe('queued')
    const restarted = new GuidanceService({ db: r.db, commands: r.commands, project: () => r.live.context })
    restarted.start([r.live.context])
    cleanups.push(() => restarted.stop())
    expect(restarted.list(p).find((g) => g.id === sent.id)).toMatchObject({
      state: 'briefed',
      ratchetId: 'G1',
      attempt: 1,
    })
  }, 60_000)

  it('refuses what the check refuses without sending anything; Ratchet’s own refusal is kept as the message’s end', async () => {
    const r = await rig()
    addTask(r.sandbox, 'C')
    const p = r.sandbox.project.id
    const trespass = { target: { kind: 'task' as const, taskId: 'C' }, text: `Read ${r.sandbox.stateDir}/config.json` }
    const checked = await r.guidance.check(p, trespass, author)
    expect(checked.state).toBe('refused')
    expect(checked.lint.spans[0]).toMatchObject({ level: 'refused' })
    await expect(r.guidance.send(p, trespass, author)).rejects.toMatchObject({ code: 'invalid' })
    expect(r.commands.list(p)).toEqual([])
    expect(r.guidance.list(p)).toEqual([])

    // A task Ratchet does not know: the command fails and the message says why.
    const unknown = await r.guidance.send(p, { target: { kind: 'task', taskId: 'NOPE' }, text: 'Go on.' }, author)
    await until(() => r.row(unknown.id).state === 'refused', 'Ratchet to refuse it')
    expect(r.row(unknown.id).note).toBeTruthy()
  }, 60_000)
})
