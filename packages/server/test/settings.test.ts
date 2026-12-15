/**
 * Settings inside a real server over a live project (WP G2 = B7; PRODUCT SET-1…3): a change is one
 * `config set` through the catalogue, pending until a cycle reads it, attributed in the journal; runners
 * carry no secret; the three releases are shown and a difference flagged; time limits carry what was
 * observed against them.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Project, type SettingField, type SettingsView, SettingsViewSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { startServer } from '../src/app.ts'
import { commandsModule } from '../src/commands/module.ts'
import { openLiveProject } from '../src/live/project.ts'
import { vendoredEntry } from '../src/ratchet/cli.ts'
import { projectId } from '../src/ratchet/paths.ts'
import { settingsModule } from '../src/settings/module.ts'
import { copyFixture, startTestUi, WRITE } from './support/ui.ts'

const sandbox = useSandboxes()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const DA327 = 'da327fb72a2adcbede8506535d95a68c99e79843'
const SCHEDULE = `/home/operator/apps/ratchet-releases/${DA327}/ratchet/bin/ratchet.mjs`

function record(
  repo: string,
  stateDir: string,
  mode: Project['mode'],
  schedule: string | null,
  cli: string | null = null,
): Project {
  return {
    id: projectId(repo, stateDir),
    name: 'settings',
    repo,
    stateDir,
    workRoot: null,
    mode,
    ratchet: { cli, schedule },
    scheduleUnit: schedule === null ? null : 'ratchet-tick-settings-00000000.service',
    addedAt: '2026-11-19T00:00:00.000Z',
  }
}

async function settingsServer(project: Project, dataDir: string) {
  const live = await openLiveProject(project, { debounceMs: 20, reconcileMs: 250 })
  const db = new DatabaseSync(':memory:')
  const server = await startServer({
    port: 0,
    user: 'tester',
    db,
    modules: [commandsModule({ dataDir }), settingsModule()],
    projects: { get: (id) => (id === project.id ? live.context : null), list: () => [live.context] },
  })
  cleanups.push(async () => {
    await server.close()
    live.close()
    db.close()
  })
  const api = `${server.url}/api/projects/${project.id}`
  const read = async (): Promise<SettingsView> => {
    const response = await fetch(`${api}/settings`)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(v.safeParse(SettingsViewSchema, body).success).toBe(true)
    return body as SettingsView
  }
  return { api, read, raw: async () => (await fetch(`${api}/settings`)).text() }
}

const field = (view: SettingsView, key: SettingField['key']) => view.fields.find((f) => f.key === key) as SettingField

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('Settings (WP G2)', () => {
  it('G2.1 a change is one config set, shown as applying from the next cycle until a cycle reads it, with who changed it', async () => {
    const s = await sandbox()
    const ui = await settingsServer(record(s.repo, s.stateDir, 'operate', null), join(s.root, 'ui-data'))
    // The sandbox's own configuration was set before any cycle ran: it waits for the first one too.
    expect(field(await ui.read(), 'limits.attemptSeconds')).toMatchObject({ value: 60, pending: true })
    await s.tickToEnd()
    const before = await eventually(
      async () => field(await ui.read(), 'limits.attemptSeconds'),
      (f) => !f.pending,
      'the first cycle',
    )
    expect(before).toMatchObject({ value: 60, lastChange: { fromFile: true } })

    const response = await fetch(`${ui.api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ action: 'config.set', params: { key: 'limits.attemptSeconds', value: 3600 } }),
    })
    expect(response.status).toBe(202)
    const pending = await eventually(
      async () => field(await ui.read(), 'limits.attemptSeconds'),
      // Ratchet writes config.json before it journals who changed it: wait for both.
      (f) => f.value === 3600 && f.lastChange?.by === 'ui:tester',
      'the new value and its author',
    )
    expect(pending).toMatchObject({ pending: true, isDefault: false, lastChange: { by: 'ui:tester', fromFile: false } })
    const changes = s
      .journal()
      .filter((e) => e.type === 'human.action' && e.action === 'config' && e.key === 'limits.attemptSeconds')
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ by: 'ui:tester' })

    await s.tickToEnd()
    const applied = await eventually(
      async () => field(await ui.read(), 'limits.attemptSeconds'),
      (f) => !f.pending,
      'a cycle to read the change',
    )
    expect(applied).toMatchObject({ value: 3600, lastChange: { by: 'ui:tester' } })
  }, 60_000)

  it('G2.2 runner definitions show no secret planted in their environment or command line', async () => {
    const planted = ['sk-proj-PLANTEDsecret1234567890abcd', 'planted-env-value-xyz', 'planted-argv-key-123']
    const s = await sandbox({
      config: {
        runners: {
          leaky: {
            preset: 'command',
            format: 'text',
            argv: ['tool', '--api-key', planted[2], '--quiet'],
            env: { OPENAI_API_KEY: planted[0], PLAIN_SETTING: planted[1] },
          },
        },
      },
    })
    const ui = await settingsServer(record(s.repo, s.stateDir, 'observe', null), join(s.root, 'ui-data'))
    const text = await ui.raw()
    for (const secret of planted) expect(text).not.toContain(secret)
    const view = JSON.parse(text) as SettingsView
    const leaky = view.runners.find((r) => r.name === 'leaky')
    expect(leaky).toMatchObject({ preset: 'command', env: ['OPENAI_API_KEY', 'PLAIN_SETTING'] })
    expect(leaky?.argv).toEqual(['tool', '--api-key', '‹redacted›', '--quiet'])
  }, 60_000)

  it('G2.3 shows the schedule’s, this interface’s and the worker plugin’s releases and flags a difference', async () => {
    const s = await sandbox()
    const ui = await settingsServer(record(s.repo, s.stateDir, 'operate', SCHEDULE), join(s.root, 'ui-data'))
    const view = await ui.read()
    // Ruling 41: commands run with the schedule's release, so this interface's is the schedule's.
    expect(view.releases).toEqual([
      { role: 'schedule', path: SCHEDULE, commit: DA327, vendored: false },
      { role: 'commands', path: SCHEDULE, commit: DA327, vendored: false },
      { role: 'worker-plugin', path: null, commit: null, vendored: false },
    ])
    expect(view.mismatches).toEqual([])
    expect(view.scheduleUnit).toBe('ratchet-tick-settings-00000000.service')

    // Ruling 41 (4): an entry registered for the commands that differs from the schedule's is not used, and the page
    // says so.
    const registered = await settingsServer(
      record(s.repo, s.stateDir, 'operate', SCHEDULE, vendoredEntry()),
      join(s.root, 'ui-data-registered'),
    )
    const both = await registered.read()
    expect(both.releases.map((r) => [r.role, r.path])).toEqual([
      ['schedule', SCHEDULE],
      ['commands', SCHEDULE],
      ['registered', vendoredEntry()],
      ['worker-plugin', null],
    ])
    expect(both.mismatches).toEqual(['registered'])

    // The generated project: workers load the plugin from the sample worker revision while the schedule runs da327fb.
    const fixture = copyFixture()
    cleanups.push(() => fixture.dispose())
    const platformer = await settingsServer(
      record(fixture.repo, fixture.stateDir, 'observe', SCHEDULE),
      join(fixture.repo, '..', 'data'),
    )
    const frozen = await platformer.read()
    expect(frozen.releases.map((r) => [r.role, r.commit])).toEqual([
      ['schedule', DA327],
      ['commands', null],
      ['worker-plugin', '1111111111111111111111111111111111111111'],
    ])
    expect(frozen.releases.find((r) => r.role === 'commands')?.path).toBeNull()
    expect(frozen.mismatches).toEqual(['worker-plugin'])
  }, 60_000)

  it('G2.4 time limits carry the distribution observed on the generated project (more than ten tries)', async () => {
    const fixture = copyFixture()
    cleanups.push(() => fixture.dispose())
    const ui = await settingsServer(
      record(fixture.repo, fixture.stateDir, 'observe', null),
      join(fixture.repo, '..', 'd'),
    )
    const view = await ui.read()
    const journal = readFileSync(join(fixture.stateDir, 'journal', 'journal.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { type: string; ms?: unknown })
    const seconds = journal
      .filter((e) => e.type === 'attempt.end' && typeof e.ms === 'number')
      .map((e) => (e.ms as number) / 1000)
      .sort((a, b) => a - b)
    expect(seconds.length).toBeGreaterThanOrEqual(10)
    const tries = field(view, 'limits.attemptSeconds')
    expect(tries.observed).toMatchObject({
      what: 'try',
      count: seconds.length,
      p50: seconds[Math.ceil(seconds.length / 2) - 1],
      max: seconds.at(-1),
    })
    expect(tries.observed?.atLimit).toBe(seconds.filter((x) => x >= (tries.value as number)).length)
    const cycles = field(view, 'tick.maxSeconds')
    expect(cycles.observed?.what).toBe('cycle')
    expect(cycles.observed?.count).toBeGreaterThan(10)
    expect(field(view, 'parallel.max').observed).toBeNull()
    // F27: the review time limit is shown (not editable) with the reviews observed against it.
    const reviews = journal.filter((e) => e.type === 'verify.result' && typeof e.ms === 'number').length
    expect(reviews).toBeGreaterThanOrEqual(10)
    const review = view.otherLimits.find((limit) => limit.key === 'verification.timeoutSec')
    expect(review?.observed).toMatchObject({ what: 'review', count: reviews })
    expect(view.otherLimits.map((limit) => limit.key)).toEqual([
      'verification.timeoutSec',
      'project.regression.timeoutSec',
      'monitor.stallSeconds',
      'monitor.silenceSeconds',
    ])
    expect(view.otherLimits.every((limit) => limit.seconds > 0)).toBe(true)
  }, 60_000)
})

describe('SET-1: the full suite’s limit with the runs this server timed', () => {
  it('a run of the full suite seen by the whole server is drawn beside its limit, with since when it timed them', async () => {
    // The suite takes about 1.5 s, so this server sees it running (Ratchet records no length for a baseline).
    const s = await sandbox({
      worker: 'solve',
      config: { project: { regression: { cmd: 'sleep 1.5 && node test/suite.mjs', timeoutSec: 600 } } },
    })
    await s.addTask('add')
    const test = await startTestUi()
    try {
      const added = await fetch(`${test.url}/api/projects`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ repo: s.repo, stateDir: s.stateDir }),
      })
      expect(added.status).toBe(201)
      const id = ((await added.json()) as { project: { id: string } }).project.id
      const suite = async () => {
        const response = await fetch(`${test.url}/api/projects/${id}/settings`)
        expect(response.status).toBe(200)
        const body = v.parse(SettingsViewSchema, await response.json())
        return body.otherLimits.find((limit) => limit.key === 'project.regression.timeoutSec')
      }
      // Before any run: nothing timed, but the server says since when it has watched.
      const before = await eventually(suite, (limit) => limit?.timedSince !== null, 'the history to start')
      expect(before?.observed).toBeNull()

      await s.tickToEnd()
      const kinds = s.journal().map((e) => e.type)
      expect(kinds).toContain('attempt.end')
      const after = await eventually(suite, (limit) => (limit?.observed?.count ?? 0) > 0, 'a timed suite run')
      expect(after).toMatchObject({ seconds: 600, timedSince: before?.timedSince, observed: { what: 'suite' } })
      // Each run took at least the 1.5 s of its `sleep`, and none reached the 10-minute limit.
      expect(after?.observed?.p50).toBeGreaterThanOrEqual(1.5)
      expect(after?.observed?.max).toBeLessThan(600)
      expect(after?.observed?.atLimit).toBe(0)
    } finally {
      await test.close()
    }
  }, 90_000)
})

describe('RS-3: what Ratchet does when something goes wrong, and who is told', () => {
  const post = (api: string, key: string, value: unknown) =>
    fetch(`${api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ action: 'config.set', params: { key, value } }),
    })

  it('shows the options in force, changes one through config set, and says only whether a notification is set', async () => {
    const s = await sandbox()
    const ui = await settingsServer(record(s.repo, s.stateDir, 'operate', null), join(s.root, 'ui-data'))
    const first = await ui.read()
    expect(first.notify).toEqual({ configured: false })
    // The vendored Ratchet writes every option into a new project's configuration, with its default.
    expect(field(first, 'limits.onOutsideEdit')).toMatchObject({ value: 'halt', missing: null })
    expect(field(first, 'notify.haltRepeatMinutes')).toMatchObject({ value: 30, missing: null })

    expect((await post(ui.api, 'limits.onOutsideEdit', 'restore')).status).toBe(202)
    const changed = await eventually(
      async () => field(await ui.read(), 'limits.onOutsideEdit'),
      (f) => f.value === 'restore' && f.lastChange?.by === 'ui:tester',
      'the new choice and its author',
    )
    expect(changed).toMatchObject({ pending: true })
    // The vendored Ratchet took it: it is in the configuration it reads.
    expect(s.readState<{ limits: { onOutsideEdit: string } }>('config.json').limits.onOutsideEdit).toBe('restore')

    // A notification command whose text holds a secret: the view says it is set, never what it is.
    const secret = 'curl -H "Authorization: Bearer sk-test-PLANTED-RS3" https://example.invalid/notify'
    expect(s.ratchet(['config', 'set', 'notify.cmd', JSON.stringify(secret)]).code).toBe(0)
    await eventually(ui.read, (view) => view.notify.configured, 'the notification command')
    expect(await ui.raw()).not.toContain('PLANTED')
  }, 60_000)

  it('on the original release the options are marked as missing, and a change of one is refused before it is written', async () => {
    const s = await sandbox()
    // A stand-in for release da327fb, the schedule's, so that no test runs anything under ~/apps: it answers
    // `version` as that release does (no capabilities) and hands every other command to the vendored Ratchet.
    // Ruling 41: the project's commands run with the schedule's entry, so they all go through it.
    const entry = join(s.root, 'releases', DA327, 'ratchet', 'bin', 'ratchet.mjs')
    mkdirSync(dirname(entry), { recursive: true })
    writeFileSync(
      entry,
      [
        "import { spawnSync } from 'node:child_process'",
        "if (process.argv[2] === 'version') console.log(JSON.stringify({ version: '0.1.0' }))",
        `else process.exit(spawnSync(process.execPath, [${JSON.stringify(vendoredEntry())}, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1)`,
        '',
      ].join('\n'),
    )
    const ui = await settingsServer(record(s.repo, s.stateDir, 'operate', entry), join(s.root, 'ui-data'))
    const view = await ui.read()
    expect(field(view, 'goalClaims.mode')).toMatchObject({ value: 'off', missing: 'plan.claims' })
    expect(field(view, 'limits.onCrashLoop')).toMatchObject({ missing: 'crash.hold-task' })
    expect(field(view, 'notify.stallMinutes')).toMatchObject({ missing: 'records.restore' })
    expect(field(view, 'limits.attemptSeconds')).toMatchObject({ missing: null })

    const refused = await post(ui.api, 'goalClaims.mode', 'check')
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({
      error: { code: 'missing_capability', details: { reason: 'missing-capability' } },
    })
    expect(s.readState<{ goalClaims: { mode: string } }>('config.json').goalClaims.mode).toBe('off')
    // An option the original release has is still changed as before.
    expect((await post(ui.api, 'limits.attemptSeconds', 1800)).status).toBe(202)
    await eventually(
      async () => field(await ui.read(), 'limits.attemptSeconds'),
      (f) => f.value === 1800,
      'the change the original release knows',
    )
  }, 60_000)
})
