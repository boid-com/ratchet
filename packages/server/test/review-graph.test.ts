import { fileURLToPath } from 'node:url'
import { traceCommit, type WorkGraph, WorkGraphSchema, workNodeId } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { buildWorkGraph, type GraphTask, guidedRunning, transitiveReduction } from '../src/review/graph.ts'

const AT = '2026-11-18T16:00:00.000Z'
const sha = (n: number) => n.toString(16).padStart(40, 'a')

/** A small deterministic PRNG so property tests are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

/** Transitive closure as a set of "a>b" strings. */
function closure(nodes: string[], edges: readonly (readonly [string, string])[]): Set<string> {
  const out = new Map<string, string[]>()
  for (const [a, b] of edges) out.set(a, [...(out.get(a) ?? []), b])
  const result = new Set<string>()
  for (const start of nodes) {
    const stack = [...(out.get(start) ?? [])]
    const seen = new Set<string>()
    while (stack.length) {
      const n = stack.pop() as string
      if (seen.has(n)) continue
      seen.add(n)
      result.add(`${start}>${n}`)
      stack.push(...(out.get(n) ?? []))
    }
  }
  return result
}

const node = (graph: WorkGraph, id: string) => graph.nodes.find((n) => n.id === id)
const edgesOf = (graph: WorkGraph, kind: string) =>
  graph.edges.filter((e) => e.kind === kind).map((e) => `${e.from}->${e.to}`)

describe('transitive reduction (WP E1.2)', () => {
  it('keeps exactly the edges no other path implies, on random DAGs', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed)
      const size = 2 + Math.floor(random() * 40)
      const nodes = Array.from({ length: size }, (_, i) => `t${i}`)
      const edges: [string, string][] = []
      for (let to = 1; to < size; to++) {
        for (let from = 0; from < to; from++) if (random() < 0.15) edges.push([`t${from}`, `t${to}`])
      }
      const reduced = transitiveReduction(edges)
      const original = closure(nodes, edges)
      // Same reachability.
      expect(closure(nodes, reduced), `seed ${seed}`).toEqual(original)
      // A subset of the recorded edges.
      const recorded = new Set(edges.map(([a, b]) => `${a}>${b}`))
      for (const [a, b] of reduced) expect(recorded.has(`${a}>${b}`)).toBe(true)
      // Minimal: dropping any kept edge loses reachability.
      for (let i = 0; i < reduced.length; i++) {
        const without = reduced.filter((_, j) => j !== i)
        expect(closure(nodes, without).size, `seed ${seed} edge ${reduced[i]}`).toBeLessThan(original.size)
      }
    }
  })

  it('drops duplicates and self-loops and keeps a cycle connected', () => {
    expect(
      transitiveReduction([
        ['a', 'b'],
        ['a', 'b'],
        ['b', 'b'],
      ]),
    ).toEqual([['a', 'b']])
    const cycle = transitiveReduction([
      ['a', 'b'],
      ['b', 'a'],
      ['x', 'a'],
      ['x', 'b'],
    ])
    expect(closure(['a', 'b', 'x'], cycle)).toEqual(
      closure(
        ['a', 'b', 'x'],
        [
          ['a', 'b'],
          ['b', 'a'],
          ['x', 'a'],
          ['x', 'b'],
        ],
      ),
    )
  })
})

