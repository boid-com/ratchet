/**
 * The command queue's state machine against a scripted fake Ratchet (fast and deterministic). The same
 * behaviours against the real Ratchet and its real lock are in `commands-sandbox.test.ts`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { ActionSpec, Command } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { decisionRevision } from '../src/commands/probe.ts'
import { CommandsError, CommandsService } from '../src/commands/service.ts'
import { CommandStore } from '../src/commands/store.ts'
import { createRatchetCli, type RatchetProject } from '../src/ratchet/cli.ts'
import { until } from './helpers/sandbox.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url))
const OK_TASK = { task: { id: 'T1', status: 'ready' } }

interface Rig {
  service: CommandsService
  dir: string
  /** The argv of every Ratchet call but `version`. */
  calls(): string[][]
  /** The signals the fake's processes received (it records SIGUSR2 and SIGTERM). */
  signals(): string[]
  /** The pid of the fake process of the n-th call counted by `calls()`. */
  pidOf(n: number): number | undefined
  project: RatchetProject
}

const BUSY = { exit: 3, stdout: { error: { code: 'E_LOCK_BUSY', message: 'held by pid 4242' } }, waiting: true }
/** A Ratchet with CORE-8: it announces the lock and its wait can be called off. */
const CALLOFF = { capabilities: ['lock.calloff'] }

const rigs: Rig[] = []
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.service.stop()
    rmSync(rig.dir, { recursive: true, force: true })
  }
})

function rig(
  script: Record<string, unknown>,
  { capabilities = [] as string[], mode = 'operate' as 'operate' | 'observe' } = {},
): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-queue-'))
  const record = join(dir, 'calls.jsonl')
  const scriptFile = join(dir, 'script.json')
  writeFileSync(scriptFile, JSON.stringify({ version: { stdout: { version: '0.1.0', capabilities } }, ...script }))
  const cli = createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_RECORD: record, FAKE_SCRIPT: scriptFile } })
  const project: RatchetProject = { id: 'p', repo: '/r', stateDir: '/r/.ratchet', mode, cacheHome: null }
  const service = new CommandsService({
    db: new DatabaseSync(join(dir, 'ui.sqlite')),
    projects: (id) => (id === 'p' ? project : null),
    cli: () => cli,
    dataDir: dir,
    lockWaitSeconds: 1,
    retryDelayMs: 20,
  })
  const records = (): { argv?: string[]; pid?: number; signal?: string }[] =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const calls = () =>
    records()
      .map((entry) => entry.argv)
      .filter((argv): argv is string[] => argv !== undefined && argv[0] !== 'version')
  const signals = () =>
    records()
      .map((entry) => entry.signal)
      .filter((signal): signal is string => signal !== undefined)
  const pidOf = (n: number) => records().filter((entry) => entry.argv && entry.argv[0] !== 'version')[n]?.pid
  const made = { service, dir, calls, signals, pidOf, project }
  rigs.push(made)
  return made
}

const who = { actor: 'ui:owner' }
const state = (r: Rig, id: string) => r.service.get('p', id).state

/** A command as a server that was killed left it in the database. */
function leftBehind(
  r: Rig,
  id: string,
  action: 'task.retry' | 'task.withdraw',
  taskId: string,
  change: Parameters<CommandStore['update']>[1],
): void {
  const store = new CommandStore(new DatabaseSync(join(r.dir, 'ui.sqlite')))
  store.insert({
    id,
    projectId: 'p',
    action,
    params: { taskId },
    shown: { taskId },
    targets: [{ kind: 'task', id: taskId }],
    lock: 'lock',
    actor: 'ui:owner',
    via: 'ui',
    seen: {},
    createdAt: '2026-11-18T10:00:00.000Z',
  })
  store.update(id, { tries: 1, ...change })
}

/** A fake Ratchet process the killed server had started for command `id` (its environment carries the tag). */
function orphan(r: Rig, id: string, argv: string[]): number {
  const child = spawn(process.execPath, [FAKE, ...argv], {
    env: {
      ...process.env,
      FAKE_RECORD: join(r.dir, 'calls.jsonl'),
      FAKE_SCRIPT: join(r.dir, 'script.json'),
      RATCHET_UI_COMMAND: id,
    },
    stdio: 'ignore',
  })
  child.unref()
  if (child.pid === undefined) throw new Error('the orphan could not be started')
  return child.pid
}

/** A pid no process has. */
const GONE = 2 ** 22 + 7

