/** Ruling 39: the questions the current standing names are the ones the run waits on, in the standing's order. */
import type { Standing } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { namedQuestions, stoodOn } from '../../src/routes/now/stood-on.ts'
import { question } from '../fixtures/project-view.ts'

const standing = (kind: Standing['kind'], over: Partial<Standing> = {}): Standing => ({
  kind,
  since: '2026-11-21T12:00:00.000Z',
  cause: { code: 'outside-edit', detail: null, records: [] },
  remedy: [],
  actor: { who: 'person', at: null },
  said: { times: 0, lastAt: null, skippedCycles: 0 },
  ...over,
})

describe('the questions the run stands on (ruling 39)', () => {
  it('a standing names a question by its answer step or by a question among its records', () => {
    const halt = standing('halted', {
      cause: {
        code: 'outside-edit',
        detail: null,
        records: [
          { kind: 'question', id: 'E0001', label: 'integrity', at: null },
          { kind: 'event', id: '12', label: null, at: null },
        ],
      },
    })
    const refused = standing('planning-refused', {
      remedy: [
        { action: 'answer', command: null, targets: ['E0004'] },
        { action: 'resume', command: ['ratchet', 'resume'], targets: [] },
      ],
    })
    const named = namedQuestions([halt, refused])
    expect([...named.keys()]).toEqual(['E0001', 'E0004'])
    expect(named.get('E0004')?.kind).toBe('planning-refused')
    // A question named twice keeps the first standing that names it.
    expect(
      namedQuestions([
        halt,
        standing('held', { remedy: [{ action: 'answer', command: null, targets: ['E0001'] }] }),
      ]).get('E0001')?.kind,
    ).toBe('halted')
  })

  it('only open questions, in the standing’s order; the rest stay in their lanes', () => {
    const questions = [
      question({ id: 'E0004', kind: 'plan-refused' }),
      question({ id: 'E0002', kind: 'flaky' }),
      question({ id: 'E0001', kind: 'integrity', status: 'resolved' }),
      question({ id: 'E0003', kind: 'audit' }),
    ]
    const run = [
      standing('held', { remedy: [{ action: 'answer', command: null, targets: ['E0003'] }] }),
      standing('planning-refused', { remedy: [{ action: 'answer', command: null, targets: ['E0004', 'E0001'] }] }),
    ]
    expect(stoodOn(questions, run).map(({ question, standing }) => [question.id, standing.kind])).toEqual([
      ['E0003', 'held'],
      ['E0004', 'planning-refused'],
    ])
    expect(stoodOn(questions, [])).toEqual([])
  })
})