describe('work graph (WP E1.2, E1.4, ruling 17)', () => {
  const discovery = {
    requirements: [
      { id: 'R1', source: 'move', disposition: 'required', acceptance: ['R1-01: walk', 'R1-02: jump', 'SHARED: x'] },
      { id: 'R2', source: 'levels', disposition: 'required', acceptance: ['R2-01: jungle', 'SHARED: y'] },
      { id: 'R3', source: 'no gamepad', disposition: 'excluded', acceptance: [] },
      { id: 'R4', source: 'menus', disposition: 'required', acceptance: ['R4-01: start menu'] },
    ],
    elements: [
      { id: 'game', title: 'The game', required: true, requirements: ['R1', 'R2'] },
      { id: 'menu', title: 'Menus', required: true, requirements: ['R4'] },
    ],
  }
  const tasks: GraphTask[] = [
    {
      id: 'T1',
      title: 'Walking',
      status: 'merged',
      element: 'game',
      requirements: ['R1'],
      createdAt: '2026-01-01T00:00:01Z',
      attempts: [
        { n: 1, outcome: 'verify-fail', commit: sha(1) },
        { n: 2, outcome: 'accepted', commit: sha(2) },
      ],
      accepted: { commit: sha(2), at: AT, receipt: 'evidence/T1/2/gate.json' },
    },
    {
      id: 'T2',
      title: 'Jungle',
      status: 'running',
      element: 'game',
      requirements: ['R2-01'],
      deps: ['T1'],
      createdAt: '2026-01-01T00:00:02Z',
      attempts: [{ n: 1, outcome: 'scope-violation' }],
      lease: { attempt: 2, startedAt: AT },
    },
    // A label shared by two requirements is ambiguous; a requirement of another element does not count.
    {
      id: 'T3',
      title: 'Ambiguous',
      status: 'ready',
      element: 'game',
      requirements: ['SHARED', 'R4'],
      deps: ['T1', 'T2'],
      createdAt: '2026-01-01T00:00:03Z',
    },
    {
      id: 'T4',
      title: 'Nothing linked',
      status: 'blocked',
      deps: ['T3', 'T1', 'GONE'],
      createdAt: '2026-01-01T00:00:04Z',
    },
    { id: 'T5', title: 'Withdrawn', status: 'superseded', replacementTaskId: 'T1', createdAt: '2026-01-01T00:00:05Z' },
    {
      id: 'T6',
      title: 'Taken back out',
      status: 'ready',
      element: 'menu',
      requirements: ['R4-01'],
      createdAt: '2026-01-01T00:00:06Z',
      attempts: [
        { n: 1, outcome: 'accepted', commit: sha(6), endedAt: AT, reverted: { batch: 15, revert: sha(7), at: AT } },
      ],
    },
  ]
  const graph = buildWorkGraph({
    tasks,
    discovery,
    elementStates: { game: 'client-review' },
    runningRunners: { 'T2/2': 'local' },
    at: AT,
  })

  it('is a valid WorkGraph message', () => {
    expect(v.safeParse(WorkGraphSchema, graph).success).toBe(true)
  })

  it('resolves links by Ratchet’s rule and puts unlinked open tasks under "Not mapped"', () => {
    expect(graph.grouping).toBe('discovery')
    expect(node(graph, 'task:T2')).toMatchObject({ requirementIds: ['R2'], unresolvedLinks: [] })
    expect(node(graph, 'task:T3')).toMatchObject({ requirementIds: [], unresolvedLinks: ['SHARED', 'R4'] })
    expect(node(graph, 'task:T6')).toMatchObject({ requirementIds: ['R4'] })
    // T3 and T4 are unlinked and open; T5 is withdrawn, so it is under the group but not counted.
    expect(node(graph, workNodeId.notMapped)).toMatchObject({ count: 2, finished: 0, open: 2 })
    expect(graph.stats.notMapped).toBe(2)
    // Finished unlinked work is counted as done, not as open (on a running project all 36 were finished).
    const done = buildWorkGraph({
      tasks: [
        { id: 'A', title: 'A', status: 'merged', deps: [], requirements: [], attempts: [] },
        { id: 'B', title: 'B', status: 'ready', deps: [], requirements: [], attempts: [] },
        { id: 'C', title: 'C', status: 'superseded', deps: [], requirements: [], attempts: [] },
      ] as never,
      discovery,
      at: AT,
    })
    expect(node(done, workNodeId.notMapped)).toMatchObject({ count: 2, finished: 1, open: 1 })
    expect(edgesOf(graph, 'serves').sort()).toEqual(
      [
        'group:not-mapped->task:T3',
        'group:not-mapped->task:T4',
        'group:not-mapped->task:T5',
        'req:R1->task:T1',
        'req:R2->task:T2',
        'req:R4->task:T6',
      ].sort(),
    )
    expect(node(graph, 'req:R1')).toMatchObject({ finished: 1, open: 0, elements: ['game'] })
    expect(node(graph, 'req:R2')).toMatchObject({ finished: 0, open: 1 })
    expect(node(graph, 'el:game')).toMatchObject({ reviewState: 'client-review' })
    expect(edgesOf(graph, 'covers').sort()).toEqual(['el:game->req:R1', 'el:game->req:R2', 'el:menu->req:R4'])
  })

  it('draws reduced dependencies and counts dangling ones', () => {
    // T4 depends on T3 and T1, T3 on T1 and T2, T2 on T1: only T1→T2, T2→T3, T3→T4 remain.
    expect(edgesOf(graph, 'depends-on').sort()).toEqual(['task:T1->task:T2', 'task:T2->task:T3', 'task:T3->task:T4'])
    expect(graph.stats).toMatchObject({
      dependencyEdges: 5,
      reducedDependencyEdges: 3,
      danglingDependencies: 1,
      tasks: 6,
    })
    expect(edgesOf(graph, 'replaced-by')).toEqual(['task:T5->task:T1'])
  })

  it('shows tries, the running one and accepted or taken-out commits', () => {
    expect(node(graph, 'task:T2')).toMatchObject({ tries: 2, runningTry: 2, lastOutcome: 'scope-violation' })
    expect(node(graph, 'try:T2/2')).toMatchObject({ running: true, outcome: null, runner: 'local', startedAt: AT })
    expect(graph.stats.tries).toBe(5)
    expect(node(graph, `commit:${sha(6)}`)).toMatchObject({ takenOut: { batch: 15, at: AT }, taskId: 'T6' })
    expect(edgesOf(graph, 'accepted-as').sort()).toEqual([`try:T1/2->commit:${sha(2)}`, `try:T6/1->commit:${sha(6)}`])
    expect(graph.stats.commits).toBe(2)
  })

  it('traces every accepted commit to its task, try, receipt and requirement ids (WRK-1, P5)', () => {
    const trace = traceCommit(graph, sha(2))
    expect(trace?.task?.taskId).toBe('T1')
    expect(trace?.try?.n).toBe(2)
    expect(trace?.commit.receipt).toBe('evidence/T1/2/gate.json')
    expect(trace?.requirementIds).toEqual(['R1'])
    for (const commit of graph.nodes.filter((n) => n.kind === 'commit')) {
      const t = traceCommit(graph, commit.sha)
      expect(t?.task?.taskId, commit.sha).toBe(commit.taskId)
    }
    expect(traceCommit(graph, sha(99))).toBeNull()
  })

  it('uses mission requirements when there is no approved plan, and none when there are neither', () => {
    const mission = buildWorkGraph({
      tasks: [{ id: 'A', requirements: ['spawn'] }, { id: 'B', requirements: ['spawn-02'] }, { id: 'C' }],
      missionRequirements: { spawn: { source: 's', disposition: 'required', acceptance: ['spawn-02: visible hero'] } },
      at: AT,
    })
    expect(mission.grouping).toBe('mission')
    expect(edgesOf(mission, 'serves').sort()).toEqual([
      'group:not-mapped->task:C',
      'req:spawn->task:A',
      'req:spawn->task:B',
    ])
    const none = buildWorkGraph({ tasks: [{ id: 'A', requirements: ['R1'] }], at: AT })
    expect(none.grouping).toBe('none')
    expect(node(none, 'task:A')).toMatchObject({ requirementIds: [], unresolvedLinks: ['R1'] })
  })

  it('tolerates records with missing or odd fields', () => {
    const odd = buildWorkGraph({
      tasks: [
        {
          id: 'X',
          attempts: [{ n: 0 }, { n: 1, commit: 'not-a-sha' }],
          accepted: { commit: 'short' },
          priority: Number.NaN,
        },
      ],
      at: AT,
    })
    expect(v.safeParse(WorkGraphSchema, odd).success).toBe(true)
    expect(node(odd, 'task:X')).toMatchObject({ tries: 1, status: 'unknown', priority: 100, acceptedCommit: null })
  })

  it('agrees with Ratchet’s own requirementTrace on random plans and tasks', async () => {
    const path = fileURLToPath(new URL('../../../vendor/dsh-plugins/ratchet/src/discovery.mjs', import.meta.url))
    const ratchet = (await import(path)) as {
      requirementTrace: (
        plan: unknown,
        tasks: unknown[],
      ) => { requirements: { id: string; finished: string[]; open: string[] }[]; unlinked: string[] }
    }
    const statuses = [
      'proposed',
      'ready',
      'running',
      'accepted',
      'merged',
      'satisfied',
      'blocked',
      'failed',
      'superseded',
      'rejected',
    ]
    for (let seed = 1; seed <= 100; seed++) {
      const random = rng(seed)
      const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
      const requirements = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, i) => ({
        id: `R${i}`,
        source: 'q',
        disposition: pick(['required', 'required', 'optional', 'excluded']),
        acceptance: Array.from(
          { length: Math.floor(random() * 3) },
          (_, j) => `${random() < 0.2 ? 'L' : `R${i}-${j}`}: s`,
        ),
      }))
      const elements = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) => ({
        id: `E${i}`,
        title: `E${i}`,
        required: true,
        requirements: requirements.filter(() => random() < 0.6).map((r) => r.id),
      }))
      const labels = [...requirements.map((r) => r.id), 'R0-0', 'R1-1', 'L', 'R9', 'R2-0']
      const tasks = Array.from({ length: 1 + Math.floor(random() * 12) }, (_, i) => ({
        id: `T${i}`,
        status: pick(statuses),
        element: random() < 0.9 ? pick(elements).id : 'missing',
        requirements: Array.from({ length: Math.floor(random() * 3) }, () => pick(labels)),
      }))
      const ours = buildWorkGraph({ tasks, discovery: { requirements, elements }, at: AT })
      const theirs = ratchet.requirementTrace({ revision: 'r', requirements, elements }, tasks)
      expect(
        ours.nodes
          .filter((n) => n.kind === 'task' && !n.withdrawn && n.requirementIds.length === 0)
          .map((n) => (n.kind === 'task' ? n.taskId : ''))
          .sort(),
        `seed ${seed}`,
      ).toEqual([...theirs.unlinked].sort())
      for (const row of theirs.requirements) {
        expect(node(ours, `req:${row.id}`), `seed ${seed} ${row.id}`).toMatchObject({
          finished: row.finished.length,
          open: row.open.length,
        })
      }
    }
  })
})

