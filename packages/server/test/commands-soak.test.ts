/**
 * The command queue under a random mix (WP D2, phase 2 hardening): commands of both lanes issued in bursts,
 * some of the waiting ones cancelled or edited, against a fake Ratchet whose calls take a random time and
 * now and then find the lock busy. Whatever the order, the queue's rules hold:
 *
 * - every command ends, and every one that was not cancelled ends done;
 * - each lane runs one Ratchet process at a time; lock-taking commands start in the order they were issued;
 * - a no-lock command for a task never starts before an earlier lock-taking command for that task ended
 *   (ruling 23);
 * - a cancelled command never runs; an edited one runs with its new parameters;
 * - across a stop and start of the server in the middle, every command makes its change exactly once;
 * - nothing is ever sent SIGTERM.
 *
 * Each rule is first made to happen by construction, so the checks never pass for want of a case; then a
 * seeded random mix. The mix also depends on timing (which commands still wait when one is picked), so a
 * seed narrows a failure down rather than replaying it exactly.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandsError, CommandsService } from '../src/commands/service.ts'
import { createRatchetCli, type RatchetProject } from '../src/ratchet/cli.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url))
const OK_TASK = { task: { id: 'T1', status: 'ready' } }
const BUSY = { exit: 3, stdout: { error: { code: 'E_LOCK_BUSY', message: 'held by pid 4242' } }, waiting: true }
const TASKS = ['T1', 'T2', 'T3']
const who = { actor: 'ui:owner' }

/** A small seeded generator (mulberry32), so a failing mix can be run again. */
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Issued {
  id: string
  action: 'task.retry' | 'task.withdraw' | 'note.add' | 'task.priority'
  lane: 'lock' | 'no-lock'
  taskId: string | null
  params: Record<string, unknown>
  cancelled: boolean
  edited: boolean
}

interface Run {
  argv: string[]
  start: number
  end: number
  exit: number
}

