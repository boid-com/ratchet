import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { waitFor } from '../index.ts'
import { SCENARIOS } from '../scenarios.ts'
import { useScenarios } from '../vitest.ts'

const scenario = useScenarios()
const open = (escalations: Array<Record<string, unknown>>) =>
  escalations.filter((e) => e.status === 'open').map((e) => [e.kind, e.taskId])

describe('WP Q1.4: scenario builders reach their state deterministically', () => {
  it('covers the whole catalogue', () => {
    expect([...SCENARIOS].sort()).toEqual(
      [
        'awaiting-review',
        'blocked-question',
        'dependency-chain',
        'failed',
        'idle',
        'paused',
        'review-failed',
        'running',
        'stopped',
        'suite-revert',
        'waiting-command',
      ].sort(),
    )
  })

  it('idle: the work is done and acknowledged, the last tick was idle, no lock', async () => {
    const { sandbox: s } = await scenario('idle')
    expect(s.task('add').status).toBe('merged')
    expect(s.journal().at(-1)?.type).toBe('tick.idle')
    expect(existsSync(join(s.stateDir, 'lock'))).toBe(false)
  })

  it('running: a try is in progress with the lock held and the stream growing', async () => {
    const { sandbox: s, tick } = await scenario('running')
    expect(s.task('add')).toMatchObject({ status: 'running' })
    expect(s.readState<{ mode: string }>('lock').mode).toBe('tick')
    const out = join(s.stateDir, 'evidence', 'add', '1', 'worker.out')
    const size = statSync(out).size
    await waitFor(() => statSync(out).size > size, { what: 'worker.out to grow' })
    expect(tick?.child.exitCode).toBeNull()
    // The try lasts about a minute, inside the try limit, so it ends accepted, not killed for time.
    expect(s.readState<{ limits: { attemptSeconds: number } }>('config.json').limits.attemptSeconds).toBeGreaterThan(90)
  })

  it('awaiting-review: accepted and listed for review', async () => {
    const { sandbox: s } = await scenario('awaiting-review')
    expect(s.task('add').status).toBe('accepted')
    expect(s.json<{ tasks: Array<{ id: string }> }>(['review', 'list']).tasks.map((t) => t.id)).toEqual(['add'])
  })

  it('review-failed: the counterexample was reproduced, the try is verify-fail and the task ready again', async () => {
    const { sandbox: s } = await scenario('review-failed')
    const mul = s.task('mul')
    expect([mul.status, mul.attempts.map((a) => a.outcome)]).toEqual(['ready', ['verify-fail']])
    expect(s.journal().find((e) => e.type === 'verify.result')?.decision).toBe('verify-fail')
  })

  it('blocked-question: blocked, with an open task-blocked question', async () => {
    const { sandbox: s } = await scenario('blocked-question')
    expect(s.task('add').status).toBe('blocked')
    expect(open(s.escalations())).toEqual([['task-blocked', 'add']])
  })

  it('failed: every allowed try failed, with an open task-failed question', async () => {
    const { sandbox: s } = await scenario('failed')
    const add = s.task('add')
    expect([add.status, add.statusReason]).toEqual(['failed', 'attempts-exhausted'])
    expect(add.attempts.map((a) => a.outcome)).toEqual(['gate-fail', 'gate-fail'])
    expect(open(s.escalations())).toEqual([['task-failed', 'add']])
  })

  it('stopped: HALT exists and the state says halted', async () => {
    const { sandbox: s } = await scenario('stopped')
    expect(existsSync(join(s.stateDir, 'HALT'))).toBe(true)
    expect(s.readState<{ halted: { reason: string } }>('state.json').halted.reason).toBe(
      'stopped by the scenario builder',
    )
    expect(s.task('add').status).toBe('ready')
  })

  it('paused: PAUSE exists and the status says paused', async () => {
    const { sandbox: s } = await scenario('paused')
    expect(existsSync(join(s.stateDir, 'PAUSE'))).toBe(true)
    expect(s.json<{ paused: boolean }>(['status']).paused).toBe(true)
  })

  it('waiting-command: a review ack waits for the lock while a try runs, then applies', async () => {
    const { sandbox: s, tick, waiting } = await scenario('waiting-command')
    const pid = waiting?.child.pid
    expect(s.readState<{ command: string }>('waiting', `${pid}.json`).command).toBe('review ack')
    expect(s.task('add').status).toBe('accepted')
    expect(s.task('slugify').status).toBe('running')
    tick?.child.kill('SIGTERM')
    const result = await waiting?.done
    expect(result?.code).toBe(0)
    expect(s.task('add').status).toBe('merged')
  })

  it('dependency-chain: add accepted, sum ready, mean waiting for sum', async () => {
    const { sandbox: s } = await scenario('dependency-chain')
    expect(['add', 'sum', 'mean'].map((id) => s.task(id).status)).toEqual(['accepted', 'ready', 'ready'])
    expect(s.task('mean').deps).toEqual(['sum'])
    expect(
      s
        .journal()
        .filter((e) => e.type === 'attempt.start')
        .map((e) => e.taskId),
    ).toEqual(['add'])
  })

  it('suite-revert: the batched suite run took mul back out and made it ready again', async () => {
    const { sandbox: s } = await scenario('suite-revert')
    const run = s.journal().find((e) => e.type === 'batch.result' && Array.isArray(e.reverted) && e.reverted.length > 0)
    expect(run).toMatchObject({ result: 'fail', culprit: 'mul', reverted: ['mul'] })
    const mul = s.task('mul')
    expect([mul.status, mul.statusReason]).toEqual(['ready', 'regression-batch'])
    expect(mul.attempts.at(-1)?.reverted).toBeDefined()
    expect(s.task('add').status).toBe('accepted')
  })
})
