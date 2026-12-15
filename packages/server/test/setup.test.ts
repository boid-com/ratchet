/**
 * WP B9, the New project wizard (PRJ-4), through HTTP against the vendored Ratchet in temporary folders.
 * Agents are never started: `doctor` only looks for the runner's program, so a fake `claude` on the PATH
 * stands in. The schedule is installed with a fake `systemctl` into a systemd folder inside the temporary
 * directory (ruling 2); nothing is written under the user's own configuration.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SetupInspection, SetupRun, SetupSession, SetupStep } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningServer, startServer } from '../src/app.ts'
import { sandboxCacheHome } from '../src/commands/module.ts'
import { setupModule } from '../src/setup/module.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Place {
  root: string
  repo: string
  systemctlLog: string
  server: RunningServer
}

/** A temporary folder with fake `claude` and `systemctl` programs, and a server with the setup module. */
async function place({ systemdInside = true } = {}): Promise<Place> {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-setup-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const systemctlLog = join(root, 'systemctl.log')
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$@" >> '${systemctlLog}'\nexit 0\n`)
  chmodSync(join(bin, 'claude'), 0o755)
  chmodSync(join(bin, 'systemctl'), 0o755)
  // Outside the sandbox but still temporary: if the guard failed, nothing would reach the user's own folder.
  const elsewhere = mkdtempSync(join(tmpdir(), 'ratchet-ui-setup-elsewhere-'))
  cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_CONFIG_HOME: systemdInside ? join(root, 'config') : elsewhere,
  }
  const server = await startServer({
    port: 0,
    user: 'tester',
    modules: [setupModule({ dataDir: join(root, 'data'), cacheHomeFor: (repo) => sandboxCacheHome({ repo }), env })],
    projects: { get: () => null, list: () => [] },
  })
  cleanups.push(() => server.close())
  return { root, repo: join(root, 'repo'), systemctlLog, server }
}

