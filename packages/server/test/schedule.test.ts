/**
 * Starting and stopping the schedule (PRODUCT SET-4) in a real server over a sandbox: one confirmed command runs
 * the vendored Ratchet's `timer install` / `timer uninstall`, and the project's schedule follows.
 *
 * RULINGS 2 and CLAUDE.md rule 5: no real timer is ever installed. The project's Ratchet processes get a home
 * of their own inside the test's directory (`HOME`, `XDG_CONFIG_HOME`), where the unit files land, and a
 * `PATH` whose first `systemctl` is a stand-in that only records its arguments. The test checks both before
 * it starts anything.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectsResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import type { RatchetCli } from '../src/ratchet/cli.ts'
import { startTestUi, type TestUi, WRITE } from './support/ui.ts'

const sandbox = useSandboxes()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Wire {
  project: { id: string; scheduleUnit: string | null }
}
interface Commands {
  commands: { action: string; state: string; result: { message: string | null } | null }[]
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** A home for the project's Ratchet processes, and a `systemctl` that records its arguments and does nothing. */
function fakeHost() {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-schedule-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const calls = join(root, 'systemctl.log')
  mkdirSync(home, { recursive: true })
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`)
  chmodSync(join(bin, 'systemctl'), 0o755)
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${bin}:${process.env.PATH ?? ''}` }
  // Nothing may reach the real systemd: the stand-in must be the `systemctl` this environment finds.
  const found = spawnSync('/bin/sh', ['-c', 'command -v systemctl'], { env, encoding: 'utf8' }).stdout.trim()
  expect(found).toBe(join(bin, 'systemctl'))
  return { env, unitDir: join(home, '.config', 'systemd', 'user'), calls: () => readFileOr(calls) }
}

const readFileOr = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

describe('the schedule (SET-4)', () => {
  it('Start installs Ratchet’s timer with the interval, Stop removes it; the project’s schedule follows', async () => {
    const host = fakeHost()
    const s = await sandbox()
    // A sandbox's schedule is refused by default (next test); this one has a stand-in systemd, so it may.
    const ui: TestUi = await startTestUi({
      candidates: { systemdDirs: [host.unitDir] },
      commands: { scheduleAllowed: () => true },
    })
    cleanups.push(() => ui.close())
    const added = await fetch(`${ui.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: s.repo, mode: 'operate', ratchet: { env: host.env } }),
    })
    expect(added.status).toBe(201)
    const id = ((await added.json()) as Wire).project.id
    const api = `${ui.url}/api/projects/${id}`
    const unit = `ratchet-tick-${id}`
    const project = async () => {
      const list = (await (await fetch(`${ui.url}/api/projects`)).json()) as ProjectsResponse
      return list.projects.find((item) => item.project.id === id)?.project as Wire['project']
    }
    const commands = async () => (await (await fetch(`${api}/commands`)).json()) as Commands
    expect((await project()).scheduleUnit).toBeNull()

    const start = await fetch(`${api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ action: 'schedule.start', params: { intervalSec: 120 } }),
    })
    expect(start.status).toBe(202)
    const started = await eventually(
      commands,
      (c) => c.commands[0]?.state !== 'queued' && c.commands[0]?.state !== 'running',
      'the start',
    )
    expect(started.commands[0], JSON.stringify(started.commands[0]?.result)).toMatchObject({ state: 'done' })
    expect(existsSync(join(host.unitDir, `${unit}.service`))).toBe(true)
    expect(readFileSync(join(host.unitDir, `${unit}.timer`), 'utf8')).toMatch(/OnUnitInactiveSec=120/)
    expect(host.calls()).toContain(`--user enable --now ${unit}.timer`)
    await eventually(project, (p) => p.scheduleUnit === `${unit}.service`, 'the project to show its schedule')

    const stop = await fetch(`${api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ action: 'schedule.stop', params: {} }),
    })
    expect(stop.status).toBe(202)
    await eventually(commands, (c) => c.commands.filter((x) => x.state === 'done').length === 2, 'the stop')
    expect(existsSync(join(host.unitDir, `${unit}.service`))).toBe(false)
    expect(existsSync(join(host.unitDir, `${unit}.timer`))).toBe(false)
    expect(host.calls()).toContain(`--user disable --now ${unit}.timer`)
    await eventually(project, (p) => p.scheduleUnit === null, 'the project to show no schedule')

    // The real systemd directory never saw this project.
    expect(existsSync(join(homedir(), '.config', 'systemd', 'user', `${unit}.service`))).toBe(false)
  }, 60_000)
})

describe('a sandbox never gets a timer (CLAUDE.md rule 3; lane R, r-set4-can-install-real-timers-for-sandboxes)', () => {
  it('lists Start and Stop as unavailable for a sandbox, and refuses both with 403 before any Ratchet process', async () => {
    const s = await sandbox()
    const runs: string[][] = []
    const recording = (entry: string): RatchetCli => ({
      entry,
      run: async (_project, call) => {
        runs.push([...call.command])
        return { outcome: 'ok', exitCode: 0, code: null, message: null, document: {}, stderrTail: '', ms: 1, argv: [] }
      },
      version: async () => ({ version: null, commit: null, capabilities: [], baseline: true }),
    })
    const ui: TestUi = await startTestUi({ commands: { cliFor: recording } })
    cleanups.push(() => ui.close())
    const added = await fetch(`${ui.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: s.repo, mode: 'operate' }),
    })
    expect(added.status).toBe(201)
    const id = ((await added.json()) as Wire).project.id
    const api = `${ui.url}/api/projects/${id}`

    const actions = (await (await fetch(`${api}/actions`)).json()) as {
      actions: { name: string; available: boolean; unavailableReason: string | null }[]
    }
    for (const name of ['schedule.start', 'schedule.stop'])
      expect(actions.actions.find((action) => action.name === name)).toMatchObject({
        available: false,
        unavailableReason: 'sandbox',
      })
    expect(actions.actions.find((action) => action.name === 'run.pause')?.available).toBe(true)

    for (const [action, params] of [
      ['schedule.start', { intervalSec: 120 }],
      ['schedule.stop', {}],
    ] as const) {
      const response = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ action, params }),
      })
      expect(response.status, action).toBe(403)
      const body = (await response.json()) as { error: { code: string; message: string } }
      expect(body.error).toMatchObject({ code: 'forbidden' })
      expect(body.error.message).toContain('never by a timer')
    }
    expect(runs.filter((command) => command[0] === 'timer')).toEqual([])
    expect(((await (await fetch(`${api}/commands`)).json()) as Commands).commands).toEqual([])
  }, 60_000)
})
