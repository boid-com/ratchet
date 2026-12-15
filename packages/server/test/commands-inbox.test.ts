/**
 * The command queue with Ratchet's command inbox (FL-1, FLOW.md F1; capability `commands.inbox`), against the
 * scripted fake Ratchet. With the inbox on, a lock-taking command that finds a cycle says "queued as request
 * <id>" (its `--request`) and is then in Ratchet's hands: the running cycle applies it and its exit is the
 * outcome. Calling its wait off (SIGUSR2) would withdraw it, so nothing but a cancel does that, through
 * `ratchet command withdraw`; a request deferred past the wait is resumed with the same id; after a restart
 * Ratchet's own record (`ratchet command show`) settles it.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { cliProbe } from '../src/commands/probe.ts'
import { CommandsError, CommandsService } from '../src/commands/service.ts'
import { CommandStore } from '../src/commands/store.ts'
import { createRatchetCli, type RatchetProject } from '../src/ratchet/cli.ts'
import { until } from './helpers/sandbox.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url))
const OK_TASK = { task: { id: 'T1', status: 'ready' } }
/** A Ratchet with request ids, the journal read, the lock call-off and the inbox. */
const INBOX = ['actor', 'json.v2', 'lock.calloff', 'commands.inbox']
const GONE = 2 ** 22 + 7
const who = { actor: 'ui:owner' }

interface Rig {
  service: CommandsService
  dir: string
  calls(): string[][]
  signals(): string[]
  project: RatchetProject
  /** Create a file beside the script (ends a fake call's `until`). */
  touch(name: string): void
}

const rigs: Rig[] = []
afterEach(async () => {
  const completed = rigs.splice(0)
  // stop() intentionally leaves delegated inbox children alive. Release and drain them before deleting databases.
  for (const rig of completed) {
    for (const name of ['applied', 'withdrawn', 'later']) rig.touch(name)
  }
  for (const rig of completed) {
    await rig.service.stop()
    await rig.service.settled(rig.project.id)
  }
  for (const dir of new Set(completed.map((rig) => rig.dir))) rmSync(dir, { recursive: true, force: true })
})

function rig(
  script: Record<string, unknown>,
  { capabilities = INBOX, dir = undefined as string | undefined } = {},
): Rig {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
  const record = join(at, 'calls.jsonl')
  const scriptFile = join(at, 'script.json')
  writeFileSync(scriptFile, JSON.stringify({ version: { stdout: { version: '0.1.0', capabilities } }, ...script }))
  const cli = createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_RECORD: record, FAKE_SCRIPT: scriptFile } })
  const project: RatchetProject = { id: 'p', repo: '/r', stateDir: '/r/.ratchet', mode: 'operate', cacheHome: null }
  const service = new CommandsService({
    db: new DatabaseSync(join(at, 'ui.sqlite')),
    projects: (id) => (id === 'p' ? project : null),
    cli: () => cli,
    dataDir: at,
    lockWaitSeconds: 1,
    retryDelayMs: 20,
  })
  const records = (): { argv?: string[]; signal?: string }[] =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const made: Rig = {
    service,
    dir: at,
    project,
    calls: () =>
      records()
        .map((entry) => entry.argv)
        .filter((argv): argv is string[] => argv !== undefined && argv[0] !== 'version'),
    signals: () =>
      records()
        .map((entry) => entry.signal)
        .filter((signal): signal is string => signal !== undefined),
    touch: (name) => writeFileSync(join(at, name), ''),
  }
  rigs.push(made)
  return made
}

const retry = (r: Rig) => r.service.issue('p', { action: 'task.retry', params: { taskId: 'T1' } }, who)
const requestOf = (argv: readonly string[]) => argv.find((arg) => arg.startsWith('--request='))

