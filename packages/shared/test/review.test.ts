import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import {
  applyReviewChanges,
  diffReview,
  FEEDBACK_MAX_CHARS,
  FeedbackCreateSchema,
  FeedbackRouteUpdateSchema,
  FeedbackSchema,
  IntegrationEntrySchema,
  PreviewSchema,
  REVIEW_ENTITIES,
  routeCommand,
  WorkGraphSchema,
  workEdgeId,
  workNodeId,
} from '../src/index.ts'

const sha = '7e5043168fdfc1679ef21a35c68c39e67160c564'
const at = '2026-11-18T14:51:41.406Z'

describe('review contract (WP E1)', () => {
  it('node and edge ids are distinct per kind and stable', () => {
    const ids = [
      workNodeId.requirement('T0070'),
      workNodeId.element('T0070'),
      workNodeId.task('T0070'),
      workNodeId.try('T0070', 1),
      workNodeId.commit(sha),
      workNodeId.notMapped,
    ]
    expect(new Set(ids).size).toBe(ids.length)
    expect(workEdgeId('depends-on', 'task:A', 'task:B')).toBe('depends-on:task:A->task:B')
    expect(workEdgeId('depends-on', 'task:A', 'task:B')).not.toBe(workEdgeId('replaced-by', 'task:A', 'task:B'))
  })

  it('accepts a work graph with every node kind and rejects an unknown kind', () => {
    const graph = {
      grouping: 'discovery',
      at,
      stats: {
        tasks: 1,
        requirements: 1,
        notMapped: 0,
        tries: 1,
        commits: 1,
        dependencyEdges: 0,
        reducedDependencyEdges: 0,
        danglingDependencies: 0,
      },
      nodes: [
        { id: 'el:game', kind: 'element', elementId: 'game', title: 'Game', required: true, reviewState: null },
        {
          id: 'req:R07',
          kind: 'requirement',
          requirementId: 'R07',
          label: 'levels',
          source: 'levels',
          disposition: 'required',
          acceptanceCount: 3,
          finished: 1,
          open: 0,
          elements: ['game'],
        },
        { id: workNodeId.notMapped, kind: 'not-mapped', count: 0, finished: 0, open: 0 },
        {
          id: 'task:T0070',
          kind: 'task',
          taskId: 'T0070',
          title: 'Teach falling stones',
          status: 'merged',
          statusReason: 'human-ack',
          priority: 100,
          tries: 1,
          guidedTries: 0,
          lastOutcome: 'accepted',
          runningTry: null,
          runningGuided: false,
          flags: [],
          withdrawn: false,
          element: 'game',
          requirementIds: ['R07'],
          unresolvedLinks: [],
          deps: [],
          acceptedCommit: sha,
          updatedAt: at,
        },
        {
          id: 'try:T0070/1',
          kind: 'try',
          taskId: 'T0070',
          n: 1,
          outcome: 'accepted',
          running: false,
          steered: false,
          runner: 'local',
          startedAt: at,
          endedAt: at,
          commit: sha,
        },
        {
          id: `commit:${sha}`,
          kind: 'commit',
          sha,
          taskId: 'T0070',
          attempt: 1,
          acceptedAt: at,
          receipt: 'evidence/T0070/1/gate.json',
          takenOut: null,
        },
      ],
      edges: [{ id: 'serves:req:R07->task:T0070', kind: 'serves', from: 'req:R07', to: 'task:T0070' }],
    }
    expect(v.safeParse(WorkGraphSchema, graph).success).toBe(true)
    const bad = { ...graph, nodes: [{ id: 'x', kind: 'area' }] }
    expect(v.safeParse(WorkGraphSchema, bad).success).toBe(false)
  })

  it('an integration entry needs a full commit id', () => {
    const entry = {
      seq: 2997,
      at,
      kind: 'accept',
      from: '1019a2dcd2beb736dceee58f6cfb854b78c61177',
      to: sha,
      taskId: 'T0070',
      attempt: 1,
      title: 'Teach falling stones',
      replayed: false,
      main: null,
      batch: null,
      reverted: [],
      culprit: null,
      takenOut: null,
      suite: { state: 'not-run', on: null, batch: null, at: null, failedBefore: null, byTry: false, since: null },
      fix: null,
      outside: null,
      changed: { files: 5, insertions: 100, deletions: 2 },
      previews: 0,
    }
    expect(v.safeParse(IntegrationEntrySchema, entry).success).toBe(true)
    expect(v.safeParse(IntegrationEntrySchema, { ...entry, to: '7e50431' }).success).toBe(false)
  })

  it('a preview carries one of the three evidence classes', () => {
    const preview = {
      id: 'p1',
      source: 'check',
      kind: 'image',
      label: 'before.png',
      evidence: 'check',
      commit: null,
      taskId: 'T0016',
      attempt: 1,
      name: 'test-output/m00-desktop/before.png',
      mediaType: 'image/png',
      bytes: 345750,
      sha256: '052c1ff18c4bb4be541c0f363c1d260eb33c67f0a18521bfa1b23c72ca224a10',
      createdAt: at,
      discovery: null,
    }
    expect(v.safeParse(PreviewSchema, preview).success).toBe(true)
    expect(v.safeParse(PreviewSchema, { ...preview, evidence: 'seen' }).success).toBe(false)
  })

  it('feedback input is strict: trimmed, bounded to what Ratchet’s guidance takes, no stray fields', () => {
    const ok = v.safeParse(FeedbackCreateSchema, {
      anchor: { kind: 'preview', previewId: 'p1', commit: sha, region: null, time: 7 },
      text: '  the controls text overlaps the floor  ',
    })
    expect(ok.success && ok.output.text).toBe('the controls text overlaps the floor')
    const task = { kind: 'task', taskId: 'T1' }
    expect(v.safeParse(FeedbackCreateSchema, { anchor: task, text: '   ' }).success).toBe(false)
    expect(v.safeParse(FeedbackCreateSchema, { anchor: task, text: 'x'.repeat(FEEDBACK_MAX_CHARS + 1) }).success).toBe(
      false,
    )
    // Routing is not part of creating: the route comes with the command that carries it.
    expect(v.safeParse(FeedbackCreateSchema, { anchor: task, text: 'x', route: null }).success).toBe(false)
    expect(
      v.safeParse(FeedbackCreateSchema, {
        anchor: {
          kind: 'preview',
          previewId: 'p1',
          commit: null,
          region: { x: 0.2, y: 0.4, width: 2, height: 0.1 },
          time: null,
        },
        text: 'x',
      }).success,
    ).toBe(false)
    const route = { kind: 'directive' }
    expect(v.safeParse(FeedbackRouteUpdateSchema, { route, commandId: 'c1' }).success).toBe(true)
    expect(v.safeParse(FeedbackRouteUpdateSchema, { route }).success).toBe(false)
  })

  it('a feedback item records its route, the command that carried it, its hops and the tasks it reached', () => {
    const item = {
      id: 'fb-1',
      anchor: { kind: 'task', taskId: 'T0072' },
      text: 'make the jump higher',
      message: 'make the jump higher\n\n(Feedback fb-1 from the review, about task T0072.)',
      author: 'ui:owner',
      createdAt: at,
      proposedRoute: { kind: 'task-guidance', taskId: 'T0072' },
      route: { kind: 'task-guidance', taskId: 'T0072' },
      commandId: 'c1',
      state: 'in-brief',
      hops: [
        { hop: 'received', at, taskId: null, attempt: null, plan: null, commit: null, commandId: null },
        { hop: 'routed', at, taskId: 'T0072', attempt: null, plan: null, commit: null, commandId: 'c1' },
        { hop: 'in-brief', at, taskId: 'T0072', attempt: 2, plan: null, commit: null, commandId: null },
      ],
      tasks: ['T0072'],
      problem: null,
    }
    expect(v.safeParse(FeedbackSchema, item).success).toBe(true)
    expect(routeCommand({ kind: 'directive' }, 'm')).toEqual({ action: 'lessons.add', params: { text: 'm' } })
  })
})

