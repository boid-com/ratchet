import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { budget } from '../../budgets/budget.ts'
import { createSandbox, openSandbox, waitFor } from '../index.ts'
import {
  defaultWorkRoot,
  newOutside,
  pidsNaming,
  processBackendOnly,
  serviceOf,
  snapshotOutside,
} from '../isolation.ts'
import { git } from '../ratchet.ts'
import { useSandboxes } from '../vitest.ts'

const sandbox = useSandboxes()

describe('sandbox projects on the vendored Ratchet', () => {
  it('WP Q1.1: a demo-lib task is accepted after one tick, in under 10 s', async () => {
    const started = Date.now()
    const s = await sandbox({ template: 'demo-lib', agents: 'scripted' })
    const added = await s.addTask('add')
    expect(added.status).toBe('ready')
    await s.tickToEnd()
    const task = s.task('add')
    expect(task.status).toBe('accepted')
    expect(task.attempts.map((a) => a.outcome)).toEqual(['accepted'])
    expect(s.journal().some((e) => e.type === 'integrate.result' && e.taskId === 'add')).toBe(true)
    budget('Q1.1 a demo-lib task accepted after one tick', Date.now() - started, { below: 10_000 })
  })

  it('WP Q1.2: solve-slowly keeps a try running: lock, activity and a growing worker.out are observable', async () => {
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 150 })
    await s.addTask('add', { steps: 30 })
    const tick = s.tick()
    const start = await s.until((j) => j.find((e) => e.type === 'attempt.start' && e.taskId === 'add'), {
      what: 'attempt.start',
    })
    expect(start.attempt).toBe(1)
    const lock = s.readState<{ mode: string; pid: number }>('lock')
    expect(lock.mode).toBe('tick')
    const activity = await waitFor(
      () =>
        s
          .readState<{ activities: Array<{ kind: string; taskId: string }> }>('activity.json')
          .activities.find((a) => a.kind === 'worker'),
      { what: 'a worker activity' },
    )
    expect(activity.taskId).toBe('add')
    const out = join(s.stateDir, 'evidence', 'add', '1', 'worker.out')
    const first = await waitFor(() => existsSync(out) && statSync(out).size, { what: 'worker.out to exist' })
    const grown = await waitFor(() => statSync(out).size > first && statSync(out).size, { what: 'worker.out to grow' })
    expect(grown).toBeGreaterThan(first)
    const result = await tick.done
    expect(result.code).toBe(0)
    expect(s.task('add').status).toBe('accepted')
  })

  it('WP Q1.3: a sandbox leaves nothing in the live areas, runs agents outside systemd, and is gone after dispose', async () => {
    const before = snapshotOutside()
    const s = await createSandbox({ worker: 'solve-slowly', stepMs: 100 })
    try {
      await s.addTask('add', { steps: 40 })
      const tick = s.tick()
      const agentPid = await waitFor(() => pidsNaming(join(s.agentsDir, 'plan.json'))[0], {
        what: 'the scripted agent',
      })
      const unit = serviceOf(agentPid)
      expect(unit === null || !unit.startsWith('ratchet-')).toBe(true)
      const config = s.readState<{ worktreeRoot: string; execution: { backend: string; key: string } }>('config.json')
      expect(config.worktreeRoot).toBe(s.workRoot)
      expect(processBackendOnly(config)).toBe(true)
      await tick.done
    } finally {
      await s.dispose()
    }
    expect(existsSync(s.root)).toBe(false)
    expect(pidsNaming(s.root)).toEqual([])
    expect(existsSync(defaultWorkRoot(s.repo))).toBe(false)
    expect(newOutside(before, snapshotOutside())).toEqual([])
  })

  it('dispose stops a tick in the middle of a try and leaves no process behind', async () => {
    const s = await createSandbox({ worker: 'solve-slowly', stepMs: 200 })
    await s.addTask('add', { steps: 200 })
    s.tick()
    await s.until((j) => j.some((e) => e.type === 'attempt.start'), { what: 'attempt.start' })
    await waitFor(() => pidsNaming(join(s.agentsDir, 'plan.json')).length > 0, { what: 'the scripted agent' })
    await s.dispose()
    expect(pidsNaming(s.root)).toEqual([])
    expect(existsSync(s.root)).toBe(false)
  })

  it('dispose without a straggler scan stops its tracked CLI and preserves an unrelated process in the same cwd', async () => {
    const s = await createSandbox({ worker: 'solve-slowly', stepMs: 200 })
    const unrelated = spawn(process.execPath, ['-e', "process.on('message', () => process.send('pong'))"], {
      cwd: s.repo,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    try {
      await once(unrelated, 'spawn')
      await s.addTask('add', { steps: 200 })
      const tick = s.tick()
      await s.until((j) => j.some((e) => e.type === 'attempt.start'), { what: 'attempt.start' })
      await s.dispose({ keep: true, stragglers: false })
      await tick.done
      expect(tick.child.exitCode !== null || tick.child.signalCode !== null).toBe(true)
      expect(existsSync(s.root)).toBe(true)
      const reply = once(unrelated, 'message', { signal: AbortSignal.timeout(2_000) })
      unrelated.send('ping', () => {})
      expect((await reply)[0]).toBe('pong')
    } finally {
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        const exited = once(unrelated, 'exit')
        unrelated.kill('SIGKILL')
        await exited
      }
      await s.dispose({ stragglers: false })
    }
  })
})

