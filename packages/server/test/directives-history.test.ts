/** Attribution of directive changes from journal events (WP G1, DIR-2). Pure. */
import type { JournalEvent } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { changesOf, concernsSteer, directiveChanges, unseenChanges } from '../src/directives/history.ts'

const event = (seq: number, type: string, fields: Record<string, unknown> = {}): JournalEvent => ({
  seq,
  ts: `2026-11-17T10:00:${String(seq).padStart(2, '0')}.000Z`,
  type,
  ...fields,
})

describe('directive changes in the journal (WP G1)', () => {
  it('reads each kind of change with its actor', () => {
    expect(changesOf(event(1, 'decisions.changed', { by: 'lead', change: 'set', chars: 6277 }))).toEqual([
      {
        kind: 'decisions',
        seq: 1,
        at: '2026-11-17T10:00:01.000Z',
        author: 'lead',
        source: 'set',
        questionId: null,
        chars: 6277,
      },
    ])
    expect(changesOf(event(2, 'lessons.changed', { by: 'ui:owner', change: 'add', chars: 90 }))[0]).toMatchObject({
      kind: 'lessons',
      source: 'add',
      author: 'ui:owner',
    })
    expect(changesOf(event(3, 'human.action', { action: 'decide', id: 'E0040' }))[0]).toMatchObject({
      kind: 'decisions',
      source: 'answer',
      questionId: 'E0040',
      author: null,
      chars: null,
    })
    expect(
      changesOf(event(4, 'human.action', { action: 'trust', accepted: ['LESSONS.md'] })).map((c) => c.kind),
    ).toEqual(['lessons'])
    // An older release names no paths: a trust may have touched either.
    expect(changesOf(event(5, 'human.action', { action: 'trust', files: 12 })).map((c) => c.kind)).toEqual([
      'decisions',
      'lessons',
    ])
    expect(changesOf(event(6, 'human.action', { action: 'pause' }))).toEqual([])
    expect(changesOf(event(7, 'tick.idle'))).toEqual([])
  })

  it('knows which batches can concern the Steer page', () => {
    expect(concernsSteer([event(1, 'tick.idle'), event(2, 'note.added', { from: 'lead' })])).toBe(true)
    expect(concernsSteer([event(1, 'tick.idle'), event(2, 'attempt.start')])).toBe(false)
  })

  it('lists as unseen the journal changes no stored version is attributed to, up to the newest version', () => {
    const changes = directiveChanges('decisions', [
      event(10, 'decisions.changed', { by: 'lead' }),
      event(11, 'lessons.changed', { by: 'lead' }),
      event(12, 'human.action', { action: 'decide', id: 'E1', by: 'human' }),
      event(20, 'decisions.changed', { by: 'ui:owner' }),
      event(30, 'decisions.changed', { by: 'later' }),
    ])
    const unseen = unseenChanges(changes, [{ journalSeq: 15 }, { journalSeq: 20 }])
    expect(unseen.map((change) => [change.journalSeq, change.author, change.source])).toEqual([
      [12, 'human', 'answer'],
      [10, 'lead', 'set'],
    ])
    // Before the first version is stored nothing counts as unseen.
    expect(unseenChanges(changes, [])).toEqual([])
  })
})
