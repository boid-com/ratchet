import { INTERNAL_TERMS, internalTermsIn, OPERATOR_ACTION_WORDS, type RunSummary } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { actorWords, EXAMPLES, eventful, sinceLines } from '../../src/routes/history/since-model.ts'

const at = '2026-11-19T01:00:00.000Z'
function summary(over: Partial<RunSummary> = {}): RunSummary {
  const empty: RunSummary = {
    from: at,
    to: at,
    coveredFrom: at,
    counts: { tries: 0, accepted: 0, failed: 0, asked: 0, answered: 0, operatorActions: 0, rollbacks: 0 },
    accepted: [],
    failed: [],
    asked: [],
    answered: [],
    operatorActions: [],
    rollbacks: [],
    stops: [],
    spend: null,
  }
  return { ...empty, ...over }
}

describe('since you last looked, in words (REV-9)', () => {
  it('says nothing when nothing happened', () => {
    expect(sinceLines(summary())).toEqual([])
    expect(eventful(summary())).toBe(false)
  })

  it('one line per kind, newest examples first, and how many more', () => {
    const accepted = Array.from({ length: 6 }, (_, n) => ({
      seq: n,
      at,
      taskId: `T${n}`,
      title: `Task ${n}`,
      commit: null,
      satisfied: false,
    }))
    const lines = sinceLines(
      summary({
        counts: { tries: 9, accepted: 6, failed: 1, asked: 0, answered: 1, operatorActions: 1, rollbacks: 0 },
        accepted,
        failed: [{ seq: 10, at, taskId: 'T9', title: null, attempt: 2, outcome: 'gate-fail', killReason: null }],
        answered: [
          { seq: 11, at, questionId: 'E0001', kind: 'task-blocked', taskId: 'T9', lane: 'operator', by: 'supervisor' },
        ],
        operatorActions: [
          { seq: 12, at, action: 'review.ack', by: 'ui:owner', taskId: 'T1', questionId: null, detail: null },
        ],
      }),
    )
    expect(lines.map((line) => line.kind)).toEqual(['accepted', 'failed', 'answered', 'operator'])
    const finished = lines[0]
    expect(finished?.words).toBe('6 tasks finished')
    expect(finished?.items.map((item) => item.text)).toEqual(['Task 5', 'Task 4', 'Task 3', 'Task 2'])
    expect(finished?.items).toHaveLength(EXAMPLES)
    expect(finished?.more).toBe(2)
    expect(lines[1]?.words).toBe('1 try did not work out')
    expect(lines[1]?.items[0]?.text).toBe(
      "T9, try 2: the change did not pass the task's test, or it broke an existing test",
    )
    expect(lines[2]?.items[0]?.text).toContain('settled by Ratchet itself')
    expect(lines[3]?.items[0]?.text).toBe('Owner (in this interface) looked at finished work')
  })

  it('an outcome or action this interface does not know is still said', () => {
    const lines = sinceLines(
      summary({
        counts: { tries: 1, accepted: 0, failed: 1, asked: 0, answered: 0, operatorActions: 1, rollbacks: 0 },
        failed: [{ seq: 1, at, taskId: 'T1', title: 'One', attempt: 1, outcome: 'brand-new', killReason: 'odd' }],
        operatorActions: [{ seq: 2, at, action: 'frobnicate', by: null, taskId: null, questionId: null, detail: null }],
      }),
    )
    expect(lines[0]?.items[0]?.text).toBe('One, try 1: ended in a way this interface does not know')
    expect(lines[1]?.items[0]?.text).toBe('An operator frobnicate')
  })

  it('the words for what people did use none of ratchet’s internal terms', () => {
    for (const words of Object.values(OPERATOR_ACTION_WORDS)) expect(internalTermsIn(words), words).toEqual([])
    expect(INTERNAL_TERMS.length).toBeGreaterThan(0)
  })

  it('names who did it as Steer does, never by a raw code (seen on the real run: "answered by human")', () => {
    expect(actorWords('human')).toBe('an operator (at the command line)')
    expect(actorWords('ui:owner')).toBe('owner (in this interface)')
    expect(actorWords('ratchet')).toBe('Ratchet itself')
    expect(actorWords(null)).toBe('an operator')
    expect(actorWords('lead')).toBe('lead')
  })

  it('every item says when it happened (three alike questions on the real run were otherwise indistinguishable)', () => {
    const lines = sinceLines(
      summary({
        counts: { tries: 0, accepted: 0, failed: 0, asked: 2, answered: 0, operatorActions: 0, rollbacks: 0 },
        asked: [
          { seq: 3, at: '2026-11-18T20:10:00.000Z', questionId: 'E1', kind: 'infra', taskId: null, lane: 'operator' },
          { seq: 7, at: '2026-11-18T21:30:00.000Z', questionId: 'E2', kind: 'infra', taskId: null, lane: 'operator' },
        ],
      }),
    )
    // Newest first, as every line is listed; each question by its id, as the Needs-you cards show it.
    expect(lines[0]?.items.map((item) => item.at)).toEqual(['2026-11-18T21:30:00.000Z', '2026-11-18T20:10:00.000Z'])
    expect(lines[0]?.items.map((item) => item.text.split(' · ')[0])).toEqual(['E2', 'E1'])
  })
})
