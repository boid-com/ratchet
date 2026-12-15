import { describe, expect, it } from 'vitest'
import { buildWorkGraph, type GraphRequirement, requirementTrace } from '../src/review/graph.ts'

describe('requirement indexing', () => {
  it('reads the plan once, even when resolving many tasks', () => {
    let reads = 0
    const requirements: GraphRequirement[] = Array.from({ length: 100 }, (_, n) => ({
      get id() {
        reads++
        return 'R' + n
      },
      acceptance: ['A' + n + ': acceptable'],
    }))
    const trace = requirementTrace({
      discovery: { requirements, elements: [{ id: 'checkout', requirements: ['R7'] }] },
    })
    expect(trace).toBeTypeOf('function')
    const indexed = reads
    for (let n = 0; n < 100; n++) {
      expect(trace?.({ id: 'T' + n, element: 'checkout', requirements: ['A7', 'R7', 'A8'] })).toEqual(['R7'])
    }
    expect(reads).toBe(indexed)
  })

  it('counts each requirement and dependency once and does not inflate a running lease', () => {
    const graph = buildWorkGraph({
      at: '2026-01-01T00:00:00.000Z',
      discovery: { requirements: [{ id: 'R1' }], elements: [{ id: 'basket', requirements: ['R1', 'R1'] }] },
      tasks: [
        { id: 'one', status: 'accepted', element: 'basket', requirements: ['R1', 'R1'] },
        {
          id: 'two',
          status: 'running',
          deps: ['one', 'one', 'two', 'unknown', 'unknown'],
          element: 'basket',
          requirements: ['R1'],
          lease: { attempt: 1 },
          attempts: [{ n: 1, running: true }],
        },
      ],
      guidedRunning: new Set(['two/1']),
    })
    expect(graph.stats).toMatchObject({ tries: 1, dependencyEdges: 1, danglingDependencies: 1 })
    expect(graph.nodes.find((n) => n.kind === 'requirement')).toMatchObject({
      elements: ['basket'],
      finished: 1,
      open: 1,
    })
    expect(graph.nodes.find((n) => n.kind === 'task' && n.taskId === 'two')).toMatchObject({
      tries: 1,
      guidedTries: 1,
      runningGuided: true,
      deps: ['one'],
    })
  })
})
