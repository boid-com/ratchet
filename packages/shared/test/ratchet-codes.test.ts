import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AGENT_MARKERS } from '../src/agent-markers.ts'
import {
  ACTIVITY_KINDS,
  CHECK_ORIGINS,
  HOLD_KINDS,
  KILL_REASONS,
  NOTICE_KINDS,
  OUTCOMES,
  QUESTION_KINDS,
  TASK_FLAGS,
  TASK_KINDS,
  TASK_ORIGINS,
  TASK_STATUSES,
  TEST_FIX_STATUSES,
} from '../src/entities/core.ts'

/** A module of the vendored Ratchet, by its file name in `src/`. */
async function ratchet(module: string): Promise<Record<string, readonly string[]>> {
  const path = fileURLToPath(new URL(`../../../vendor/dsh-plugins/ratchet/src/${module}`, import.meta.url))
  return (await import(path)) as Record<string, readonly string[]>
}

// A code this build does not know is read as "unknown" and its record marked partly unreadable (RULINGS 8),
// so every code the vendored Ratchet can write must be in the interface's lists. The merge of the core
// packages added nine at once (a steward task, a flaky question, the outcome check-missing, …).
describe('the interface knows every code the vendored Ratchet writes', () => {
  it('in each closed list a record field is read with', async () => {
    const ledger = await ratchet('ledger.mjs')
    const escalations = await ratchet('escalations.mjs')
    const activity = await ratchet('activity.mjs')
    const holds = await ratchet('holds.mjs')
    const lists: [string, readonly string[], readonly string[]][] = [
      ['task statuses', ledger.TASK_STATUSES ?? [], TASK_STATUSES],
      ['outcomes', ledger.OUTCOMES ?? [], OUTCOMES],
      ['task flags', [...(ledger.TASK_FLAGS ?? []), ...(ledger.FLOW_TASK_FLAGS ?? [])], TASK_FLAGS],
      ['kill reasons', ledger.KILL_REASONS ?? [], KILL_REASONS],
      ['task kinds', ledger.TASK_KINDS ?? [], TASK_KINDS],
      ['task origins', ledger.TASK_ORIGINS ?? [], TASK_ORIGINS],
      ['check origins', ledger.CHECK_ORIGINS ?? [], CHECK_ORIGINS],
      ['test fix statuses', ledger.TEST_FIX_STATUSES ?? [], TEST_FIX_STATUSES],
      [
        'question kinds',
        [...(escalations.ESCALATION_KINDS ?? []), ...(escalations.FLOW_ESCALATION_KINDS ?? [])],
        QUESTION_KINDS,
      ],
      ['activity kinds', activity.ACTIVITY_KINDS ?? [], ACTIVITY_KINDS],
      ['hold kinds', holds.HOLD_KINDS ?? [], HOLD_KINDS],
      ['notice kinds', holds.NOTICE_KINDS ?? [], NOTICE_KINDS],
    ]
    for (const [name, theirs, ours] of lists) {
      expect(theirs.length, `${name}: found in the vendored Ratchet`).toBeGreaterThan(0)
      expect(
        theirs.filter((code) => !ours.includes(code)),
        name,
      ).toEqual([])
    }
  })
})

// NX-21: the server and the sandbox tools leave every marker Ratchet knows an agent by out of its environment.
describe('the interface knows every marker the vendored Ratchet knows an agent by', () => {
  it('in AGENT_MARKERS', async () => {
    const vouch = (await ratchet('vouch.mjs')) as unknown as { AGENT_MARKERS?: Record<string, string> }
    expect(Object.keys(vouch.AGENT_MARKERS ?? {}).sort()).toEqual([...AGENT_MARKERS].sort())
  })
})