describe('command queue (WP D2)', () => {
  it('D2.2 runs lock-taking commands one at a time in order, and a no-lock command at once', async () => {
    const r = rig({ 'task retry': { sleepMs: 400, stdout: OK_TASK }, note: { stdout: { count: 1 } } })
    const first = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    const second = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T2' } }, who)
    expect(r.service.get('p', second.id)).toMatchObject({ state: 'queued', position: 2 })
    const note = await r.service.issue('p', { action: 'note.add', params: { text: 'hello' } }, who)
    await until(() => state(r, note.id) === 'done', 'the note to run')
    expect(state(r, first.id)).not.toBe('done')
    await r.service.settled('p')
    const [a, b] = [r.service.get('p', first.id), r.service.get('p', second.id)]
    expect([a.state, b.state]).toEqual(['done', 'done'])
    expect(Date.parse(b.startedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(a.finishedAt ?? ''))
    const retries = r.calls().filter((argv) => argv[0] === 'task')
    expect(retries.map((argv) => argv.at(-1))).toEqual(['T1', 'T2'])
  })

  it('ruling 23: a no-lock command for a task with a queued lock-taking command waits behind it; others do not', async () => {
    const r = rig(
      { 'task retry': { sleepMs: 600, stdout: OK_TASK }, 'task tell': { stdout: { live: false } } },
      { capabilities: ['task.tell'] },
    )
    const retry = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    const held = await r.service.issue(
      'p',
      { action: 'task.tell', params: { taskId: 'T1', text: 'use the cache' } },
      who,
    )
    const free = await r.service.issue('p', { action: 'task.tell', params: { taskId: 'T2', text: 'go on' } }, who)
    await until(() => state(r, free.id) === 'done', 'guidance for T2 to run')
    expect(r.service.get('p', held.id)).toMatchObject({
      state: 'queued',
      waitingFor: { kind: 'command', commandId: retry.id },
    })
    await r.service.settled('p')
    expect(state(r, held.id)).toBe('done')
    expect(Date.parse(r.service.get('p', held.id).startedAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(r.service.get('p', retry.id).finishedAt ?? ''),
    )
  })

  it('ACT-3: a command that finds the lock busy waits, is started again, and reports its result', async () => {
    const r = rig({ 'task retry': [BUSY, BUSY, { stdout: OK_TASK }] })
    const seen: Command['state'][] = []
    r.service.onChange((command) => seen.push(command.state))
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await r.service.settled('p')
    expect(r.service.get('p', command.id)).toMatchObject({ state: 'done', tries: 3, result: { outcome: 'ok' } })
    expect(seen).toContain('waiting-lock')
  })

  it('NOW-3: a command whose target changed since the user saw it is not run and reports stale', async () => {
    const r = rig({
      escalations: { stdout: { id: 'E0001', status: 'resolved' } },
      'task show': { stdout: { id: 'T1', updatedAt: '2026-11-18T10:00:01.000Z' } },
    })
    const answer = await r.service.issue(
      'p',
      {
        action: 'question.answer',
        params: { questionId: 'E0001', answer: 'yes', follow: 'retry' },
        seen: { 'question:E0001': 'open' },
      },
      who,
    )
    const retry = await r.service.issue(
      'p',
      { action: 'task.retry', params: { taskId: 'T1' }, seen: { 'task:T1': '2026-11-18T10:00:00.000Z' } },
      who,
    )
    await r.service.settled('p')
    expect(r.service.get('p', answer.id)).toMatchObject({ state: 'failed', result: { outcome: 'stale' } })
    expect(r.service.get('p', retry.id)).toMatchObject({ state: 'failed', result: { outcome: 'stale' } })
    expect(r.calls().filter((argv) => argv[0] === 'decide' || argv[1] === 'retry')).toEqual([])
  })

  it('D2.4 resolves an "all" action to explicit ids when it is queued', async () => {
    const r = rig({
      'review list': { stdout: { tasks: [{ id: 'A' }, { id: 'B' }] } },
      'review ack': { stdout: { acked: ['A', 'B'] } },
    })
    const command = await r.service.issue('p', { action: 'review.acknowledge', params: { all: true } }, who)
    expect(command.params).toEqual({ taskIds: ['A', 'B'] })
    expect(command.targets).toEqual([
      { kind: 'task', id: 'A' },
      { kind: 'task', id: 'B' },
    ])
    await r.service.settled('p')
    const ack = r.calls().find((argv) => argv[1] === 'ack') ?? []
    expect(ack.slice(ack.indexOf('--'))).toEqual(['--', 'A', 'B'])
    expect(ack).not.toContain('--all')
  })

  it('D2.5 cancels a queued command and one that waits for the lock; refuses one that holds it', async () => {
    const r = rig(
      {
        'task retry': [
          { sleepMs: 1500, stdout: OK_TASK },
          { waiting: true, sleepMs: 20_000 },
        ],
        'task reject': { stdout: OK_TASK },
      },
      CALLOFF,
    )
    const holding = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    const queued = await r.service.issue('p', { action: 'task.withdraw', params: { taskId: 'T2' } }, who)
    await until(() => state(r, holding.id) === 'running', 'the first command to start')
    await expect(r.service.cancel('p', holding.id)).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'started' },
    })
    expect((await r.service.cancel('p', queued.id)).state).toBe('cancelled')
    await until(() => state(r, holding.id) === 'done', 'the first command to finish')
    const waiting = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T3' } }, who)
    await until(() => state(r, waiting.id) === 'waiting-lock', 'the command to wait for the lock')
    expect((await r.service.cancel('p', waiting.id)).state).toBe('cancelled')
    expect(r.calls().some((argv) => argv[1] === 'reject')).toBe(false)
    // The wait was called off (CORE-8); the command that held the lock was never signalled.
    expect(r.signals()).toEqual(['SIGUSR2'])
    expect(r.calls().every((argv) => argv[0] !== 'task' || argv.includes('--announce-lock'))).toBe(true)
  })

  it('a command issued in the instant its lane finds nothing more to run is still run', async () => {
    const r = rig({ 'task retry': [{ waiting: true, sleepMs: 20_000 }, { stdout: OK_TASK }] }, CALLOFF)
    const first = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, first.id) === 'waiting-lock', 'the command to wait for the lock')
    // The cancel resolves while the lane is still winding down from the cancelled command.
    await r.service.cancel('p', first.id)
    const second = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T2' } }, who)
    await until(() => state(r, second.id) === 'done', 'the command issued right after the cancel to run', 5_000)
  })

  it('ruling 23: a command that took the lock while it was shown waiting runs to its end; cancel and edit are refused', async () => {
    const r = rig({ 'task retry': { waiting: true, took: 300, sleepMs: 2500, stdout: OK_TASK } }, CALLOFF)
    const seen: Command['state'][] = []
    r.service.onChange((command) => seen.push(command.state))
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'waiting-lock', 'the command to wait for the lock')
    await until(() => state(r, command.id) === 'running', 'the command to take the lock')
    expect(r.service.get('p', command.id).waitingFor).toBeNull()
    const started = { status: 409, code: 'conflict', details: { reason: 'started' } }
    await expect(r.service.cancel('p', command.id)).rejects.toMatchObject(started)
    await expect(r.service.edit('p', command.id, { taskId: 'T9' })).rejects.toMatchObject(started)
    await r.service.settled('p')
    expect(r.service.get('p', command.id)).toMatchObject({ state: 'done', tries: 1, result: { outcome: 'ok' } })
    expect(r.signals()).toEqual([])
    expect(r.calls().map((argv) => argv.at(-1))).toEqual(['T1'])
  })

  it('a command stopped by a signal from outside while it runs is failed with a warning, never cancelled', async () => {
    const r = rig({ 'task retry': { sleepMs: 20_000, stdout: OK_TASK } }, CALLOFF)
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'running', 'the command to run')
    const pid = await until(() => r.pidOf(0), 'the fake to start')
    process.kill(pid, 'SIGTERM')
    await r.service.settled('p')
    const after = r.service.get('p', command.id)
    expect(after).toMatchObject({ state: 'failed', result: { outcome: 'interrupted' } })
    expect(after.result?.message).toContain('check what it changed')
  })

  it('without CORE-8 no waiting child is signalled: a cancel acts when its bounded wait ends', async () => {
    const r = rig({ 'task retry': [{ ...BUSY, sleepMs: 500 }, { stdout: OK_TASK }] })
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'waiting-lock', 'the command to wait for the lock')
    expect((await r.service.cancel('p', command.id)).state).toBe('cancelled')
    await r.service.settled('p')
    expect(r.signals()).toEqual([])
    expect(r.calls()).toHaveLength(1)
    expect(r.calls()[0]).not.toContain('--announce-lock')
  })

  it('without CORE-8 an edit acts when the bounded wait ends, and is refused if the child ran instead', async () => {
    const r = rig({
      'task retry': [{ ...BUSY, sleepMs: 500 }, { stdout: OK_TASK }],
      // Shown as waiting, but it got the lock and did its work: nothing told the queue.
      'task reject': { waiting: true, sleepMs: 500, stdout: OK_TASK },
    })
    const edited = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, edited.id) === 'waiting-lock', 'the command to wait for the lock')
    expect((await r.service.edit('p', edited.id, { taskId: 'T9' })).params).toEqual({ taskId: 'T9' })
    await r.service.settled('p')
    expect(state(r, edited.id)).toBe('done')
    const ran = await r.service.issue('p', { action: 'task.withdraw', params: { taskId: 'T2' } }, who)
    await until(() => state(r, ran.id) === 'waiting-lock', 'the second command to wait for the lock')
    await expect(r.service.cancel('p', ran.id)).rejects.toMatchObject({
      status: 409,
      details: { reason: 'finished' },
    })
    expect(state(r, ran.id)).toBe('done')
    expect(r.signals()).toEqual([])
    expect(r.calls().map((argv) => argv.at(-1))).toEqual(['T1', 'T9', 'T2'])
  })

  it('NOW-7: a command waiting for the lock can be edited; the new parameters are what runs', async () => {
    const r = rig({ 'task retry': [{ waiting: true, sleepMs: 20_000 }, { stdout: OK_TASK }] }, CALLOFF)
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'waiting-lock', 'the command to wait for the lock')
    expect((await r.service.edit('p', command.id, { taskId: 'T9' })).params).toEqual({ taskId: 'T9' })
    await r.service.settled('p')
    expect(r.service.get('p', command.id).state).toBe('done')
    expect(r.calls().map((argv) => argv.at(-1))).toEqual(['T1', 'T9'])
  })

  it('refuses what a project cannot run: observe-only, a missing capability, invalid parameters', async () => {
    const observed = rig({}, { mode: 'observe' })
    await expect(observed.service.issue('p', { action: 'run.pause', params: {} }, who)).rejects.toMatchObject({
      status: 403,
      code: 'observe_only',
    })
    expect(observed.calls()).toEqual([])
    const r = rig({})
    await expect(
      r.service.issue('p', { action: 'task.priority', params: { taskId: 'T1', priority: 1 } }, who),
    ).rejects.toMatchObject({
      status: 403,
      code: 'missing_capability',
    })
    await expect(
      r.service.issue('p', { action: 'task.retry', params: { taskId: '../x' } }, who),
    ).rejects.toBeInstanceOf(CommandsError)
    await expect(r.service.issue('nope', { action: 'run.pause', params: {} }, who)).rejects.toMatchObject({
      status: 404,
    })
    const actions = await r.service.actions('p')
    // D4.4: the CORE-2 actions exist and are hidden on a Ratchet without the capability.
    for (const name of ['task.priority', 'task.edit', 'task.hold', 'task.release']) {
      expect(actions.find((a) => a.name === name)).toMatchObject({
        available: false,
        unavailableReason: 'missing-capability',
      })
    }
    expect(actions.find((a) => a.name === 'run.stop')).toMatchObject({ available: true, confirm: true })
  })

  it('ruling 41: the project’s one Ratchet gates every action; one it lacks is not offered and is refused unrun', async () => {
    const both = ['task.hold', 'task.tell', 'plan.guidance']
    const r = rig({ 'task hold': { stdout: OK_TASK } }, { capabilities: ['plan.guidance'] })
    const specs: ActionSpec[] = await r.service.actions('p')
    const spec = (name: string) => specs.find((action) => action.name === name)
    expect(spec('task.hold')).toMatchObject({ available: false, unavailableReason: 'missing-capability' })
    expect(spec('task.tell')).toMatchObject({ available: false, unavailableReason: 'missing-capability' })
    expect(spec('plan.guidance')).toMatchObject({ available: true, unavailableReason: null })
    expect(spec('goal.set')).toMatchObject({ available: false, unavailableReason: 'missing-capability' })
    await expect(
      r.service.issue('p', { action: 'task.hold', params: { taskId: 'T1', reason: 'not now' } }, who),
    ).rejects.toMatchObject({
      code: 'missing_capability',
      details: { reason: 'missing-capability' },
      message: expect.stringContaining('a newer release of it can'),
    })
    // Only `version --json` was asked (calls() leaves it out): no hold ran.
    expect(r.calls()).toEqual([])

    // Parameters are checked before any release is asked: a refused request starts no process at all.
    const quiet = rig({}, { capabilities: ['plan.guidance'] })
    const badHold = { taskId: 'T1', reason: 42 }
    await expect(quiet.service.issue('p', { action: 'task.hold', params: badHold }, who)).rejects.toMatchObject({
      code: 'invalid',
    })
    expect(existsSync(join(quiet.dir, 'calls.jsonl'))).toBe(false)

    const same = rig({ 'task hold': { stdout: OK_TASK } }, { capabilities: both })
    const held = await same.service.issue(
      'p',
      { action: 'task.hold', params: { taskId: 'T1', reason: 'not now' } },
      who,
    )
    await same.service.settled('p')
    expect(same.service.get('p', held.id).state).toBe('done')
  })

  it('RS-3: an option a release does not know is never written; one every release knows is', async () => {
    // Ratchet refuses a whole configuration with a key it does not know: written where the project's Ratchet (the
    // release its cycles run, ruling 41) lacks it, the option would stop the run.
    const r = rig(
      { 'config set': { stdout: { key: 'limits.attemptSeconds', before: 2700, value: 1800 } } },
      { capabilities: [] },
    )
    const claim = { action: 'config.set' as const, params: { key: 'goalClaims.mode', value: 'check' } }
    await expect(r.service.issue('p', claim, who)).rejects.toMatchObject({
      code: 'missing_capability',
      details: { reason: 'missing-capability' },
      message: expect.stringContaining('plan.claims'),
    })
    expect(r.calls()).toEqual([])
    const limit = { action: 'config.set' as const, params: { key: 'limits.attemptSeconds', value: 1800 } }
    const done = await r.service.issue('p', limit, who)
    await r.service.settled('p')
    expect(r.service.get('p', done.id).state).toBe('done')
    expect(r.calls()).toHaveLength(1)
    expect(r.calls()[0]).toEqual(expect.arrayContaining(['config', 'set', 'limits.attemptSeconds', '1800']))

    // The commands release itself lacks it: refused for that reason.
    const old = rig({}, { capabilities: [] })
    await expect(old.service.issue('p', claim, who)).rejects.toMatchObject({
      details: { reason: 'missing-capability' },
    })
    expect(old.calls()).toEqual([])
  })

  it('GDN-2: guidance that names the repository or the state directory is refused before anything runs, whatever sends it', async () => {
    const r = rig({}, { capabilities: ['task.tell', 'plan.guidance', 'manager.now'] })
    for (const request of [
      { action: 'task.tell' as const, params: { taskId: 'T1', text: 'Look in /r/src first.' } },
      { action: 'plan.guidance' as const, params: { text: 'Read /r/.ratchet/config.json.' } },
      { action: 'manager.now' as const, params: { note: 'The heldout tests matter.' } },
    ]) {
      await expect(r.service.issue('p', request, who), request.action).rejects.toMatchObject({ code: 'invalid' })
    }
    expect(r.calls()).toEqual([])
  })

  it('GDN-2: the real path of a project reached through a symlink is refused too, as Ratchet’s monitor matches it', async () => {
    const real = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-real-'))
    const link = `${real}-link`
    symlinkSync(real, link)
    try {
      const r = rig({}, { capabilities: ['task.tell'] })
      const project: RatchetProject = {
        id: 'q',
        repo: link,
        stateDir: join(link, '.ratchet'),
        mode: 'operate',
        cacheHome: null,
      }
      const service = new CommandsService({
        db: new DatabaseSync(':memory:'),
        projects: (id) => (id === 'q' ? project : null),
        cli: () => createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_SCRIPT: join(r.dir, 'script.json') } }),
        dataDir: r.dir,
      })
      const request = { action: 'task.tell' as const, params: { taskId: 'T1', text: `Look in ${real}/src first.` } }
      await expect(service.issue('q', request, who)).rejects.toMatchObject({ code: 'invalid' })
      await service.stop()
    } finally {
      rmSync(link, { force: true })
      rmSync(real, { recursive: true, force: true })
    }
  })

  it('D2.7 never keeps or shows a configuration value; records actor, action, time and result', async () => {
    const r = rig({
      'config set': { stdout: { key: 'tick.maxAttempts', before: 3, value: 7 } },
    })
    const command = await r.service.issue(
      'p',
      { action: 'config.set', params: { key: 'tick.maxAttempts', value: 7 } },
      who,
    )
    await r.service.settled('p')
    const done = r.service.get('p', command.id)
    expect(done).toMatchObject({
      actor: 'ui:owner',
      via: 'ui',
      action: 'config.set',
      state: 'done',
      params: { key: 'tick.maxAttempts', value: '‹redacted›' },
    })
    expect(done.result?.document).toEqual({ key: 'tick.maxAttempts', before: '‹redacted›', value: '‹redacted›' })
    expect(done.argv.join(' ')).not.toContain(' 7')
    expect(done.createdAt).toBeTruthy()
    // Only the redacted copy stays in the database once the command finished.
    const raw = new DatabaseSync(join(r.dir, 'ui.sqlite'))
      .prepare('SELECT params, shown FROM commands')
      .get() as Record<string, unknown>
    expect(raw.params).toBeNull()
  })

  it('ruling 6: what a command was given and what Ratchet printed are kept and shown only after redaction', async () => {
    const key = 'sk-ant-abcdefghijklmnopqrstuvwx'
    const r = rig({
      note: {
        exit: 3,
        stdout: {
          error: {
            code: 'E_USAGE',
            message: `refused: API_TOKEN=${key}`,
            details: { token: 'abc', env: { A: 'b' }, n: 2 },
          },
        },
      },
    })
    const command = await r.service.issue('p', { action: 'note.add', params: { text: `the key is ${key}` } }, who)
    await r.service.settled('p')
    const done = r.service.get('p', command.id)
    // Ratchet itself got the text as written.
    expect(r.calls()[0]?.at(-1)).toBe(`the key is ${key}`)
    expect(done.params).toEqual({ text: 'the key is ‹redacted›' })
    expect(done.argv.at(-1)).toBe('the key is ‹redacted›')
    expect(done.result).toMatchObject({
      outcome: 'refused',
      message: 'refused: API_TOKEN=‹redacted›',
      document: { error: { details: { token: '‹redacted›', env: { A: '‹redacted›' }, n: 2 } } },
    })
    const stored = new DatabaseSync(join(r.dir, 'ui.sqlite')).prepare('SELECT * FROM commands').all()
    expect(JSON.stringify(stored)).not.toContain(key)
  })

  it('CORE-1: names the actor and the request when the project’s Ratchet can record them', async () => {
    const r = rig({ pause: { stdout: { paused: true } } }, { capabilities: ['actor'] })
    const command = await r.service.issue('p', { action: 'run.pause', params: {} }, who)
    await r.service.settled('p')
    expect(r.calls()[0]).toEqual(expect.arrayContaining(['--by=ui:owner', `--request=${command.id}`]))
    const old = rig({ pause: { stdout: { paused: true } } })
    await old.service.issue('p', { action: 'run.pause', params: {} }, who)
    await old.service.settled('p')
    expect(old.calls()[0]?.some((arg) => arg.startsWith('--by'))).toBe(false)
  })

  it('stopping the server leaves a waiting command waiting; the next start runs it', async () => {
    const r = rig({ 'task retry': [{ waiting: true, sleepMs: 20_000 }, { stdout: OK_TASK }] }, CALLOFF)
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'waiting-lock', 'the command to wait for the lock')
    await r.service.stop()
    expect(state(r, command.id)).toBe('waiting-lock')
    expect(r.signals()).toEqual(['SIGUSR2'])
    await r.service.start()
    await r.service.settled('p')
    expect(state(r, command.id)).toBe('done')
  })

  it('stopping the server lets a command that holds the lock finish, without a signal', async () => {
    const r = rig({ 'task retry': { waiting: true, took: 200, sleepMs: 1200, stdout: OK_TASK } }, CALLOFF)
    const seen: Command['state'][] = []
    r.service.onChange((changed) => seen.push(changed.state))
    const command = await r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
    await until(() => state(r, command.id) === 'running', 'the command to take the lock')
    // `running` is said only once the child has the lock: before that it was queued, then waiting.
    expect(seen.slice(0, seen.indexOf('running')).every((s) => s === 'queued' || s === 'waiting-lock')).toBe(true)
    expect(seen).toContain('waiting-lock')
    await r.service.stop()
    expect(r.service.get('p', command.id)).toMatchObject({ state: 'done', tries: 1 })
    expect(r.signals()).toEqual([])
  })

  it('D3: after a restart, a command found in the journal by its request id is done; one not found runs again', async () => {
    const r = rig(
      {
        journal: {
          stdout: {
            events: [{ seq: 41, type: 'human.action', action: 'task.retry', taskId: 'T1', request: 'cmd-ran' }],
            next: null,
            last: 41,
          },
        },
        'task retry': { stdout: OK_TASK },
      },
      { capabilities: ['actor', 'json.v2'] },
    )
    // What a server that was killed left behind: two started commands whose processes are gone.
    for (const id of ['cmd-ran', 'cmd-not-ran']) leftBehind(r, id, 'task.retry', 'T1', { state: 'running', pid: GONE })
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-ran')).toMatchObject({
      state: 'done',
      result: { outcome: 'ok', document: { seq: 41 } },
    })
    expect(r.service.get('p', 'cmd-ran').result?.message).toContain('journal event 41')
    expect(r.service.get('p', 'cmd-not-ran')).toMatchObject({ state: 'done', tries: 2 })
    const retries = r.calls().filter((argv) => argv[1] === 'retry')
    expect(retries.map((argv) => argv.find((arg) => arg.startsWith('--request=')))).toEqual(['--request=cmd-not-ran'])
  })
  it('rule 3: a schedule command stored for a sandbox project (left by a restart) is failed where it runs, with no Ratchet process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-sched-'))
    try {
      const record = join(dir, 'calls.jsonl')
      const cli = createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_RECORD: record } })
      const project: RatchetProject = {
        id: 's',
        repo: join(dir, 'repo'),
        stateDir: join(dir, 'repo', '.ratchet'),
        mode: 'operate',
        cacheHome: null,
      }
      const db = new DatabaseSync(join(dir, 'ui.sqlite'))
      new CommandStore(db).insert({
        id: 'sched-1',
        projectId: 's',
        action: 'schedule.start',
        params: { intervalSec: 600 },
        shown: { intervalSec: 600 },
        targets: [{ kind: 'project', id: null }],
        lock: 'no-lock',
        actor: 'ui:owner',
        via: 'ui',
        seen: {},
        createdAt: '2026-11-19T05:00:00.000Z',
      })
      const service = new CommandsService({
        db,
        projects: (id) => (id === 's' ? project : null),
        cli: () => cli,
        dataDir: dir,
      })
      await service.start()
      await service.settled('s')
      expect(service.get('s', 'sched-1')).toMatchObject({ state: 'failed', result: { code: 'sandbox' } })
      expect(existsSync(record)).toBe(false)
      await service.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('SEC-2: a command left pending for a project that is observe-only at the next start is failed without any Ratchet process', async () => {
    // The project was switched to observe-only (or removed and added again) while a command waited.
    const r = rig({ 'task retry': { stdout: OK_TASK } }, { capabilities: ['actor', 'json.v2'], mode: 'observe' })
    const store = new CommandStore(new DatabaseSync(join(r.dir, 'ui.sqlite')))
    for (const [id, state] of [
      ['cmd-waiting', 'waiting-lock'],
      ['cmd-running', 'running'],
    ] as const) {
      store.insert({
        id,
        projectId: 'p',
        action: 'task.retry',
        params: { taskId: 'T1' },
        shown: { taskId: 'T1' },
        targets: [{ kind: 'task', id: 'T1' }],
        lock: 'lock',
        actor: 'ui:owner',
        via: 'ui',
        seen: {},
        createdAt: '2026-11-18T10:00:00.000Z',
      })
      store.update(id, { state, tries: 1 })
    }
    // Before the fix `start()` rejected with ObserveOnlyError, so the whole server failed to start.
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-waiting')).toMatchObject({ state: 'failed', result: { code: 'observe-only' } })
    expect(r.service.get('p', 'cmd-running')).toMatchObject({ state: 'failed', result: { code: 'server-restart' } })
    // Not one invocation, `version` included (the rig's `calls()` hides `version`, so read the record itself).
    const record = join(r.dir, 'calls.jsonl')
    expect(existsSync(record) ? readFileSync(record, 'utf8') : '').toBe('')
  })

  it('after a restart an orphan that still waits is called off and its command runs again; one that holds the lock is left to finish and is not repeated', async () => {
    const r = rig(
      {
        journal: {
          stdout: {
            events: [{ seq: 7, type: 'human.action', action: 'task.reject', request: 'cmd-held' }],
            next: null,
            last: 7,
          },
        },
        'task retry': [{ waiting: true, sleepMs: 20_000 }, { stdout: OK_TASK }],
        // Holds the lock until the test lets it go: however slow the machine, it is still there at the restart.
        'task reject': { until: 'release-held', stdout: OK_TASK },
      },
      { capabilities: ['actor', 'json.v2', 'lock.calloff'] },
    )
    const announced = ['--announce-lock', '--repo=/r', '--state=/r/.ratchet', '--json', '--wait=1', '--']
    const waits = orphan(r, 'cmd-waited', ['task', 'retry', ...announced, 'T1'])
    // Stale, as the issue describes: the database says it waits, but it has taken the lock.
    const holds = orphan(r, 'cmd-held', ['task', 'reject', ...announced, 'T2'])
    await until(() => r.calls().length === 2, 'both orphans to start')
    const argv = ['task', 'x', '--announce-lock']
    leftBehind(r, 'cmd-waited', 'task.retry', 'T1', { state: 'waiting-lock', pid: waits, argv })
    leftBehind(r, 'cmd-held', 'task.withdraw', 'T2', { state: 'waiting-lock', pid: holds, argv })
    // The restart looks at both orphans first, then waits for the one that holds the lock to finish.
    const started = r.service.start()
    await until(() => r.signals().length === 2, 'both orphans to be called off')
    writeFileSync(join(r.dir, 'release-held'), '')
    await started
    await r.service.settled('p')
    expect(r.signals()).toEqual(['SIGUSR2', 'SIGUSR2'])
    expect(r.service.get('p', 'cmd-waited')).toMatchObject({ state: 'done', tries: 2, result: { outcome: 'ok' } })
    expect(r.service.get('p', 'cmd-held')).toMatchObject({ state: 'done', tries: 1, result: { document: { seq: 7 } } })
    // The orphans' own two calls, then only the command that had not run.
    const tasks = r.calls().filter((call) => call[0] === 'task')
    expect(tasks.map((call) => `${call[1]} ${call.at(-1)}`).sort()).toEqual(['reject T2', 'retry T1', 'retry T1'])
    expect(tasks.at(-1)).toContain('--request=cmd-waited')
  })

  it('after a restart, a release that records request ids but cannot read its journal (no json.v2) is not asked: the command is unknown', async () => {
    const r = rig(
      {
        journal: {
          stdout: {
            events: [{ seq: 7, type: 'human.action', action: 'task.retry', request: 'cmd-lost' }],
            next: null,
            last: 7,
          },
        },
        'task retry': { stdout: OK_TASK },
      },
      { capabilities: ['actor'] },
    )
    leftBehind(r, 'cmd-lost', 'task.retry', 'T1', { state: 'running', pid: GONE })
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-lost')).toMatchObject({
      state: 'failed',
      result: { outcome: 'interrupted', code: 'server-restart' },
    })
    expect(r.calls().filter((argv) => argv[0] === 'journal')).toEqual([])
  })

  it('after a restart without request ids only a command whose last child the server saw end runs again; another is reported unknown', async () => {
    const r = rig({ 'task retry': { stdout: OK_TASK } })
    leftBehind(r, 'saw-it-end', 'task.retry', 'T1', { state: 'waiting-lock', pid: null })
    leftBehind(r, 'died-with-it', 'task.retry', 'T2', { state: 'waiting-lock', pid: GONE })
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'saw-it-end')).toMatchObject({ state: 'done', tries: 2 })
    const unknown = r.service.get('p', 'died-with-it')
    expect(unknown).toMatchObject({
      state: 'failed',
      tries: 1,
      result: { outcome: 'interrupted', code: 'server-restart' },
    })
    expect(unknown.result?.message).toContain('not known')
    expect(r.calls().map((call) => call.at(-1))).toEqual(['T1'])
  })

  it('a pending command of a project that is observe-only at the next start does not keep the server from starting; nothing is spawned', async () => {
    const r = rig({}, { mode: 'observe' })
    leftBehind(r, 'was-running', 'task.retry', 'T1', { state: 'running', pid: GONE })
    leftBehind(r, 'was-queued', 'task.retry', 'T2', { state: 'queued', tries: 0 })
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'was-running')).toMatchObject({ state: 'failed', result: { code: 'server-restart' } })
    expect(r.service.get('p', 'was-queued')).toMatchObject({ state: 'failed', result: { code: 'observe-only' } })
    expect(existsSync(join(r.dir, 'calls.jsonl'))).toBe(false)
  })
})