describe('the command queue with Ratchet’s command inbox (FL-1)', () => {
  it('a command Ratchet queues waits there, said as such, and ends with the command’s own outcome', async () => {
    const r = rig({ 'task retry': { queued: true, until: 'applied', stdout: OK_TASK } })
    const command = await retry(r)
    await until(
      () => r.service.get('p', command.id).waitingFor?.kind === 'inbox',
      'the command to be in Ratchet’s inbox',
    )
    expect(r.service.get('p', command.id)).toMatchObject({
      state: 'waiting-lock',
      waitingFor: { kind: 'inbox', request: command.id, deferred: false },
    })
    r.touch('applied')
    await until(() => r.service.get('p', command.id).state === 'done', 'the cycle to apply it')
    expect(r.service.get('p', command.id)).toMatchObject({
      result: { outcome: 'ok', document: OK_TASK },
      waitingFor: null,
    })
    expect(r.calls().map(requestOf)).toEqual([`--request=${command.id}`])
    expect(r.signals()).toEqual([])
  })

  it('a request the cycle defers past the wait is said deferred, and the next start resumes the same request', async () => {
    // Exit 6, "in Ratchet's hands" (FLOW.md F1.2): the receipt, as --no-wait gives it.
    const deferred = {
      exit: 6,
      stdout: { request: 'later-id', state: 'deferred', queuedAt: '2026-11-19T12:00:00.000Z' },
    }
    const r = rig({
      'task retry': [
        { queued: true, ...deferred },
        { resumed: true, until: 'later', stdout: OK_TASK },
      ],
    })
    const command = await retry(r)
    await until(
      () => r.service.get('p', command.id).waitingFor?.kind === 'inbox' && r.calls().length >= 2,
      'a second start',
    )
    expect(r.service.get('p', command.id)).toMatchObject({
      state: 'waiting-lock',
      waitingFor: { kind: 'inbox', request: 'later-id', deferred: true },
    })
    r.touch('later')
    await until(() => r.service.get('p', command.id).state === 'done', 'the request to be applied')
    // One request, waited for twice: the same id both times, never a second one.
    expect(r.calls().map(requestOf)).toEqual([`--request=${command.id}`, `--request=${command.id}`])
  })

  it('a cancel withdraws the request in Ratchet, without signalling the waiting child; an edit is refused', async () => {
    const r = rig({
      'task retry': {
        queued: true,
        until: 'withdrawn',
        exit: 5,
        stdout: { error: { code: 'E_WITHDRAWN', message: 'withdrawn' } },
      },
      'command withdraw': { touch: 'withdrawn', stdout: { request: 'x', state: 'refused' } },
    })
    const command = await retry(r)
    await until(
      () => r.service.get('p', command.id).waitingFor?.kind === 'inbox',
      'the command to be in Ratchet’s inbox',
    )
    await expect(r.service.edit('p', command.id, { taskId: 'T2' })).rejects.toMatchObject({ code: 'conflict' })
    const cancelled = await r.service.cancel('p', command.id)
    expect(cancelled).toMatchObject({ state: 'cancelled', result: { code: 'cancelled' } })
    expect(cancelled.result?.message).toMatch(/withdrawn from Ratchet's inbox before the cycle applied it/)
    expect(
      r
        .calls()
        .find((argv) => argv[0] === 'command')
        ?.slice(0, 2),
    ).toEqual(['command', 'withdraw'])
    expect(r.calls().find((argv) => argv[0] === 'command')).toContain(command.id)
    // The waiter ends with the withdrawn outcome; the cancel's result stands.
    await r.service.settled('p')
    expect(r.service.get('p', command.id)).toMatchObject({ state: 'cancelled', result: { code: 'cancelled' } })
    expect(r.signals()).toEqual([])
  })

  it('a cancel too late (Ratchet is applying it) is refused, and the command ends with its outcome', async () => {
    const r = rig({
      'task retry': { queued: true, until: 'applied', stdout: OK_TASK },
      'command withdraw': {
        exit: 3,
        stdout: {
          error: { code: 'E_TRANSITION_REQUEST', message: 'it is being applied', details: { state: 'applying' } },
        },
      },
    })
    const command = await retry(r)
    await until(
      () => r.service.get('p', command.id).waitingFor?.kind === 'inbox',
      'the command to be in Ratchet’s inbox',
    )
    const refused = await r.service.cancel('p', command.id).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(CommandsError)
    expect((refused as CommandsError).message).toMatch(/started applying it/)
    r.touch('applied')
    await until(() => r.service.get('p', command.id).state === 'done', 'the command to end')
    expect(r.signals()).toEqual([])
  })

  it('a request whose application Ratchet cut short (exit 5, `interrupted`) fails as possibly partly applied, never as “nothing changed”', async () => {
    const r = rig({
      'task retry': {
        queued: true,
        exit: 5,
        stdout: { error: { code: 'E_ABORTED', message: 'the supervisor was halted' } },
      },
      'command show': {
        stdout: { id: 'x', state: 'interrupted', reason: 'halted while it was applied', queuedAt: null },
      },
    })
    const command = await retry(r)
    await until(() => r.service.get('p', command.id).state === 'failed', 'the command to end')
    const ended = r.service.get('p', command.id)
    expect(ended.result).toMatchObject({ code: 'interrupted' })
    expect(ended.result?.message).toMatch(
      /may be partly applied; check the item before you repeat it \(halted while it was applied\)/,
    )
    expect(ended.result?.message).not.toMatch(/nothing was changed/)
    expect(r.signals()).toEqual([])
  })

  it('ended 5 while Ratchet held it and its record cannot be read: unknown, never “nothing was changed” (lane R)', async () => {
    const r = rig({
      'task retry': {
        queued: true,
        exit: 5,
        stdout: { error: { code: 'E_ABORTED', message: 'the supervisor was halted' } },
      },
      'command show': { exit: 1, stdout: '' },
    })
    const command = await retry(r)
    await until(() => r.service.get('p', command.id).state === 'failed', 'the command to end')
    const ended = r.service.get('p', command.id)
    expect(ended.result).toMatchObject({ code: 'unknown' })
    expect(ended.result?.message).toBe("Ratchet's record of it could not be read: check the item before you repeat it")
    expect(ended.result?.message).not.toMatch(/nothing was changed/)
    // Not run again: what it did is not known.
    expect(r.calls().filter((argv) => argv[1] === 'retry')).toHaveLength(1)
  })

  it('stopping the server leaves a request in Ratchet’s inbox there: its child is not signalled, and the stop does not wait for it', async () => {
    const r = rig({ 'task retry': { queued: true, until: 'applied', stdout: OK_TASK } })
    const command = await retry(r)
    await until(
      () => r.service.get('p', command.id).waitingFor?.kind === 'inbox',
      'the command to be in Ratchet’s inbox',
    )
    const started = Date.now()
    await r.service.stop()
    expect(Date.now() - started).toBeLessThan(900)
    expect(r.signals()).toEqual([])
    expect(r.service.get('p', command.id)).toMatchObject({ state: 'waiting-lock', waitingFor: { kind: 'inbox' } })
  })
})

describe('after a restart, Ratchet’s record settles a command it held (FL-1)', () => {
  /** A command as a killed server left it: in Ratchet's inbox, its child gone. */
  function leftInInbox(dir: string, id: string): void {
    const store = new CommandStore(new DatabaseSync(join(dir, 'ui.sqlite')))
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
      createdAt: '2026-11-19T10:00:00.000Z',
    })
    store.update(id, {
      tries: 1,
      state: 'waiting-lock',
      pid: GONE,
      waitingFor: { kind: 'inbox', request: id, deferred: false, since: '2026-11-19T10:00:01.000Z' },
    })
  }

  it('applied while the server was down: done with the command’s own output, not run again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
    leftInInbox(dir, 'cmd-applied')
    const r = rig(
      {
        'command show': {
          stdout: {
            id: 'cmd-applied',
            state: 'applied',
            reason: null,
            queuedAt: '2026-11-19T10:00:01.000Z',
            outcome: { code: 0, stdout: JSON.stringify(OK_TASK), stderr: '' },
          },
        },
        'task retry': { stdout: OK_TASK },
      },
      { dir },
    )
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-applied')).toMatchObject({
      state: 'done',
      result: { outcome: 'ok', document: OK_TASK },
    })
    expect(r.calls().filter((argv) => argv[1] === 'retry')).toEqual([])
  })

  it('still deferred: waited for again with the same request id, which resumes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
    leftInInbox(dir, 'cmd-deferred')
    const r = rig(
      {
        'command show': {
          stdout: {
            id: 'cmd-deferred',
            state: 'deferred',
            reason: 'its try is in flight',
            queuedAt: '2026-11-19T10:00:01.000Z',
          },
        },
        'task retry': { stdout: OK_TASK },
      },
      { dir },
    )
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-deferred')).toMatchObject({ state: 'done', tries: 2 })
    expect(
      r
        .calls()
        .filter((argv) => argv[1] === 'retry')
        .map(requestOf),
    ).toEqual(['--request=cmd-deferred'])
    expect(r.signals()).toEqual([])
  })

  it('cut short while the server was down (`interrupted`): failed as possibly partly applied, not run again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
    leftInInbox(dir, 'cmd-cut')
    const r = rig(
      {
        'command show': { stdout: { id: 'cmd-cut', state: 'interrupted', reason: null, queuedAt: null } },
        'task retry': { stdout: OK_TASK },
      },
      { dir },
    )
    await r.service.start()
    await r.service.settled('p')
    expect(r.service.get('p', 'cmd-cut')).toMatchObject({ state: 'failed', result: { code: 'interrupted' } })
    expect(r.calls().filter((argv) => argv[1] === 'retry')).toEqual([])
  })

  it('withdrawn while the server was down: cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
    leftInInbox(dir, 'cmd-withdrawn')
    const r = rig(
      {
        'command show': {
          stdout: {
            id: 'cmd-withdrawn',
            state: 'refused',
            reason: 'withdrawn by ui:owner',
            queuedAt: null,
            outcome: { code: 5, stdout: '', stderr: 'ratchet: withdrawn' },
          },
        },
      },
      { dir },
    )
    await r.service.start()
    expect(r.service.get('p', 'cmd-withdrawn')).toMatchObject({ state: 'cancelled', result: { code: 'cancelled' } })
  })
})

describe('the journal’s answer about a request (FL-1 events)', () => {
  it('a request only queued, deferred or refused did not make its change; the command’s own event says it did', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-inbox-'))
    const r = rig(
      {
        journal: [
          {
            stdout: {
              events: [
                { seq: 7, type: 'command.queued', request: 'q1' },
                { seq: 8, type: 'command.deferred', request: 'q1' },
                { seq: 9, type: 'command.refused', request: 'q1', code: 3 },
              ],
              next: null,
              last: 9,
            },
          },
          {
            stdout: {
              events: [
                { seq: 7, type: 'command.queued', request: 'q1' },
                { seq: 8, type: 'human.action', action: 'task.retry', request: 'q1' },
                { seq: 9, type: 'command.applied', request: 'q1', code: 0 },
              ],
              next: null,
              last: 9,
            },
          },
        ],
      },
      { dir },
    )
    const probe = cliProbe(() =>
      createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_SCRIPT: join(dir, 'script.json') } }),
    )
    expect(await probe.findRequest(r.project, 'q1')).toBeNull()
    expect(await probe.findRequest(r.project, 'q1')).toMatchObject({ seq: 8, type: 'human.action' })
  })
})
