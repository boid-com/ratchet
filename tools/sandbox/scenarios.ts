/**
 * Scenario builders (WP Q1.4): each one brings a fresh sandbox deterministically into one state a screen
 * must show, using only the real CLI and scripted agents.
 *
 *   const { sandbox, tick } = await buildScenario('running')
 *   // ... the try of task `add` is running: lock, activity.json, a growing worker.out and DSH log ...
 *   await sandbox.dispose()
 *
 * Scenarios that leave a process running (`running`, `waiting-command`) return its handle; `dispose()`
 * stops it.
 */

import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createSandbox, mergeConfig, type Sandbox, type SandboxOptions, waitFor } from './index.ts'
import type { RunningCli } from './ratchet.ts'

export const SCENARIOS = [
  'idle',
  'running',
  'awaiting-review',
  'review-failed',
  'blocked-question',
  'failed',
  'stopped',
  'paused',
  'waiting-command',
  'dependency-chain',
  'suite-revert',
] as const

export type ScenarioName = (typeof SCENARIOS)[number]

export interface Scenario {
  name: ScenarioName
  sandbox: Sandbox
  /** The tick still running (`running`, `waiting-command`). */
  tick?: RunningCli
  /** The CLI command waiting for the lock (`waiting-command`). */
  waiting?: RunningCli
}

type Make = (options: SandboxOptions) => Promise<Sandbox>
type Builder = (options: SandboxOptions, make: Make) => Promise<Omit<Scenario, 'name'>>

const ONE_TRY_PER_TICK = { tick: { maxAttempts: 1 } }
/** The long try of `running` and `waiting-command` lasts about a minute: well inside this limit. */
const LONG_TRY_LIMITS = { limits: { attemptSeconds: 300 }, tick: { maxSeconds: 600 } }