describe("Ratchet's own decisions for the user (ruling 14, NOW-3)", () => {
  const VIEW = {
    phase: 'plan-review',
    revision: 'a'.repeat(64),
    questions: [
      { id: 'scope', prompt: 'What is in scope?', required: true, answer: null },
      { id: 'review', prompt: 'How will you review?', required: true, answer: 'In the browser.' },
    ],
    elements: [
      { id: 'design', presentation: 'b'.repeat(64), state: 'client-review' },
      { id: 'actor', presentation: null, state: 'ready-to-build' },
    ],
  }

  it('gives each decision the revision the user saw: open or answered, the plan revision, the preview', () => {
    expect(decisionRevision(VIEW, 'scope')).toBe('open')
    expect(decisionRevision(VIEW, 'review')).toBe('answered')
    expect(decisionRevision(VIEW, 'plan')).toBe('a'.repeat(64))
    expect(decisionRevision(VIEW, 'design')).toBe('b'.repeat(64))
    expect(decisionRevision(VIEW, 'actor')).toBeNull()
    expect(decisionRevision(VIEW, 'nothing')).toBeNull()
    expect(decisionRevision(null, 'plan')).toBeNull()
  })

  it('an answer to a product question somebody answered first is not run; a change of an answer the user saw runs', async () => {
    const r = rig({ 'discovery show': { stdout: VIEW }, 'discovery answer': { stdout: VIEW } })
    const answer = (questionId: string, seen?: Record<string, string>) =>
      r.service.issue(
        'p',
        { action: 'discovery.answer', params: { questionId, answer: 'Only the editor.' }, seen },
        who,
      )
    const open = await answer('scope')
    const late = await answer('review')
    const changed = await answer('review', { 'question:discovery:review': 'answered' })
    await r.service.settled('p')
    expect(r.service.get('p', open.id)).toMatchObject({
      state: 'done',
      targets: [{ kind: 'question', id: 'discovery:scope' }],
    })
    expect(r.service.get('p', late.id)).toMatchObject({ state: 'failed', result: { outcome: 'stale' } })
    expect(state(r, changed.id)).toBe('done')
    const answers = r.calls().filter((argv) => argv[1] === 'answer')
    expect(answers.map((argv) => argv.slice(argv.indexOf('--')))).toEqual([
      ['--', 'scope', 'Only the editor.'],
      ['--', 'review', 'Only the editor.'],
    ])
  })

  it('a plan approval or a preview decision made on a revision that changed since is not run', async () => {
    const r = rig({
      'discovery show': { stdout: VIEW },
      'discovery approve': { stdout: VIEW },
      'discovery feedback': { stdout: VIEW },
    })
    const old = 'c'.repeat(64)
    const approve = await r.service.issue(
      'p',
      {
        action: 'discovery.approve',
        params: { revision: old, confirmation: 'I approve.' },
        seen: { 'question:discovery:plan': old },
      },
      who,
    )
    const feedback = await r.service.issue(
      'p',
      {
        action: 'discovery.feedback',
        params: { elementId: 'design', presentation: 'b'.repeat(64), feedback: 'Wider bill.' },
        seen: { 'question:discovery:design': 'b'.repeat(64) },
      },
      who,
    )
    await r.service.settled('p')
    expect(r.service.get('p', approve.id)).toMatchObject({ state: 'failed', result: { outcome: 'stale' } })
    expect(state(r, feedback.id)).toBe('done')
    expect(
      r
        .calls()
        .filter((argv) => argv[0] === 'discovery' && argv[1] !== 'show')
        .map((argv) => argv[1]),
    ).toEqual(['feedback'])
  })
})