async function post(p: Place, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${p.server.url}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function start(p: Place, path = p.repo): Promise<SetupSession> {
  const answer = await post(p, '/setup', { path })
  expect(answer.status, JSON.stringify(answer.body)).toBe(201)
  return answer.body.session as SetupSession
}

/** Run a step; answers the step's latest run. */
async function step(p: Place, session: SetupSession, name: SetupStep, input: unknown = {}): Promise<SetupRun> {
  const answer = await post(p, `/setup/${session.id}/${name}`, input)
  expect(answer.status, JSON.stringify(answer.body)).toBe(200)
  // The answer comes once the step has finished: nothing is running any more.
  expect((answer.body.session as SetupSession).running).toBeNull()
  const run = (answer.body.session as SetupSession).runs.find((r) => r.step === name)
  if (!run) throw new Error(`no run of ${name}`)
  return run
}

const GOAL = { kind: 'goal', text: '# Goal\n\nA small library that adds and multiplies numbers, with tests.\n' }
const CONFIGURE = {
  regression: 'true',
  format: 'exit',
  setup: '',
  protected: ['test/**'],
  worker: 'claude-haiku',
  reviewer: null,
}

function git(repo: string, ...args: string[]) {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' })
}

describe('WP B9: the New project wizard', () => {
  it('B9.1 creates a project end to end in a new folder: every step shows its real command and result, doctor passes, the schedule is installed', async () => {
    const p = await place()
    const session = await start(p)
    expect(session.plan).toBe('create')
    expect(session.steps).toEqual(['repository', 'init', 'goal', 'configure', 'doctor', 'schedule'])
    expect(session.canSetGoal).toBe(true)

    const repository = await step(p, session, 'repository')
    expect(repository.ok).toBe(true)
    expect(repository.command.slice(0, 2)).toEqual(['git', 'init'])
    expect(existsSync(join(p.repo, '.git'))).toBe(true)

    const init = await step(p, session, 'init', { mainBranch: 'main' })
    expect(init.ok).toBe(true)
    expect(init.command).toEqual(['ratchet', 'init', '--main=main', '--wait=30'])
    expect((init.result.document as { created: string[] }).created).toContain('config.json')

    const goal = await step(p, session, 'goal', GOAL)
    expect(goal.ok).toBe(true)
    expect(goal.command.slice(0, 3)).toEqual(['ratchet', 'goal', 'set'])
    expect(goal.command).toContain('--approve')
    expect(readFileSync(join(p.repo, '.ratchet', 'GOAL.md'), 'utf8')).toBe(GOAL.text)

    const configure = await step(p, session, 'configure', CONFIGURE)
    expect(configure.ok, JSON.stringify(configure.result)).toBe(true)
    const config = JSON.parse(readFileSync(join(p.repo, '.ratchet', 'config.json'), 'utf8'))
    expect(config.runners.worker).toMatchObject({ preset: 'claude', model: 'claude-haiku-5-5' })
    expect(config.roles.worker).toEqual(['worker'])
    expect(config.project.protected).toEqual(['test/**'])
    expect(config.execution).toMatchObject({ backend: 'process', key: '' })

    const doctor = await step(p, session, 'doctor')
    expect(doctor.ok, JSON.stringify(doctor.checks?.filter((c) => c.status === 'fail'))).toBe(true)
    expect(doctor.checks?.find((c) => c.id === 'goal')?.status).toBe('pass')
    expect(doctor.checks?.find((c) => c.id === 'regression-run')?.status).toBe('pass')
    // The work root is inside the temporary folder (ruling 1), never the user's cache.
    expect(doctor.checks?.find((c) => c.id === 'work-root')?.detail).toContain(p.root)

    const schedule = await step(p, session, 'schedule', { intervalSec: 60 })
    expect(schedule.ok, JSON.stringify(schedule.result)).toBe(true)
    const unit = join(p.root, 'config', 'systemd', 'user', `ratchet-tick-${session.projectId}.timer`)
    expect(existsSync(unit)).toBe(true)
    expect(readFileSync(p.systemctlLog, 'utf8')).toContain(
      `--user enable --now ratchet-tick-${session.projectId}.timer`,
    )
  }, 60_000)

  it('B9.2 a failing step shows Ratchet’s reason in its words and can be run again once fixed', async () => {
    const p = await place()
    mkdirSync(p.repo)
    writeFileSync(join(p.repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }))
    git(p.repo, 'init', '-q', '-b', 'trunk')
    git(p.repo, 'add', '-A')
    git(p.repo, 'commit', '-q', '-m', 'start')

    const inspected = (await (
      await fetch(`${p.server.url}/api/setup/inspect?path=${encodeURIComponent(p.repo)}`)
    ).json()) as SetupInspection
    expect(inspected).toMatchObject({ plan: 'existing', branch: 'trunk', hasCommit: true, problem: null })
    expect(inspected.suggested).toMatchObject({ regression: 'npm test', setup: 'npm install' })
    expect(inspected.suggested.protected).toContain('package.json')

    const session = await start(p)
    expect(session.steps[0]).toBe('init')
    expect((await step(p, session, 'init', { mainBranch: 'trunk' })).ok).toBe(true)

    const tooLong = await step(p, session, 'goal', { kind: 'goal', text: `# Goal\n\n${'x'.repeat(5000)}` })
    expect(tooLong.ok).toBe(false)
    expect(tooLong.result.code).toBe('E_USAGE_GOAL')
    expect(tooLong.result.message).toMatch(/more than brief\.goalMaxChars/)
    expect((await step(p, session, 'goal', GOAL)).ok).toBe(true)

    expect((await step(p, session, 'configure', { ...CONFIGURE, regression: 'false' })).ok).toBe(true)
    const failing = await step(p, session, 'doctor')
    expect(failing.ok).toBe(false)
    expect(failing.result.outcome).toBe('no')
    expect(failing.checks?.find((c) => c.id === 'regression-run')).toMatchObject({ status: 'fail' })

    expect((await step(p, session, 'configure', CONFIGURE)).ok).toBe(true)
    const passing = await step(p, session, 'doctor')
    expect(passing.ok, JSON.stringify(passing.checks?.filter((c) => c.status === 'fail'))).toBe(true)
    const shown = (await (await fetch(`${p.server.url}/api/setup/${session.id}`)).json()) as { session: SetupSession }
    expect(shown.session.runs.find((r) => r.step === 'doctor')?.ok).toBe(true)
  }, 60_000)

  it('B9.7 a goal or brief that names Ratchet’s records or held-out checks is refused in words, and nothing runs', async () => {
    const p = await place()
    const session = await start(p)
    await step(p, session, 'repository')
    await step(p, session, 'init', { mainBranch: 'main' })
    const template = readFileSync(join(p.repo, '.ratchet', 'GOAL.md'), 'utf8')
    const goal = await step(p, session, 'goal', { kind: 'goal', text: '# Goal\n\nKeep the heldout checks passing.' })
    expect(goal.ok).toBe(false)
    expect(goal.result).toMatchObject({ outcome: 'refused', code: 'trespass', exitCode: null })
    expect(goal.result.message).toMatch(/names "heldout"\. An agent that repeats it is stopped at once/)
    const brief = await step(p, session, 'goal', {
      kind: 'discovery',
      brief: `A shop. Notes live in ${join(p.repo, '.ratchet')}/notes.`,
    })
    expect(brief.ok).toBe(false)
    expect(brief.result.message).toMatch(/^The brief names /)
    expect(readFileSync(join(p.repo, '.ratchet', 'GOAL.md'), 'utf8')).toBe(template)
    expect(existsSync(join(p.repo, '.ratchet', 'goal.lock.json'))).toBe(false)
  }, 60_000)

  it('B9.3 starts discovery from a brief instead of a goal', async () => {
    const p = await place()
    const session = await start(p)
    await step(p, session, 'repository')
    await step(p, session, 'init', { mainBranch: 'main' })
    const discovery = await step(p, session, 'goal', { kind: 'discovery', brief: 'A shop for second-hand bicycles.' })
    expect(discovery.ok, JSON.stringify(discovery.result)).toBe(true)
    expect(discovery.command.slice(0, 3)).toEqual(['ratchet', 'discovery', 'start'])
    expect(existsSync(join(p.repo, '.ratchet', 'goal.lock.json'))).toBe(false)
  }, 60_000)

  it('B9.4 never starts where a Ratchet project lives, nor in a folder of files that is not a repository', async () => {
    const p = await place()
    const session = await start(p)
    await step(p, session, 'repository')
    await step(p, session, 'init', { mainBranch: 'main' })
    const other = await place()
    const existing = await post(other, '/setup', { path: p.repo })
    expect(existing.status).toBe(400)
    expect((existing.body.error as { message: string }).message).toMatch(/A Ratchet project already lives here/)

    const files = join(other.root, 'files')
    mkdirSync(files)
    writeFileSync(join(files, 'notes.txt'), 'x')
    const plain = await post(other, '/setup', { path: files })
    expect(plain.status).toBe(400)
    expect((plain.body.error as { message: string }).message).toMatch(/not a git repository/)
    expect((await post(other, '/setup', { path: 'relative/path' })).status).toBe(400)
  }, 60_000)

  it('B9.8 a Ratchet without goal set offers discovery only; a goal is refused in words and nothing runs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-setup-old-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const ran: string[][] = []
    const ok = { outcome: 'ok', exitCode: 0, code: null, message: null, document: {}, stderrTail: '', ms: 1 } as const
    const cli = {
      entry: '/nowhere/ratchet.mjs',
      run: async (_project: unknown, call: { command: readonly string[] }) => {
        ran.push([...call.command])
        return { ...ok, argv: [...call.command] }
      },
      version: async () => ({ version: '0.1.0', commit: null, capabilities: ['capabilities'], baseline: false }),
    }
    const server = await startServer({
      port: 0,
      user: 'tester',
      modules: [setupModule({ dataDir: join(root, 'data'), cacheHomeFor: (repo) => sandboxCacheHome({ repo }), cli })],
      projects: { get: () => null, list: () => [] },
    })
    cleanups.push(() => server.close())
    const p = { root, repo: join(root, 'repo'), systemctlLog: join(root, 'none'), server }
    const session = await start(p)
    expect(session.canSetGoal).toBe(false)
    await step(p, session, 'repository')
    await step(p, session, 'init', { mainBranch: 'main' })
    const goal = await step(p, session, 'goal', GOAL)
    expect(goal.ok).toBe(false)
    expect(goal.result).toMatchObject({ outcome: 'refused', code: 'missing_capability', exitCode: null })
    expect(goal.result.message).toMatch(/Start discovery from a brief instead/)
    expect(ran).toEqual([['init']])
    const discovery = await step(p, session, 'goal', { kind: 'discovery', brief: 'A shop for bicycles.' })
    expect(discovery.ok).toBe(true)
    expect(ran.at(-1)).toEqual(['discovery', 'start'])
  })

  it('B9.5 runs the steps in order, one at a time', async () => {
    const p = await place()
    const session = await start(p)
    const early = await post(p, `/setup/${session.id}/doctor`, {})
    expect(early.status).toBe(409)
    expect((early.body.error as { message: string }).message).toMatch(/earlier steps/)
    const bad = await post(p, `/setup/${session.id}/init`, { mainBranch: 'no spaces' })
    expect(bad.status).toBe(400)
    expect((await post(p, `/setup/${session.id}/nothing`, {})).status).toBe(404)
    expect((await post(p, '/setup/unknown/init', { mainBranch: 'main' })).status).toBe(404)
  })

  it('B9.6 a sandbox’s schedule is refused unless its systemd folder is inside the sandbox; systemctl never runs', async () => {
    const p = await place({ systemdInside: false })
    const session = await start(p)
    await step(p, session, 'repository')
    await step(p, session, 'init', { mainBranch: 'main' })
    await step(p, session, 'goal', GOAL)
    await step(p, session, 'configure', CONFIGURE)
    expect((await step(p, session, 'doctor')).ok).toBe(true)
    const schedule = await step(p, session, 'schedule', { intervalSec: 60 })
    expect(schedule.ok).toBe(false)
    expect(schedule.result).toMatchObject({ outcome: 'refused', code: 'sandbox', exitCode: null })
    expect(existsSync(p.systemctlLog)).toBe(false)
  }, 60_000)
})