describe('the demo-site template', () => {
  it('builds a real page: hero, palette and contact are accepted in dependency order', async () => {
    const s = await sandbox({ template: 'demo-site' })
    await s.addTask('hero')
    await s.addTask('palette')
    await s.addTask('contact')
    expect(s.task('contact').deps).toEqual(['hero'])
    await s.tickToEnd()
    for (let i = 0; i < 3 && s.task('contact').status !== 'accepted'; i++) await s.tickToEnd()
    expect(['hero', 'palette', 'contact'].map((id) => s.task(id).status)).toEqual(['accepted', 'accepted', 'accepted'])
    const tip = s.readState<{ integration: string }>('state.json').integration
    const page = git(s.repo, ['show', `${tip}:site/index.html`], s.env)
    expect(page).toContain('<h1>Welcome to Riverside Park</h1>')
    expect(page).toContain('href="contact.html"')
  })
})

describe('isolation helpers', () => {
  it("names Ratchet's default work root the way Ratchet does (checked against a running project's)", () => {
    expect(defaultWorkRoot('/home/operator/projects/sample-workspace', '/home/operator')).toBe(
      '/home/operator/.cache/ratchet/sample-workspace-a45fd377',
    )
    expect(processBackendOnly({ execution: { backend: 'systemd', key: '' } })).toBe(false)
    expect(processBackendOnly({ execution: { backend: 'process', key: 'run-dir' } })).toBe(false)
    expect(processBackendOnly({})).toBe(true)
  })
})

describe('persistent sandboxes', () => {
  it('openSandbox reattaches to a named sandbox with its plan, and dispose removes it', async () => {
    const name = `test-open-${process.pid}`
    const made = await createSandbox({ name, worker: 'fail-then-solve', config: { tick: { maxAttempts: 1 } } })
    try {
      await made.addTask('add')
      await made.tickToEnd()
      const again = openSandbox(name)
      expect(again.root).toBe(made.root)
      await again.tickToEnd()
      expect(again.task('add').attempts.map((a) => a.outcome)).toEqual(['gate-fail', 'accepted'])
    } finally {
      await made.dispose()
    }
    expect(existsSync(made.root)).toBe(false)
  })
})

describe('run-state helpers (RS-0)', () => {
  it('advanceClock moves the run’s wall clock forward for every later command, never back', async () => {
    const s = await sandbox()
    await s.addTask('add')
    s.advanceClock(90 * 60_000)
    expect(s.clockOffsetMs).toBe(90 * 60_000)
    await s.tickToEnd()
    const start = s.journal().find((e) => e.type === 'tick.start')
    expect(Date.parse(start?.ts ?? '') - Date.now()).toBeGreaterThan(89 * 60_000)
    expect(() => s.advanceClock(-1)).toThrow(/0 ms or more/)
  })

  it('commitOn moves a branch by a commit of the human’s and leaves main and the working tree alone', async () => {
    const s = await sandbox()
    await s.addTask('add')
    await s.tickToEnd()
    const main = git(s.repo, ['rev-parse', 'main'], s.env)
    const before = git(s.repo, ['rev-parse', 'ratchet/integration'], s.env)
    const commit = s.commitOn('ratchet/integration', { 'test/extra.check.mjs': '// by hand\n' }, 'by hand')
    expect(git(s.repo, ['rev-parse', 'ratchet/integration'], s.env)).toBe(commit)
    expect(git(s.repo, ['rev-parse', `${commit}^`], s.env)).toBe(before)
    expect(git(s.repo, ['show', '--format=%an|%s', '--name-only', commit], s.env).split('\n')).toEqual([
      'Sandbox Human|by hand',
      '',
      'test/extra.check.mjs',
    ])
    expect(git(s.repo, ['rev-parse', 'main'], s.env)).toBe(main)
    expect(git(s.repo, ['status', '--porcelain'], s.env)).toBe('')
    expect(existsSync(join(s.repo, 'test', 'extra.check.mjs'))).toBe(false)
  })
})