async function ok(s: Sandbox, args: string[]): Promise<void> {
  const r = s.ratchet(args)
  if (r.code !== 0) throw new Error(`ratchet ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
}

/** Tick until `done()` or `max` ticks; throws when the state is not reached. */
async function tickUntil(s: Sandbox, done: () => boolean, what: string, max = 6): Promise<void> {
  for (let i = 0; i < max && !done(); i++) await s.tickToEnd()
  if (!done()) throw new Error(`scenario: ${what} not reached after ${max} ticks`)
}

/** Start a tick whose worker keeps `add` running for about a minute, and wait until it is visibly running. */
async function startLongTry(s: Sandbox, taskId: string): Promise<RunningCli> {
  s.planTask(taskId, { worker: 'solve-slowly', steps: 600, stepMs: 100 })
  const tick = s.tick()
  await s.until((j) => j.some((e) => e.type === 'attempt.start' && e.taskId === taskId), {
    what: `attempt.start of ${taskId}`,
  })
  await waitFor(
    () =>
      s
        .readState<{ activities: Array<{ kind: string; taskId: string | null }> }>('activity.json')
        .activities.some((a) => a.kind === 'worker' && a.taskId === taskId),
    { what: `a worker activity for ${taskId}` },
  )
  const attempt = s.task(taskId).attempts.length + 1
  const out = join(s.stateDir, 'evidence', taskId, String(attempt), 'worker.out')
  await waitFor(() => existsSync(out) && statSync(out).size > 0, { what: `${taskId}'s worker.out` })
  return tick
}

const BUILDERS: Record<ScenarioName, Builder> = {
  /** One task done and acknowledged, the last tick idle. */
  async idle(options, make) {
    const sandbox = await make(options)
    await sandbox.addTask('add')
    await sandbox.tickToEnd()
    await ok(sandbox, ['review', 'ack', 'add'])
    await sandbox.tickToEnd()
    return { sandbox }
  },

  /** `add` is mid-try: the tick holds the lock, activity names the worker, worker.out and its DSH log grow. */
  async running(options, make) {
    const sandbox = await make({
      ...options,
      config: mergeConfig(LONG_TRY_LIMITS, options.config ?? {}) as Record<string, unknown>,
    })
    await sandbox.addTask('add')
    await sandbox.addTask('slugify')
    const tick = await startLongTry(sandbox, 'add')
    return { sandbox, tick }
  },

  /** `add` accepted and waiting for the human's review (`ratchet review list`). */
  async 'awaiting-review'(options, make) {
    const sandbox = await make(options)
    await sandbox.addTask('add')
    await sandbox.tickToEnd()
    return { sandbox }
  },

  /** `mul`'s first try passed its check but the reviewer's counterexample was reproduced: verify-fail, ready again. */
  async 'review-failed'(options, make) {
    const sandbox = await make({ reviewer: 'approve', ...options, config: { ...ONE_TRY_PER_TICK, ...options.config } })
    await sandbox.addTask('mul', { worker: 'claim-done-wrong', reviewer: 'counterexample' })
    await sandbox.tickToEnd()
    return { sandbox }
  },

  /** `add`'s worker filed a blocked report: the task is blocked and a question is open. */
  async 'blocked-question'(options, make) {
    const sandbox = await make(options)
    await sandbox.addTask('add', { worker: 'blocked-report' })
    await sandbox.tickToEnd()
    return { sandbox }
  },

  /** `add` failed every try it was allowed: failed, with a task-failed question. */
  async failed(options, make) {
    const sandbox = await make({
      ...options,
      config: { ...ONE_TRY_PER_TICK, attempts: { perTier: 2 }, ...options.config },
    })
    await sandbox.addTask('add', { worker: 'fail-then-solve', failures: 99 })
    await tickUntil(sandbox, () => sandbox.task('add').status === 'failed', 'add failed')
    return { sandbox }
  },

  /** The supervisor is halted (HALT), with a task ready. */
  async stopped(options, make) {
    const sandbox = await make(options)
    await sandbox.addTask('add')
    await ok(sandbox, ['halt', 'stopped by the scenario builder'])
    return { sandbox }
  },

  /** The supervisor is paused (PAUSE), with a task ready. */
  async paused(options, make) {
    const sandbox = await make(options)
    await sandbox.addTask('add')
    await ok(sandbox, ['pause'])
    return { sandbox }
  },

  /** `slugify` is running while `ratchet review ack add` waits for the lock (`waiting/<pid>.json`). */
  async 'waiting-command'(options, make) {
    const sandbox = await make({
      ...options,
      config: mergeConfig(mergeConfig(LONG_TRY_LIMITS, ONE_TRY_PER_TICK), options.config ?? {}) as Record<
        string,
        unknown
      >,
    })
    await sandbox.addTask('add')
    await sandbox.tickToEnd()
    await sandbox.addTask('slugify')
    const tick = await startLongTry(sandbox, 'slugify')
    const waiting = sandbox.start(['review', 'ack', 'add', '--json'])
    await waitFor(() => sandbox.readState<unknown>('waiting', `${waiting.child.pid}.json`), {
      what: 'the waiting command file',
    })
    return { sandbox, tick, waiting }
  },

  /** add ← sum ← mean: `add` accepted, `sum` ready, `mean` waiting for `sum`. */
  async 'dependency-chain'(options, make) {
    const sandbox = await make({ ...options, config: { ...ONE_TRY_PER_TICK, ...options.config } })
    await sandbox.addTask('add')
    await sandbox.addTask('sum')
    await sandbox.addTask('mean')
    await sandbox.tickToEnd()
    return { sandbox }
  },

  /**
   * A batched suite run took `mul` back out: `add` and `mul` were accepted without the suite; the suite
   * then failed, Ratchet bisected to `mul`, reverted it on the integration branch and made it ready again.
   */
  async 'suite-revert'(options, make) {
    const sandbox = await make({
      ...options,
      config: {
        project: {
          regression: { cmd: 'node test/suite.mjs', schedule: 'batched', batch: { minutes: 60, accepted: 2 } },
        },
        tick: { maxAttempts: 2 },
        ...options.config,
      },
    })
    await sandbox.tickToEnd() // the first batched run measures the starting point: green
    await sandbox.addTask('add', { override: { priority: 1 } })
    await sandbox.addTask('mul', { worker: 'claim-done-wrong', override: { priority: 2 } })
    await tickUntil(
      sandbox,
      () =>
        sandbox.journal().some((e) => e.type === 'batch.result' && Array.isArray(e.reverted) && e.reverted.length > 0),
      'a batched revert',
      4,
    )
    return { sandbox }
  },
}

/** Build one scenario in a fresh sandbox. `options` are passed to `createSandbox`. */
export async function buildScenario(name: ScenarioName, options: SandboxOptions = {}): Promise<Scenario> {
  const made: Sandbox[] = []
  const make: Make = async (o) => {
    const s = await createSandbox(o)
    made.push(s)
    return s
  }
  try {
    return { name, ...(await BUILDERS[name](options, make)) }
  } catch (error) {
    await Promise.all(made.map((s) => s.dispose()))
    throw error
  }
}
