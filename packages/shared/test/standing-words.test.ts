import { describe, expect, it } from 'vitest'
import { REMEDY_ACTIONS, STANDING_CAUSES, STANDING_KINDS } from '../src/entities/core.ts'
import {
  foreignWhyWords,
  internalTermsIn,
  NOBODY_TOLD_WORDS,
  REMEDY_WORDS,
  STANDING_ACTOR_WORDS,
  STANDING_CAUSE_WORDS,
  STANDING_WORDS,
  stallWhyWords,
  TASK_HELD_WORDS,
} from '../src/words.ts'

/** RS-1: every standing, cause, remedy and actor has words, and none of them uses a term of Ratchet's internals. */
describe('the standing in words', () => {
  it('words every code the server sends', () => {
    for (const kind of STANDING_KINDS) expect(STANDING_WORDS[kind], kind).toBeTruthy()
    for (const cause of STANDING_CAUSES) expect(STANDING_CAUSE_WORDS[cause], cause).toBeTruthy()
    for (const action of REMEDY_ACTIONS) expect(REMEDY_WORDS[action], action).toBeTruthy()
  })

  it('in plain words only', () => {
    const all = [
      ...Object.values(STANDING_WORDS),
      ...Object.values(STANDING_CAUSE_WORDS),
      ...Object.values(REMEDY_WORDS),
      ...Object.values(STANDING_ACTOR_WORDS),
      ...Object.values(TASK_HELD_WORDS),
      NOBODY_TOLD_WORDS,
    ]
    for (const text of all) expect(internalTermsIn(text), text).toEqual([])
  })
})

describe('why a stall stands, in the owner’s words (lane R)', () => {
  it('names the ready task, the blocked one it waits for, and the question that waits for an answer', () => {
    const task = (id: string, label: string) => ({ kind: 'task', id, label })
    expect(
      stallWhyWords([
        { kind: 'event', id: '41', label: 'run.stalled' },
        task('sum', 'ready'),
        task('add', 'blocked-report'),
        { kind: 'question', id: 'E0001', label: 'task-blocked' },
      ]),
    ).toBe('sum waits for add, which waits for your answer (E0001)')
    expect(stallWhyWords([task('mul', 'ready'), task('sum', 'ready'), task('add', 'human-hold')])).toBe(
      'mul and sum wait for add, which is blocked',
    )
    expect(stallWhyWords([task('mul', 'ready')])).toBeNull()
    expect(internalTermsIn('sum waits for add, which waits for your answer (E0001)')).toEqual([])
  })
})

describe('which work no task made the suite fails on, in the owner’s words (lane R, RS38-M1)', () => {
  it('names each commit with its subject and author, and that trust took it in unchecked when the records say so', () => {
    const commit = (id: string, label: string) => ({ kind: 'commit', id, label })
    const accepted = { kind: 'event', id: '9', label: 'integration.accepted' }
    expect(foreignWhyWords([commit('d21bad8f4fefa000', 'mul by hand by Sandbox Human'), accepted])).toBe(
      'd21bad8f (mul by hand by Sandbox Human) is not the work of a task; ratchet trust took it in unchecked',
    )
    expect(foreignWhyWords([commit('aaaaaaaa11', 'one'), commit('bbbbbbbb22', 'two')])).toBe(
      'aaaaaaaa (one) and bbbbbbbb (two) are not the work of a task',
    )
    expect(foreignWhyWords([{ kind: 'event', id: '1', label: 'batch.result' }])).toBeNull()
    expect(internalTermsIn('d21bad8f (x) is not the work of a task; ratchet trust took it in unchecked')).toEqual([])
  })
})
