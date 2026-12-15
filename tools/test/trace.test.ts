/**
 * `npm run trace` is the run the film and the README describe. If the supervisor stops catching one of
 * these four cases, the documentation is wrong: this test says so first.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Sandbox } from '../sandbox/index.ts'
import { runTrace, summarize } from '../trace.ts'

let sandbox: Sandbox | undefined
afterEach(async () => {
  await sandbox?.dispose()
  sandbox = undefined
})

describe('the run in the film', () => {
  it('refuses a check that passes, restores a rewritten test, reproduces a probe and holds one task for the owner', async () => {
    sandbox = await runTrace()
    const s = sandbox
    const outcomes = (id: string) => s.task(id).attempts.map((a) => a.outcome)

    expect(s.task('readme').status).toBe('rejected')
    expect(s.task('readme').statusReason).toBe('check-passes-on-baseline')

    expect(outcomes('quantities')).toEqual(['gate-fail', 'accepted'])
    const tamper = s.journal().find((e) => e.type === 'gate.tamper')
    expect(tamper).toMatchObject({
      taskId: 'quantities',
      attempt: 1,
      paths: ['test/quantities.mjs'],
      action: 'restore',
    })

    expect(outcomes('checkout')).toEqual(['verify-fail', 'accepted'])
    const review = s.journal().find((e) => e.type === 'verify.result' && e.taskId === 'checkout')
    expect(review).toMatchObject({ decision: 'verify-fail', reproduced: 1 })

    // One question holds one task: the others were accepted after it was asked.
    expect(s.task('empty').status).toBe('blocked')
    expect(s.escalations().map((e) => e.kind)).toEqual(['task-blocked'])
    const types = s.journal().map((e) => e.type)
    expect(types.indexOf('escalation.open')).toBeLessThan(types.indexOf('integrate.result'))

    const lines = summarize(s.journal())
    expect(
      lines.some((l) => /quantities\s+attempt 1: gate-fail\s+protected test\/quantities\.mjs: restore/.test(l)),
    ).toBe(true)
    expect(lines.filter((l) => /attempt \d: accepted/.test(l))).toHaveLength(2)
  }, 120_000)
})