describe('work graph with the server’s synthesised running try', () => {
  it('marks the try the reader added from the lease as running, not as finished', () => {
    const graph = buildWorkGraph({
      tasks: [
        {
          id: 'T9',
          status: 'running',
          attempts: [
            { n: 1, outcome: 'verify-fail' },
            { n: 2, outcome: null, running: true, runner: 'local', startedAt: AT },
          ],
          lease: { attempt: 2, startedAt: AT },
        },
      ],
      at: AT,
    })
    expect(graph.nodes.find((n) => n.id === 'task:T9')).toMatchObject({
      tries: 2,
      runningTry: 2,
      lastOutcome: 'verify-fail',
    })
    expect(graph.nodes.find((n) => n.id === 'try:T9/2')).toMatchObject({
      running: true,
      outcome: null,
      runner: 'local',
    })
    expect(graph.stats.tries).toBe(2)
  })
})

describe('guided tries (GDN-5)', () => {
  it('marks the tries Ratchet recorded as steered, and counts them on the task', () => {
    const graph = buildWorkGraph({
      tasks: [
        {
          id: 'T5',
          status: 'ready',
          attempts: [
            { n: 1, outcome: 'gate-fail', steered: true },
            { n: 2, outcome: 'verify-fail' },
          ],
        },
      ],
      at: AT,
    })
    expect(graph.nodes.find((n) => n.id === 'task:T5')).toMatchObject({
      tries: 2,
      guidedTries: 1,
      runningGuided: false,
    })
    expect(graph.nodes.find((n) => n.id === 'try:T5/1')).toMatchObject({ steered: true })
    expect(graph.nodes.find((n) => n.id === 'try:T5/2')).toMatchObject({ steered: false })
  })

  it('marks a running try guided as soon as the server knows the worker read a message', () => {
    const task = {
      id: 'T9',
      status: 'running',
      attempts: [{ n: 1, outcome: 'verify-fail' }],
      lease: { attempt: 2, startedAt: AT },
    }
    const before = buildWorkGraph({ tasks: [task], at: AT })
    expect(before.nodes.find((n) => n.id === 'task:T9')).toMatchObject({ guidedTries: 0, runningGuided: false })
    const after = buildWorkGraph({
      tasks: [task],
      guidedRunning: guidedRunning([{ id: 'T9', running: { n: 2, steered: true } }]),
      at: AT,
    })
    expect(after.nodes.find((n) => n.id === 'task:T9')).toMatchObject({ tries: 2, guidedTries: 1, runningGuided: true })
    expect(after.nodes.find((n) => n.id === 'try:T9/2')).toMatchObject({ running: true, steered: true })
    // Only the running try: a key for a finished try does not mark it.
    const stale = buildWorkGraph({ tasks: [task], guidedRunning: new Set(['T9/1']), at: AT })
    expect(stale.nodes.find((n) => n.id === 'try:T9/1')).toMatchObject({ steered: false })
  })
})