const dirs: string[] = []
const services: CommandsService[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function soak(seed: number): Promise<void> {
  const rnd = random(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-soak-'))
  dirs.push(dir)
  // Each kind of call: a list taken in turn, with random times; a lock-taking one finds the lock busy on its
  // first call and on a fifth of the others.
  const calls = (lock: boolean) =>
    Array.from({ length: 400 }, (_, n) =>
      lock && (n === 0 || rnd() < 0.2) ? BUSY : { sleepMs: Math.floor(rnd() * 40), stdout: OK_TASK },
    )
  const script = {
    version: { stdout: { version: '0.1.0', capabilities: ['actor', 'task.priority'] } },
    'task retry': calls(true),
    // task.withdraw runs `task reject`.
    'task reject': calls(true),
    'task priority': calls(false),
    note: calls(false),
  }
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script))
  const times = join(dir, 'times.jsonl')
  const record = join(dir, 'calls.jsonl')
  const cli = createRatchetCli({
    entry: FAKE,
    env: { ...process.env, FAKE_SCRIPT: join(dir, 'script.json'), FAKE_TIMES: times, FAKE_RECORD: record },
  })
  const project: RatchetProject = { id: 'p', repo: '/r', stateDir: '/r/.ratchet', mode: 'operate', cacheHome: null }
  // Commands that waited behind a lock-taking command for their task (ruling 23).
  const held = new Set<string>()
  // A server's queue on the same database: the first one, and the one after the restart.
  const open = (): CommandsService => {
    const queue = new CommandsService({
      db: new DatabaseSync(join(dir, 'ui.sqlite')),
      projects: (id) => (id === 'p' ? project : null),
      cli: () => cli,
      dataDir: dir,
      lockWaitSeconds: 1,
      retryDelayMs: 5,
    })
    services.push(queue)
    queue.onChange((command) => {
      if (command.waitingFor?.kind === 'command') held.add(command.id)
    })
    return queue
  }
  let service = open()
  /** Commands still waiting when the server stopped. */
  let carried = 0

  const issued: Issued[] = []
  const send = async (action: Issued['action'], params: Record<string, unknown>): Promise<Issued> => {
    const command = await service.issue('p', { action, params }, who)
    const lane = action === 'task.retry' || action === 'task.withdraw' ? 'lock' : 'no-lock'
    const taskId = typeof params.taskId === 'string' ? params.taskId : null
    const one: Issued = { id: command.id, action, lane, taskId, params, cancelled: false, edited: false }
    issued.push(one)
    return one
  }
  const cancel = async (one: Issued): Promise<void> => {
    await service.cancel('p', one.id)
    one.cancelled = true
  }
  const edit = async (one: Issued, params: Record<string, unknown>): Promise<void> => {
    await service.edit('p', one.id, params)
    one.params = params
    one.edited = true
  }
  const issue = async (): Promise<void> => {
    const action = pick(['task.retry', 'task.withdraw', 'note.add', 'task.priority'] as const)
    const taskId = action === 'note.add' ? null : pick(TASKS)
    await send(
      action,
      action === 'note.add'
        ? { text: `note ${issued.length}` }
        : action === 'task.priority'
          ? { taskId, priority: Math.floor(rnd() * 100) }
          : { taskId },
    )
  }
  // Change a waiting command: cancel one of any kind, or edit a no-lock one (its task stays the same, so the
  // order rules below do not depend on when the edit happened).
  const meddle = async (): Promise<void> => {
    const waiting = issued.filter((one) => !one.cancelled && service.get('p', one.id).state === 'queued')
    if (waiting.length === 0) return
    const target = pick(waiting)
    try {
      if (target.lane === 'no-lock' && rnd() < 0.5) {
        await edit(
          target,
          target.action === 'note.add'
            ? { text: `${String(target.params.text)} (edited)` }
            : { ...target.params, priority: 100 + Math.floor(rnd() * 100) },
        )
      } else {
        await cancel(target)
      }
    } catch (error) {
      // It started meanwhile: then it runs as it was.
      if (!(error instanceof CommandsError) || error.code !== 'conflict') throw error
    }
  }

  // One case of each rule first, made to happen whatever the machine's speed: a lane runs one Ratchet process
  // at a time and a process takes tens of milliseconds to start, so a command issued right behind another one
  // of its lane still waits; and the first lock-taking call finds the lock busy.
  await send('task.retry', { taskId: 'T1' })
  await send('task.priority', { taskId: 'T1', priority: 5 })
  await cancel(await send('task.retry', { taskId: 'T2' }))
  await send('note.add', { text: 'first' })
  await edit(await send('note.add', { text: 'second' }), { text: 'second (edited)' })

  // Then the random mix.
  for (let burst = 0; burst < 6; burst += 1) {
    const size = 4 + Math.floor(rnd() * 8)
    for (let i = 0; i < size; i += 1) await issue()
    for (let i = 0; i < 3; i += 1) await meddle()
    await new Promise((resolve) => setTimeout(resolve, Math.floor(rnd() * 60)))
    if (burst === 2) {
      // The server stops in the middle of it all and starts again: what waits is taken up by the new queue.
      // Lock-taking commands issued back to back just before make sure that something waits.
      for (const taskId of TASKS) await send('task.retry', { taskId })
      await service.stop()
      carried = issued.filter((one) => ['queued', 'waiting-lock'].includes(service.get('p', one.id).state)).length
      service = open()
      await service.start()
    }
  }
  await service.settled('p')

  const label = `seed ${seed}`
  const runs: Run[] = existsSync(times)
    ? readFileSync(times, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Run)
        .filter((run) => run.argv[0] !== 'version')
    : []
  const requestOf = (run: Run) => run.argv.find((arg) => arg.startsWith('--request='))?.slice('--request='.length)
  const runsOf = (id: string) => runs.filter((run) => requestOf(run) === id)

  for (const one of issued) {
    const command = service.get('p', one.id)
    expect(command.state, `${label}: ${one.action} ${one.id}`).toBe(one.cancelled ? 'cancelled' : 'done')
    if (one.cancelled) expect(runsOf(one.id), `${label}: a cancelled command ran`).toEqual([])
    else {
      expect(command.params, `${label}: ${one.id} ran with its last parameters`).toEqual(one.params)
      const succeeded = runsOf(one.id).filter((run) => run.exit === 0)
      expect(succeeded.length, `${label}: ${one.id} made its change exactly once`).toBe(1)
    }
  }
  for (const lane of ['lock', 'no-lock'] as const) {
    const ids = new Set(issued.filter((one) => one.lane === lane).map((one) => one.id))
    const ordered = runs.filter((run) => ids.has(requestOf(run) ?? '')).sort((a, b) => a.start - b.start)
    for (let i = 1; i < ordered.length; i += 1) {
      const [before, after] = [ordered[i - 1] as Run, ordered[i] as Run]
      expect(after.start, `${label}: two ${lane} processes overlap`).toBeGreaterThanOrEqual(before.end)
    }
  }
  const lockStarts = issued
    .filter((one) => one.lane === 'lock' && !one.cancelled)
    .map((one) => Math.min(...runsOf(one.id).map((run) => run.start)))
  expect(lockStarts, `${label}: lock-taking commands start in the order issued`).toEqual(
    [...lockStarts].sort((a, b) => a - b),
  )
  issued.forEach((later, at) => {
    if (later.lane !== 'no-lock' || later.cancelled || later.taskId === null) return
    const start = Math.min(...runsOf(later.id).map((run) => run.start))
    for (const earlier of issued.slice(0, at)) {
      if (earlier.lane !== 'lock' || earlier.cancelled || earlier.taskId !== later.taskId) continue
      const end = Math.max(...runsOf(earlier.id).map((run) => run.end))
      expect(start, `${label}: ${later.id} ran before ${earlier.id} for ${later.taskId} ended`).toBeGreaterThanOrEqual(
        end,
      )
    }
  })
  const signals = existsSync(record)
    ? readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { signal?: string })
        .filter((entry) => entry.signal !== undefined)
    : []
  expect(signals, `${label}: signals`).toEqual([])
  // Every rule above was exercised (by the opening and the burst before the restart, whatever the timing), so
  // none of the checks passed for want of a case.
  const retried = issued.filter((one) => runsOf(one.id).length > 1)
  console.log(
    `${label}: ${issued.length} commands, ${issued.filter((one) => one.cancelled).length} cancelled, ` +
      `${issued.filter((one) => one.edited).length} edited, ${retried.length} retried after a busy lock, ${held.size} held (ruling 23), ` +
      `${carried} carried over the restart`,
  )
  expect(carried, `${label}: commands waiting when the server stopped`).toBeGreaterThan(0)
  expect(issued.filter((one) => one.cancelled).length, `${label}: cancels`).toBeGreaterThan(0)
  expect(issued.filter((one) => one.edited).length, `${label}: edits`).toBeGreaterThan(0)
  expect(retried.length, `${label}: busy-lock retries`).toBeGreaterThan(0)
  expect(held.size, `${label}: commands held behind a lock-taking one`).toBeGreaterThan(0)
}

describe('command queue under a random mix (WP D2 hardening)', () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: every command ends; lanes run one process at a time and in order; cancels and edits hold`, async () => {
      await soak(seed)
    }, 60_000)
  }
})
