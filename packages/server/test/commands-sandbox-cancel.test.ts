/**
 * The command queue against the real vendored Ratchet, cancelling (ruling 23, WP D7): split from
 * commands-sandbox.test.ts so the two long halves run side by side in the gate (lane I, 07:00).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { busyCycle, humanActions, queue, sandboxFor, useCommandQueueCleanups, who } from './helpers/command-queue.ts'
import { until } from './helpers/sandbox.ts'

useCommandQueueCleanups()

describe('command queue against a sandbox (WP D2)', () => {
  it('ruling 23 on the real lock: a command cancelled while it waits changes nothing; one that has taken the lock is running, cannot be cancelled or edited, and finishes', async () => {
    // The cycle must outlast two commands starting one after the other, also on a busy machine.
    const sandbox = sandboxFor(12)
    const service = queue(sandbox, 60)
    const tick = await busyCycle(sandbox, 'SLOW1')
    const p = sandbox.project.id
    const add = (id: string, check: string) =>
      service.issue(p, { action: 'task.add', params: { id, title: id, goal: 'g', check } }, who)
    const requests = () => sandbox.journal().map((e) => e.request)

    const dropped = await add('X0', 'sh test/check.sh X0')
    await until(() => service.get(p, dropped.id).state === 'waiting-lock', 'the first command to wait', 20_000)
    expect((await service.cancel(p, dropped.id)).state).toBe('cancelled')
    expect(existsSync(join(sandbox.stateDir, 'waiting')) ? readdirSync(join(sandbox.stateDir, 'waiting')) : []).toEqual(
      [],
    )

    // Once it has the lock its own work lasts about 3 s: Ratchet runs the new check on the baseline.
    const kept = await add('X1', 'sleep 3; sh test/check.sh X1')
    await until(() => service.get(p, kept.id).state === 'waiting-lock', 'the second command to wait', 20_000)
    expect(service.get(p, kept.id).waitingFor).toMatchObject({ kind: 'lock', holderPid: tick.pid })
    await tick.done
    await until(() => service.get(p, kept.id).state === 'running', 'the command to take the lock', 30_000)
    expect(service.get(p, kept.id).waitingFor).toBeNull()
    const started = { status: 409, details: { reason: 'started' } }
    await expect(service.cancel(p, kept.id)).rejects.toMatchObject(started)
    await expect(service.edit(p, kept.id, { id: 'X9', title: 'X9', goal: 'g', check: 'true' })).rejects.toMatchObject(
      started,
    )
    await service.settled(p)
    expect(service.get(p, kept.id)).toMatchObject({ state: 'done', tries: 1, result: { outcome: 'ok' } })

    expect(sandbox.ratchet(['task', 'show', 'X1', '--json']).code).toBe(0)
    expect(sandbox.ratchet(['task', 'show', 'X0', '--json']).code).toBe(3)
    expect(sandbox.ratchet(['task', 'show', 'X9', '--json']).code).toBe(3)
    expect(requests()).toContain(kept.id)
    expect(requests()).not.toContain(dropped.id)
  }, 120_000)

  it('D7: cancelling one of two running workers through the queue stops it alone; its try is not a failure and the task is ready', async () => {
    const sandbox = sandboxFor(20)
    expect(sandbox.ratchet(['config', 'set', 'parallel.max', '2']).code).toBe(0)
    expect(sandbox.ratchet(['config', 'set', 'tick.maxAttempts', '2']).code).toBe(0)
    for (const id of ['SLOW1', 'SLOW2']) {
      const added = sandbox.ratchet([
        'task',
        'add',
        '--id',
        id,
        '--title',
        id,
        '--goal',
        `make ${id}`,
        '--check',
        `sh test/check.sh ${id}`,
        '--scope',
        `src/${id}.txt`,
      ])
      expect(added.code, added.stderr).toBe(0)
    }
    const service = queue(sandbox)
    const p = sandbox.project.id
    // The worker of each try runs once its activity is there (setup and re-admission come first).
    const workers = () => {
      const file = join(sandbox.stateDir, 'activity.json')
      const activity = existsSync(file)
        ? (JSON.parse(readFileSync(file, 'utf8')) as { activities: Array<{ kind: string; taskId: string }> })
        : null
      return (activity?.activities ?? []).filter((a) => a.kind === 'worker').map((a) => a.taskId)
    }
    const tick = sandbox.tick()
    await until(() => workers().length === 2, 'both workers to run', 30_000)
    // A cancel naming a try that is not the one running (the user saw an earlier or later one) stops nothing.
    const stale = await service.issue(
      p,
      { action: 'task.cancel', params: { taskId: 'SLOW1', attempt: 2, reason: 'wrong approach' } },
      who,
    )
    await until(() => ['done', 'failed'].includes(service.get(p, stale.id).state), 'the stale cancel to run', 30_000)
    expect(service.get(p, stale.id)).toMatchObject({ state: 'failed', result: { code: 'E_TRANSITION' } })
    expect(service.get(p, stale.id).result?.message).toMatch(/try 2 of task SLOW1 is not running now \(try 1 is\)/)
    expect(workers().sort()).toEqual(['SLOW1', 'SLOW2'])
    const cancel = await service.issue(
      p,
      { action: 'task.cancel', params: { taskId: 'SLOW1', attempt: 1, reason: 'wrong approach' } },
      who,
    )
    await until(
      () => ['done', 'failed', 'cancelled'].includes(service.get(p, cancel.id).state),
      'the cancel to run',
      30_000,
    )
    const settled = service.get(p, cancel.id)
    expect(settled, JSON.stringify(settled.result)).toMatchObject({ state: 'done' })
    // The cancelled worker stops at once; the other, started with it for the same 20 s, still works: so the
    // cancel, not the end of its sleep, stopped it.
    await until(() => !workers().includes('SLOW1'), 'the cancelled worker to stop', 30_000)
    expect(workers()).toEqual(['SLOW2'])
    expect(
      sandbox
        .journal()
        .filter((e) => e.type === 'attempt.kill')
        .map((e) => [e.taskId, e.reason]),
    ).toEqual([['SLOW1', 'cancel']])
    await tick.done
    const show = (id: string) =>
      sandbox.ratchet(['task', 'show', id, '--json']).json as {
        status: string
        failedInTier: number
        attempts: Array<{ outcome: string; killReason: string | null }>
      }
    expect(show('SLOW1')).toMatchObject({
      status: 'ready',
      failedInTier: 0,
      attempts: [{ outcome: 'aborted', killReason: 'cancel' }],
    })
    expect(show('SLOW2').attempts.map((a) => a.outcome)).toEqual(['accepted'])
    expect(humanActions(sandbox, 'task.cancel')).toEqual([
      expect.objectContaining({ taskId: 'SLOW1', by: 'ui:owner', request: cancel.id }),
    ])
  }, 90_000)
})