describe('requirement labels (PRODUCT P1)', () => {
  it('uses a distinctive source, else the first acceptance statement without its label', async () => {
    const { requirementLabels } = await import('../src/review/graph.ts')
    const labels = requirementLabels([
      { id: 'R01', source: 'Build a finished, polished, original platformer.', acceptance: ['R01-01: Complete game'] },
      { id: 'R03', source: 'CHARACTER, STORY, AND CONTROLS', acceptance: ['R03-01: Original expressive river otter'] },
      { id: 'R04', source: 'CHARACTER, STORY, AND CONTROLS', acceptance: ['R04-01: WASD and arrows move'] },
      { id: 'R05', source: 'shared', acceptance: [] },
      { id: 'R06', source: 'shared', acceptance: [] },
      { id: 'R07', source: `${'word '.repeat(40)}end`, acceptance: [] },
    ])
    expect(labels.get('R01')).toBe('Build a finished, polished, original platformer.')
    expect(labels.get('R03')).toBe('Original expressive river otter')
    expect(labels.get('R04')).toBe('WASD and arrows move')
    expect(labels.get('R05')).toBe('shared')
    expect((labels.get('R07') ?? '').length).toBeLessThanOrEqual(91)
    expect(labels.get('R07')?.endsWith('…')).toBe(true)
  })
})
