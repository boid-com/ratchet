import { internalTermsIn, OUTCOMES, TASK_STATUSES } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { ReviewStore } from '../../src/routes/work/review.svelte.ts'
import { outcomeShort, stateLook } from '../../src/routes/work/states.ts'
import { generatedGraph } from './graph-fixture.ts'

describe('task state looks (WRK-2)', () => {
  it('gives every status a word and a glyph, and different columns different glyphs', () => {
    const byColumn = new Map<string, string>()
    for (const status of [...TASK_STATUSES, 'unknown']) {
      const look = stateLook(status)
      expect(look.label.length, status).toBeGreaterThan(0)
      expect(look.glyph.length, status).toBeGreaterThan(0)
      expect(internalTermsIn(look.label), status).toEqual([])
      const seen = byColumn.get(look.column)
      if (seen === undefined) byColumn.set(look.column, look.glyph)
    }
    // Shape, not colour, tells the columns apart.
    expect(new Set(byColumn.values()).size).toBe(byColumn.size)
    expect(stateLook('something-new').label).toBe('Unknown')
  })

  it('has short words for every outcome, free of internal terms', () => {
    for (const outcome of OUTCOMES) {
      const words = outcomeShort(outcome, false)
      // Plain words, never the raw code (codes carry hyphens).
      expect(words, outcome).toMatch(/^[a-z ]+$/)
      expect(internalTermsIn(words), outcome).toEqual([])
    }
    expect(outcomeShort(null, true)).toBe('running')
  })
})

describe('review store (WP E2.2)', () => {
  const graph = generatedGraph({ tasks: 5, requirements: 2 })
  const snapshot = { graph, timeline: { entries: [], tip: null } }

  it('takes a snapshot, applies the next delta, ignores a repeat and reports a gap', () => {
    const store = new ReviewStore('demo')
    expect(store.applyDelta(1, [])).toBe('gap') // nothing to apply to yet
    expect(store.applySnapshot(3, snapshot)).toBe(true)
    const task = graph.nodes.find((n) => n.kind === 'task')
    if (task?.kind !== 'task') throw new Error('no task')
    const changed = { ...task, status: 'running', runningTry: 1 }
    expect(store.applyDelta(4, [{ op: 'upsert', entity: 'graph-node', id: task.id, value: changed }])).toBe('applied')
    expect(store.data?.graph.nodes.find((n) => n.id === task.id)).toMatchObject({ status: 'running' })
    expect(store.applyDelta(4, [])).toBe('duplicate')
    expect(store.applyDelta(6, [])).toBe('gap')
    expect(store.rev).toBe(4)
  })

  it('reports unreadable data as an error, not as an empty map', () => {
    const store = new ReviewStore('demo')
    expect(store.applySnapshot(1, { graph: { nodes: 'no' } })).toBe(false)
    expect(store.status).toBe('error')
  })
})
