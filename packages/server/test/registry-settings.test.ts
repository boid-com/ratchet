import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ProjectsResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { RatchetCli, RatchetProject } from '../src/ratchet/cli.ts'
import { ratchetEnv } from '../src/ratchet/cli.ts'
import { projectId } from '../src/ratchet/paths.ts'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'
import { connect } from './support/ws-client.ts'

// STEERING 00:10 (the project record's `ratchet` block), RULINGS 11 (explicit session roots), and
// var/night/issues/r-capabilities-come-from-the-wrong-release.md (the schedule's entry point).

const CACHE_MARK = 'cache-home-PLANTED-4c1d'
const ENV_NAME = 'RATCHET_UI_TEST_PLANTED'
const ENV_VALUE = 'env-value-PLANTED-9e7a'

interface Wire {
  project: {
    id: string
    mode: string
    ratchet: { cli: string | null; schedule: string | null }
    scheduleUnit: string | null
    sessionsRoots?: string[]
  }
}

let test: TestUi
let fixture: ReturnType<typeof copyFixture>
afterEach(async () => {
  await test?.close()
  fixture?.dispose()
})

const post = (body: unknown) =>
  fetch(`${test.url}/api/projects`, { method: 'POST', headers: WRITE, body: JSON.stringify(body) })
const patch = (id: string, body: unknown) =>
  fetch(`${test.url}/api/projects/${id}`, { method: 'PATCH', headers: WRITE, body: JSON.stringify(body) })

/** A file that stands for a Ratchet release's entry point. */
function entryPoint(root: string, release: string): string {
  const entry = join(root, release, 'ratchet', 'bin', 'ratchet.mjs')
  mkdirSync(join(entry, '..'), { recursive: true })
  writeFileSync(entry, '// a stand-in; never run\n')
  return entry
}

/** A Ratchet that records the project each invocation is for and runs nothing. */
function recordingCli(seen: { entry: string; project: RatchetProject }[]): (entry: string) => RatchetCli {
  return (entry) => ({
    entry,
    run: async (project) => {
      seen.push({ entry, project })
      return { outcome: 'ok', exitCode: 0, code: null, message: null, document: {}, stderrTail: '', ms: 1, argv: [] }
    },
    version: async () => ({ version: null, commit: null, capabilities: [], baseline: true }),
  })
}

