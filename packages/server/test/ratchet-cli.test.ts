import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildArgv,
  classifyExit,
  createRatchetCli,
  ObserveOnlyError,
  type RatchetProject,
  ratchetEnv,
  readVersion,
  vendoredEntry,
} from '../src/ratchet/cli.ts'
import { createSandbox, type Sandbox, until } from './helpers/sandbox.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url))

describe('ratchet/cli.ts against a sandbox (WP D1.1, D1.3)', () => {
  let sandbox: Sandbox
  const cli = createRatchetCli({ entry: vendoredEntry() })

  beforeAll(() => {
    sandbox = createSandbox({ workerSeconds: 30 })
  })
  afterAll(() => sandbox.dispose())

  it('D1.1 maps a successful command to ok with its document', async () => {
    const run = await cli.run(sandbox.project, { command: ['status'] })
    expect(run.outcome).toBe('ok')
    expect(run.exitCode).toBe(0)
    expect(run.document).toMatchObject({ tick: 0, halted: null })
    expect(run.argv).toContain('--json')
  })

  it('D1.1 maps exit 3 to refused and keeps Ratchet’s code and message', async () => {
    const run = await cli.run(sandbox.project, { command: ['task', 'retry'], positionals: ['NOPE'], wait: 0 })
    expect(run).toMatchObject({ outcome: 'refused', exitCode: 3, code: 'E_NOT_FOUND_TASK' })
    expect(run.message).toContain('NOPE')
  })

  it('D1.1 maps exit 4 to no and keeps the document (the task was stored as rejected)', async () => {
    const run = await cli.run(sandbox.project, {
      command: ['task', 'add'],
      options: { id: 'ALREADY', title: 'Already true', goal: 'nothing', check: 'true' },
      wait: 30,
    })
    expect(run).toMatchObject({ outcome: 'no', exitCode: 4 })
    expect(run.document).toMatchObject({ tasks: [{ taskId: 'ALREADY', status: 'rejected' }] })
  })

  it('D1.1 maps exit 2 to stopped (a stoppable command while paused)', async () => {
    expect((await cli.run(sandbox.project, { command: ['pause'] })).outcome).toBe('ok')
    const run = await cli.run(sandbox.project, { command: ['sync'], wait: 0 })
    expect(run).toMatchObject({ outcome: 'stopped', exitCode: 2, code: 'E_PAUSED' })
    expect((await cli.run(sandbox.project, { command: ['resume'] })).outcome).toBe('ok')
  })

  it('D1.3 passes free text that looks like options as text', async () => {
    const run = await cli.run(sandbox.project, { command: ['note'], positionals: ['--retry -h --json'] })
    expect(run.outcome).toBe('ok')
    expect(run.document).toMatchObject({ text: '--retry -h --json', from: 'human' })
    const titled = await cli.run(sandbox.project, {
      command: ['task', 'add'],
      options: { id: 'DASHED', title: '--supersede', goal: '-h', check: 'sh test/check.sh DASHED' },
      wait: 30,
    })
    expect(titled.outcome).toBe('ok')
    const shown = await cli.run(sandbox.project, { command: ['task', 'show'], positionals: ['DASHED'] })
    expect(shown.document).toMatchObject({ title: '--supersede', goal: '-h' })
  })

  it('D1.1 maps a command interrupted while it waits for the lock to interrupted, with no document', async () => {
    // A slow task keeps the cycle (and so the lock) busy while the command waits.
    const added = sandbox.ratchet([
      'task',
      'add',
      '--id',
      'SLOW1',
      '--title',
      'slow',
      '--goal',
      'g',
      '--check',
      'sh test/check.sh SLOW1',
    ])
    expect(added.code).toBe(0)
    const tick = sandbox.tick()
    await until(
      () => sandbox.journal().some((e) => e.type === 'attempt.start' && e.taskId === 'SLOW1'),
      'the slow worker to start',
    )
    const controller = new AbortController()
    const waiting = cli.run(
      sandbox.project,
      { command: ['task', 'retry'], positionals: ['DASHED'], wait: 60 },
      { signal: controller.signal },
    )
    const waitingDir = join(sandbox.stateDir, 'waiting')
    await until(() => existsSync(waitingDir) && readdirSync(waitingDir).length > 0, 'the command to wait for the lock')
    controller.abort()
    const run = await waiting
    expect(run).toMatchObject({ outcome: 'interrupted', exitCode: 5, document: null })
    // End the cycle quickly: stop kills the running worker at the next poll.
    expect((await cli.run(sandbox.project, { command: ['halt'], positionals: ['test over'] })).outcome).toBe('ok')
    await tick.done
    expect((await cli.run(sandbox.project, { command: ['unhalt'] })).outcome).toBe('ok')
  }, 30_000)

  it('D1.4 the vendored Ratchet reports its capabilities (CORE-0)', async () => {
    const version = await cli.version()
    expect(version.baseline).toBe(false)
    expect(version.capabilities).toEqual(expect.arrayContaining(['capabilities', 'actor', 'json.v2']))
    expect(version.version).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('D1.1 maps an internal error (Ratchet cannot even start) to internal', async () => {
    const broken = createRatchetCli({ entry: join(sandbox.dir, 'missing', 'ratchet.mjs') })
    const run = await broken.run(sandbox.project, { command: ['status'] })
    expect(run).toMatchObject({ outcome: 'internal', exitCode: 1, code: 'E_INTERNAL' })
    const noNode = createRatchetCli({ entry: vendoredEntry(), node: join(sandbox.dir, 'no-node') })
    expect(await noNode.run(sandbox.project, { command: ['status'] })).toMatchObject({
      outcome: 'internal',
      code: 'E_SPAWN',
    })
  })
})

describe('ratchet/cli.ts with a recording fake binary (WP D1.2, D1.4; TESTING §4.2)', () => {
  let dir: string
  let record: string
  const project = (mode: 'observe' | 'operate'): RatchetProject => ({
    id: 'fake-00000000',
    repo: '/nonexistent/repo',
    stateDir: '/nonexistent/repo/.ratchet',
    mode,
    cacheHome: '/nonexistent/cache',
  })
  const fake = (env: Record<string, string>) =>
    createRatchetCli({
      entry: FAKE,
      env: { ...process.env, FAKE_RECORD: record, ...env, RATCHET_STATE: '/x', GIT_DIR: '/y' },
    })
  const calls = () =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-fake-'))
    record = join(dir, 'calls.jsonl')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('D1.2 refuses an observe-only project before spawning anything', async () => {
    const cli = fake({})
    await expect(cli.run(project('observe'), { command: ['pause'] })).rejects.toBeInstanceOf(ObserveOnlyError)
    expect(calls()).toEqual([])
  })

  it('starts Ratchet with argv only, without GIT_* and RATCHET_*, with the sandbox cache (ruling 1)', async () => {
    const cli = fake({ FAKE_STDOUT: '{"paused":true,"changed":true}' })
    const run = await cli.run(project('operate'), { command: ['pause'] })
    expect(run.outcome).toBe('ok')
    const [call] = calls()
    expect(call.argv).toEqual(['pause', '--repo=/nonexistent/repo', '--state=/nonexistent/repo/.ratchet', '--json'])
    expect(call.env.filter((name: string) => name.startsWith('GIT_') || name.startsWith('RATCHET_'))).toEqual([])
    expect(call.cache).toBe('/nonexistent/cache')
  })

  it('D1.4 reads capabilities from version --json, and the baseline when a release reports none', async () => {
    const modern = fake({
      FAKE_STDOUT: '{"version":"0.1.0","commit":"abc","capabilities":["capabilities","task.tell"]}',
    })
    expect(await modern.version()).toEqual({
      version: '0.1.0',
      commit: 'abc',
      capabilities: ['capabilities', 'task.tell'],
      baseline: false,
    })
    const old = fake({ FAKE_STDOUT: '{"version":"0.1.0"}' })
    expect(await old.version()).toEqual({ version: '0.1.0', commit: null, capabilities: [], baseline: true })
    const broken = fake({ FAKE_EXIT: '3', FAKE_STDOUT: '{"error":{"code":"E_USAGE","message":"unknown command"}}' })
    expect((await broken.version()).baseline).toBe(true)
  })
})

describe('ratchet/cli.ts pure parts', () => {
  it('builds options as --name=value so a value starting with - stays a value, and free text after --', () => {
    const argv = buildArgv(
      { repo: '/r', stateDir: '/r/.ratchet' },
      {
        command: ['decide'],
        options: { retry: true, supersede: false, accept: ['a', '-b'] },
        positionals: ['E1', '--apply'],
        wait: 5,
      },
    )
    expect(argv).toEqual([
      'decide',
      '--retry',
      '--accept=a',
      '--accept=-b',
      '--repo=/r',
      '--state=/r/.ratchet',
      '--json',
      '--wait=5',
      '--',
      'E1',
      '--apply',
    ])
  })

  it('refuses option names the launcher owns and command words that are not words', () => {
    const where = { repo: '/r', stateDir: '/s' }
    expect(() => buildArgv(where, { command: ['status'], options: { repo: '/elsewhere' } })).toThrow()
    expect(() => buildArgv(where, { command: ['--help'] })).toThrow()
    expect(() => buildArgv(where, { command: ['status'], options: { 'x y': '1' } })).toThrow()
  })

  it('classifies every exit code', () => {
    expect(classifyExit(0, '{"ok":1}', '').outcome).toBe('ok')
    expect(classifyExit(3, '{"error":{"code":"E_LOCK_BUSY","message":"held"}}', '').outcome).toBe('lock-busy')
    expect(classifyExit(3, '', 'ratchet: no task with id "X"\n')).toMatchObject({
      outcome: 'refused',
      message: 'no task with id "X"',
    })
    expect(classifyExit(2, '{"error":{"code":"E_HALTED","message":"halted"}}', '').outcome).toBe('stopped')
    expect(classifyExit(5, '', '').outcome).toBe('interrupted')
    expect(classifyExit(1, '', 'ratchet: internal error: boom\n')).toMatchObject({
      outcome: 'internal',
      code: 'E_INTERNAL',
    })
    expect(classifyExit(null, '', '').outcome).toBe('internal')
  })

  it('reads a version document defensively', () => {
    expect(readVersion({ outcome: 'ok', document: { version: '0.1.0', capabilities: ['x', 1] } }).baseline).toBe(true)
    expect(readVersion({ outcome: 'internal', document: null })).toEqual({
      version: null,
      commit: null,
      capabilities: [],
      baseline: true,
    })
  })

  it("leaves out the markers of an agent: every command the server runs is a person's (NX-21)", () => {
    const agent = {
      CLAUDECODE: '1',
      AI_AGENT: 'claude-code',
      DSH_SHELL: '1',
      DSH_SESSION_ID: 's',
      CODEX_TOOL_CALL_ID: 'c',
    }
    expect(ratchetEnv({ PATH: '/bin', ...agent }, null)).toEqual({ PATH: '/bin' })
    expect(ratchetEnv({ PATH: '/bin', ...agent }, null, { CLAUDECODE: '1' })).toEqual({ PATH: '/bin', CLAUDECODE: '1' })
  })

  it('strips GIT_* and RATCHET_* from the environment', () => {
    expect(ratchetEnv({ PATH: '/bin', GIT_DIR: 'x', RATCHET_STATE: 'y', HOME: '/h' }, '/c')).toEqual({
      PATH: '/bin',
      HOME: '/h',
      XDG_CACHE_HOME: '/c',
    })
  })
})
