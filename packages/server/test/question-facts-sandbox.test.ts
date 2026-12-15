/**
 * RS-3: an `ambiguity` question made by a real Ratchet (FLOW.md F6.5): a reviewer that could not decide
 * something from the task, under `verification.ambiguities: "ask"`. The live project carries the question
 * with the try it came from.
 */
import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { openLiveProject } from '../src/live/project.ts'
import { projectRecord } from './support/live-server.ts'

const sandbox = useSandboxes()

describe('the facts behind an ambiguity, on a real Ratchet (RS-3)', () => {
  it('names the task and the try whose reviewer could not decide', async () => {
    const doubt = 'Should add() of two strings join them or refuse them?'
    const s = await sandbox({ reviewer: 'approve', config: { verification: { ambiguities: 'ask' } } })
    const task = await s.addTask('add', { ambiguities: [doubt] })
    await s.tickToEnd()
    await s.until((journal) => journal.find((e) => e.type === 'escalation.open' && e.kind === 'ambiguity'))

    const live = await openLiveProject(projectRecord(s.repo, s.stateDir), { idleAfterMs: 0 })
    try {
      await live.index.refresh('reconcile')
      const asked = live.index.view().questions.find((q) => q.kind === 'ambiguity')
      expect(asked).toMatchObject({
        taskId: task.id,
        question: doubt,
        status: 'open',
        facts: { kind: 'ambiguity', attempt: 1 },
      })
      // The summary is the reviewer's own doubt, not Ratchet's suggestion (which starts with a command).
      expect(asked?.summary).toBe(`The reviewer found the task unclear: ${task.title}. ${doubt}`)
    } finally {
      live.close()
    }
  }, 120_000)
})