describe('review topic changes (WP E2.2)', () => {
  const node = (id: string, status: string) => ({
    id: `task:${id}`,
    kind: 'task' as const,
    taskId: id,
    title: id,
    status,
    statusReason: null,
    priority: 100,
    tries: 0,
    guidedTries: 0,
    lastOutcome: null,
    runningTry: null,
    runningGuided: false,
    flags: [],
    withdrawn: false,
    element: null,
    requirementIds: [],
    unresolvedLinks: [],
    deps: [],
    acceptedCommit: null,
    updatedAt: null,
  })
  const stats = {
    tasks: 2,
    requirements: 0,
    notMapped: 0,
    tries: 0,
    commits: 0,
    dependencyEdges: 0,
    reducedDependencyEdges: 0,
    danglingDependencies: 0,
  }
  const snapshot = (a: string, b: string, extra: ReturnType<typeof node>[] = []) => ({
    graph: { grouping: 'none' as const, nodes: [node('A', a), node('B', b), ...extra], edges: [], stats, at },
    timeline: { entries: [], tip: null },
  })

  it('a state change becomes one node upsert that applies back to the same snapshot', () => {
    const before = snapshot('ready', 'ready')
    const after = snapshot('running', 'ready')
    const changes = diffReview(before, after)
    expect(changes).toEqual([{ op: 'upsert', entity: REVIEW_ENTITIES.node, id: 'task:A', value: after.graph.nodes[0] }])
    expect(applyReviewChanges(before, changes ?? [])).toEqual(after)
    expect(diffReview(after, after)).toEqual([])
  })

  it('a new node or a reorder asks for a snapshot', () => {
    expect(diffReview(snapshot('ready', 'ready'), snapshot('ready', 'ready', [node('C', 'ready')]))).toBeNull()
    const reordered = snapshot('ready', 'ready')
    reordered.graph.nodes.reverse()
    expect(diffReview(snapshot('ready', 'ready'), reordered)).toBeNull()
  })

  it('ignores a malformed or unknown change instead of breaking the snapshot', () => {
    const before = snapshot('ready', 'ready')
    const after = applyReviewChanges(before, [
      { op: 'upsert', entity: REVIEW_ENTITIES.node, id: 'task:A', value: { id: 'task:A', kind: 'task' } },
      { op: 'upsert', entity: 'something-else', id: 'x', value: 1 },
      { op: 'delete', entity: REVIEW_ENTITIES.node, id: 'task:B' },
    ])
    expect(after).toEqual(before)
  })
})