describe('a project record says how its Ratchet processes start, and which session stores to read', () => {
  it('stores entry point, cache home, environment and session roots; hands them to the server side only', async () => {
    const seen: { entry: string; project: RatchetProject }[] = []
    test = await startTestUi({ commands: { cliFor: recordingCli(seen) } })
    fixture = copyFixture()
    mkdirSync(join(fixture.repo, '.git'))
    const entry = entryPoint(test.root, 'release-1')
    const cacheHome = join(test.root, CACHE_MARK)
    const sessions = join(fixture.repo, 'dsh-sessions')

    const added = await post({
      repo: fixture.repo,
      stateDir: fixture.stateDir,
      mode: 'operate',
      sessionsRoots: [sessions, sessions],
      ratchet: { entry, cacheHome, env: { [ENV_NAME]: ENV_VALUE } },
    })
    expect(added.status).toBe(201)
    const addedText = await added.text()
    const { project } = JSON.parse(addedText) as Wire
    expect(project.ratchet.cli).toBe(entry)
    expect(project.sessionsRoots).toEqual([sessions])

    // Server side: the registry's context carries all of it, and the reader may read the session store.
    const context = test.ui.registry.get(project.id)
    expect(context?.ratchet).toEqual({ entry, cacheHome, env: { [ENV_NAME]: ENV_VALUE } })
    expect(context?.files.roots).toContain(sessions)
    expect((await context?.files.list(sessions))?.length).toBeGreaterThan(0)

    // The commands module starts this project's Ratchet with exactly these settings.
    const issued = await fetch(`${test.url}/api/projects/${project.id}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ action: 'note.add', params: { text: 'hello' } }),
    })
    expect(issued.status).toBe(202)
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(0)
    expect(seen[0]?.entry).toBe(entry)
    expect(seen[0]?.project).toMatchObject({ cacheHome, env: { [ENV_NAME]: ENV_VALUE }, mode: 'operate' })

    // Browser side: of the process settings only the entry point's path is ever sent.
    const client = await connect(test.url)
    client.send({ t: 'sub', id: 1, topic: { k: 'projects' } })
    client.send({ t: 'sub', id: 2, topic: { k: 'project', p: project.id } })
    await client.next((frame) => frame.t === 'snap' && frame.id === 1)
    await client.next((frame) => frame.t === 'snap' && frame.id === 2)
    const patched = await patch(project.id, { name: 'renamed' })
    await client.next((frame) => frame.t === 'delta' && JSON.stringify(frame.changes).includes('renamed'))
    const sent = [
      addedText,
      await patched.text(),
      await (await fetch(`${test.url}/api/projects`)).text(),
      await (await fetch(`${test.url}/api/projects/${project.id}`)).text(),
      await (await fetch(`${test.url}/api/projects/candidates`)).text(),
      await (await fetch(`${test.url}/api/projects/${project.id}/commands`)).text(),
      JSON.stringify(client.frames),
    ].join('\n')
    client.close()
    expect(sent).toContain(entry)
    // (The work root Ratchet derives from the cache home is part of the project record; nothing else names it.)
    const workRoot = context?.project.workRoot ?? ''
    expect(workRoot).toContain(join(cacheHome, 'ratchet'))
    const beyondWorkRoot = sent.replaceAll(workRoot, '')
    for (const planted of [CACHE_MARK, ENV_NAME, ENV_VALUE, 'cacheHome']) {
      expect(beyondWorkRoot.includes(planted), planted).toBe(false)
    }

    // Across a restart.
    await test.stop()
    const { startRatchetUi } = await import('../src/compose.ts')
    const again = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        requireLogin: false,
        observeOnly: false,
        dataDir: test.dataDir,
        previewPort: null,
        user: 'tester',
        allowedHosts: [],
      },
      candidates: { systemdDirs: [], searchRoots: [] },
      webRoot: join(test.root, 'web'),
    })
    try {
      const restored = again.registry.get(project.id)
      expect(restored?.ratchet).toEqual({ entry, cacheHome, env: { [ENV_NAME]: ENV_VALUE } })
      expect(restored?.project).toMatchObject({ name: 'renamed', sessionsRoots: [sessions], mode: 'operate' })
      expect(restored?.files.roots).toContain(sessions)
    } finally {
      await again.close()
    }
  }, 30_000)

  it('a change names the settings it replaces and keeps the others; what cannot work is refused', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    const entry = entryPoint(test.root, 'release-1')
    const other = entryPoint(test.root, 'release-2')
    const { project } = (await (
      await post({ repo: fixture.repo, stateDir: fixture.stateDir, ratchet: { entry, env: { A: '1' } } })
    ).json()) as Wire
    const settings = () => test.ui.registry.get(project.id)?.ratchet

    expect((await patch(project.id, { ratchet: { cacheHome: '/var/cache/elsewhere' } })).status).toBe(200)
    expect(settings()).toEqual({ entry, cacheHome: '/var/cache/elsewhere', env: { A: '1' } })
    const changed = (await (await patch(project.id, { ratchet: { entry: other, env: {} } })).json()) as Wire
    expect(changed.project.ratchet.cli).toBe(other)
    expect(settings()).toEqual({ entry: other, cacheHome: '/var/cache/elsewhere', env: {} })
    // Null goes back to the default: the server's own Ratchet, the user's own cache.
    expect((await patch(project.id, { ratchet: { entry: null, cacheHome: null } })).status).toBe(200)
    expect(settings()).toEqual({ entry: null, cacheHome: null, env: {} })

    for (const refused of [
      { ratchet: { entry: join(test.root, 'no-such-release', 'bin', 'ratchet.mjs') } },
      { ratchet: { entry: 'relative/bin/ratchet.mjs' } },
      { ratchet: { entry: test.root } },
      { ratchet: { cacheHome: 'relative/cache' } },
      { ratchet: { env: { 'NOT A NAME': 'x' } } },
      { ratchet: { env: { A: 1 } } },
      { ratchet: { command: 'rm' } },
    ]) {
      const response = await patch(project.id, refused)
      expect(response.status, JSON.stringify(refused)).toBe(400)
    }
    expect(settings()).toEqual({ entry: null, cacheHome: null, env: {} })

    const second = copyFixture()
    try {
      for (const refused of [
        { sessionsRoots: ['dsh-sessions'] },
        { sessionsRoots: [join(second.repo, 'no-such-store')] },
        { sessionsRoots: [join(second.repo, 'FREEZE.json')] },
        { ratchet: { entry: join(second.repo, 'missing.mjs') } },
      ]) {
        const response = await post({ repo: second.repo, stateDir: second.stateDir, ...refused })
        expect(response.status, JSON.stringify(refused)).toBe(400)
      }
      const list = (await (await fetch(`${test.url}/api/projects`)).json()) as ProjectsResponse
      expect(list.projects.map((item) => item.project.id)).toEqual([project.id])
    } finally {
      second.dispose()
    }
  }, 30_000)

  it('a directory without a git repository can be observed and never operated', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    const refused = await post({ repo: fixture.repo, stateDir: fixture.stateDir, mode: 'operate' })
    expect(refused.status).toBe(400)
    expect(JSON.stringify(await refused.json())).toContain('not a git repository')

    const added = await post({ repo: fixture.repo, stateDir: fixture.stateDir })
    expect(added.status).toBe(201)
    const { project } = (await added.json()) as Wire
    expect(project.mode).toBe('observe')
    expect((await patch(project.id, { mode: 'operate' })).status).toBe(400)
    expect(test.ui.registry.get(project.id)?.mode).toBe('observe')

    mkdirSync(join(fixture.repo, '.git'))
    expect((await patch(project.id, { mode: 'operate' })).status).toBe(200)
    expect(test.ui.registry.get(project.id)?.mode).toBe('operate')
  }, 30_000)

  it('names the Ratchet release the schedule runs, from the unit and its drop-ins as they are now', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    const { project } = (await (await post({ repo: fixture.repo, stateDir: fixture.stateDir })).json()) as Wire
    expect(project).toMatchObject({ scheduleUnit: null, ratchet: { cli: null, schedule: null } })

    // The schedule is installed afterwards, then moved to another release by a drop-in (as a running project's is).
    const systemd = join(test.root, 'systemd')
    const unit = `ratchet-tick-${project.id}.service`
    writeFileSync(
      join(systemd, unit),
      `[Service]\nType=oneshot\nExecStart=/usr/bin/node /opt/first/ratchet/bin/ratchet.mjs tick --repo ${fixture.repo}\n`,
    )
    mkdirSync(join(systemd, `${unit}.d`))
    writeFileSync(
      join(systemd, `${unit}.d`, 'release.conf'),
      `[Service]\nExecStart=\nExecStart=/usr/bin/node "/opt/second release/ratchet/bin/ratchet.mjs" tick --repo ${fixture.repo}\n`,
    )
    writeFileSync(join(systemd, `ratchet-tick-${project.id}.timer`), '[Timer]\nOnUnitInactiveSec=5s\n')
    // Enabled, as `systemctl --user enable` leaves it: a link in timers.target.wants.
    mkdirSync(join(systemd, 'timers.target.wants'))
    symlinkSync(
      join(systemd, `ratchet-tick-${project.id}.timer`),
      join(systemd, 'timers.target.wants', `ratchet-tick-${project.id}.timer`),
    )
    await test.stop()
    const { startRatchetUi } = await import('../src/compose.ts')
    const again = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        requireLogin: false,
        observeOnly: false,
        dataDir: test.dataDir,
        previewPort: null,
        user: 'tester',
        allowedHosts: [],
      },
      candidates: { systemdDirs: [systemd], searchRoots: [] },
      webRoot: join(test.root, 'web'),
    })
    try {
      const list = (await (await fetch(`${again.server.url}/api/projects`)).json()) as ProjectsResponse
      expect(list.projects[0]?.project).toMatchObject({
        scheduleUnit: unit,
        ratchet: { cli: null, schedule: '/opt/second release/ratchet/bin/ratchet.mjs' },
      })
      const { view } = (await (await fetch(`${again.server.url}/api/projects/${project.id}`)).json()) as {
        view: {
          project: Wire['project']
          supervisor: { schedule: { unit: string; enabled: boolean | null } | null; release: string | null }
        }
      }
      expect(view.project.ratchet.schedule).toBe('/opt/second release/ratchet/bin/ratchet.mjs')
      expect(view.supervisor.schedule?.unit).toBe(unit)
      // A project opened at the server's start knows whether its timer is enabled (NOW-6), not only one whose
      // unit changed while the server ran: a running project's page read "installed" for an enabled timer.
      expect(view.supervisor.schedule?.enabled).toBe(true)
      // The Now page names the release the cycles run (r-derived-facts-pass-2 item 7).
      expect(view.supervisor.release).toBe('/opt/second release/ratchet')

      // The schedule moved to another release while the server runs: seen at the next reading of the units.
      writeFileSync(
        join(systemd, `${unit}.d`, 'release.conf'),
        `[Service]\nExecStart=\nExecStart=/usr/bin/node /opt/third/ratchet/bin/ratchet.mjs tick --repo ${fixture.repo}\n`,
      )
      again.registry.refreshSchedules()
      const moved = (await (await fetch(`${again.server.url}/api/projects/${project.id}`)).json()) as {
        view: { project: Wire['project']; supervisor: { release: string | null } }
      }
      expect(moved.view.project.ratchet.schedule).toBe('/opt/third/ratchet/bin/ratchet.mjs')
      expect(moved.view.supervisor.release).toBe('/opt/third/ratchet')

      // A project added while its unit is there gets it at once.
      const second = copyFixture()
      try {
        const secondUnit = `ratchet-tick-${projectId(second.repo, second.stateDir)}.service`
        writeFileSync(
          join(systemd, secondUnit),
          '[Service]\nExecStart=/usr/bin/node /opt/third/ratchet/bin/ratchet.mjs tick\n',
        )
        const added = await again.registry.add({ repo: second.repo, stateDir: second.stateDir })
        expect(added).toMatchObject({
          scheduleUnit: secondUnit,
          ratchet: { cli: null, schedule: '/opt/third/ratchet/bin/ratchet.mjs' },
        })
      } finally {
        second.dispose()
      }
    } finally {
      await again.close()
    }
  }, 30_000)
})

describe('the schedule units are read again while the server runs', () => {
  it('hands the index every change of unit, release or interval, and nothing when nothing changed', async () => {
    const { Registry } = await import('../src/registry/registry.ts')
    const { openDatabase } = await import('../src/db.ts')
    const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-schedule-'))
    const repo = copyFixture()
    const systemd = join(root, 'systemd')
    mkdirSync(systemd)
    const db = openDatabase(join(root, 'data'))
    const schedules: unknown[] = []
    const registry = await Registry.load({
      db,
      systemdDirs: [systemd],
      open: async (project) =>
        ({
          context: { project, mode: project.mode, files: null, index: null },
          index: { setProject() {}, setSchedule: (schedule: unknown) => schedules.push(schedule) },
          close() {},
        }) as never,
    })
    try {
      const { id } = await registry.add({ repo: repo.repo, stateDir: repo.stateDir })
      registry.refreshSchedules()
      expect(schedules).toEqual([])
      const unit = `ratchet-tick-${id}.service`
      writeFileSync(join(systemd, unit), '[Service]\nExecStart=/usr/bin/node /opt/r1/ratchet/bin/ratchet.mjs tick\n')
      writeFileSync(join(systemd, `ratchet-tick-${id}.timer`), '[Timer]\nOnUnitInactiveSec=5s\n')
      registry.refreshSchedules()
      writeFileSync(join(systemd, `ratchet-tick-${id}.timer`), '[Timer]\nOnUnitInactiveSec=10min\n')
      registry.refreshSchedules()
      registry.refreshSchedules()
      // `systemctl --user enable` links the timer into timers.target.wants: read as a file, never asked.
      mkdirSync(join(systemd, 'timers.target.wants'))
      symlinkSync(
        join(systemd, `ratchet-tick-${id}.timer`),
        join(systemd, 'timers.target.wants', `ratchet-tick-${id}.timer`),
      )
      registry.refreshSchedules()
      const entry = '/opt/r1/ratchet/bin/ratchet.mjs'
      expect(schedules).toEqual([
        { unit, entry, intervalSec: 5, enabled: false },
        { unit, entry, intervalSec: 600, enabled: false },
        { unit, entry, intervalSec: 600, enabled: true },
      ])
    } finally {
      registry.close()
      db.close()
      repo.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('`ratchet-ui projects add` sets the same record from the command line', () => {
  const MAIN = resolve(import.meta.dirname, '..', 'src', 'main.ts')

  it('stores the session stores and process settings it is given, and refuses what cannot work', async () => {
    test = await startTestUi()
    await test.stop()
    fixture = copyFixture()
    const entry = entryPoint(test.root, 'release-1')
    const sessions = join(fixture.repo, 'dsh-sessions')
    // The command line reads units from the user's systemd directory: a temporary one here.
    const env = { ...process.env, RATCHET_UI_DATA: test.dataDir, XDG_CONFIG_HOME: join(test.root, 'config') }
    const add = (...flags: string[]) =>
      spawnSync(process.execPath, [MAIN, 'projects', 'add', fixture.repo, '--state', fixture.stateDir, ...flags], {
        env,
        encoding: 'utf8',
      })

    const operate = add('--operate')
    expect(operate.status).toBe(3)
    expect(operate.stderr).toContain('not a git repository')
    const badEnv = add('--env', 'NO_EQUALS_SIGN')
    expect(badEnv.status).toBe(3)
    expect(badEnv.stderr).toContain('ratchet.env')
    expect(add('--ratchet', join(test.root, 'missing.mjs')).status).toBe(3)
    expect(execFileSync(process.execPath, [MAIN, 'projects', 'list'], { env, encoding: 'utf8' })).toBe('')

    const added = add(
      ...['--sessions', sessions, '--ratchet', entry, '--cache-home', join(test.root, 'cache-home')],
      ...['--env', 'A=1', '--env', 'B=x=y'],
    )
    expect(added.stderr).toBe('')
    expect(added.stdout).toMatch(/^added sample-project-[0-9a-f]{8} \(observe\)/)

    const { startRatchetUi } = await import('../src/compose.ts')
    const ui = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        requireLogin: false,
        observeOnly: false,
        dataDir: test.dataDir,
        previewPort: null,
        user: 'tester',
        allowedHosts: [],
      },
      candidates: { systemdDirs: [], searchRoots: [] },
      webRoot: join(test.root, 'web'),
    })
    try {
      const [context] = ui.registry.list()
      expect(context?.project).toMatchObject({ mode: 'observe', sessionsRoots: [sessions], ratchet: { cli: entry } })
      expect(context?.ratchet).toEqual({
        entry,
        cacheHome: join(test.root, 'cache-home'),
        env: { A: '1', B: 'x=y' },
      })
    } finally {
      await ui.close()
    }
  }, 30_000)
})

describe('the environment of a Ratchet process', () => {
  it('adds the project’s own variables after dropping the server’s GIT_ and RATCHET_ ones; the cache home wins', () => {
    expect(
      ratchetEnv({ PATH: '/bin', GIT_DIR: 'x', RATCHET_STATE: 'y' }, '/sandbox/cache', {
        OPENAI_BASE_URL: 'http://127.0.0.1:1',
        XDG_CACHE_HOME: '/ignored',
      }),
    ).toEqual({ PATH: '/bin', OPENAI_BASE_URL: 'http://127.0.0.1:1', XDG_CACHE_HOME: '/sandbox/cache' })
    expect(ratchetEnv({ PATH: '/bin' }, null)).toEqual({ PATH: '/bin' })
  })
})
