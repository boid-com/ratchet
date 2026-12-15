/** Relationships between tasks, requirements, attempts and commits. */
import * as v from 'valibot'
import { CommitIdSchema, Count, TimeSchema, TryNumber } from './review-common.ts'

// ---------------------------------------------------------------------------------------------------------
// Work graph (WRK-1): requirement → task → try → accepted commit, with dependency and replacement edges.
// ---------------------------------------------------------------------------------------------------------

/** Node ids are prefixed by kind, so one map holds every node. Task and requirement ids cannot contain `/`. */
export const workNodeId = {
  requirement: (requirementId: string) => `req:${requirementId}`,
  element: (elementId: string) => `el:${elementId}`,
  notMapped: 'group:not-mapped',
  task: (taskId: string) => `task:${taskId}`,
  try: (taskId: string, n: number) => `try:${taskId}/${n}`,
  commit: (sha: string) => `commit:${sha}`,
} as const

/** Edge ids are stable: one edge of a kind between two nodes. */
export function workEdgeId(kind: WorkEdgeKind, from: string, to: string): string {
  return `${kind}:${from}->${to}`
}

/** Where the grouping came from (ruling 17): approved discovery requirements, else `mission.requirements`. */
export const WorkGroupingSchema = v.picklist(['discovery', 'mission', 'none'])

export type WorkGrouping = v.InferOutput<typeof WorkGroupingSchema>

export const RequirementNodeSchema = v.object({
  id: v.string(),
  kind: v.literal('requirement'),
  requirementId: v.string(),
  /** A short label in the owner's words: the source when it tells this requirement apart, else its first acceptance statement. */
  label: v.string(),
  /** The quoted source text the requirement was derived from. */
  source: v.string(),
  disposition: v.picklist(['required', 'optional', 'excluded']),
  acceptanceCount: Count,
  /** Linked tasks that are accepted, merged or satisfied, and linked tasks still open (Ratchet's rule). */
  finished: Count,
  open: Count,
  /** Discovery elements that cover this requirement. */
  elements: v.array(v.string()),
})

export const ElementNodeSchema = v.object({
  id: v.string(),
  kind: v.literal('element'),
  elementId: v.string(),
  title: v.string(),
  required: v.boolean(),
  /** Ratchet's derived review state (`accepted`, `client-review`, `ready-to-build`, …), or null when unknown. */
  reviewState: v.nullable(v.string()),
})

/** The honest bucket for tasks that link to no requirement (ruling 17). */
export const NotMappedNodeSchema = v.object({
  id: v.literal(workNodeId.notMapped),
  kind: v.literal('not-mapped'),
  /** Tasks that are not withdrawn and name no requirement (Ratchet's `unlinked`). */
  count: Count,
  /** Of those, finished and still open (as a requirement node counts its tasks). */
  finished: Count,
  open: Count,
})

export const TaskNodeSchema = v.object({
  id: v.string(),
  kind: v.literal('task'),
  taskId: v.string(),
  title: v.string(),
  /** Ratchet's task status, passed through (words come from `words.ts`). */
  status: v.string(),
  statusReason: v.nullable(v.string()),
  priority: v.number(),
  /** Finished tries plus the running one. */
  tries: Count,
  /** Of those, the tries guidance reached (GDN-5). */
  guidedTries: Count,
  /** Outcome of the latest finished try. */
  lastOutcome: v.nullable(v.string()),
  /** The try number running now, or null. */
  runningTry: v.nullable(TryNumber),
  /** Guidance has reached the try running now (GDN-5). */
  runningGuided: v.boolean(),
  flags: v.array(v.string()),
  /** Rejected or superseded: hidden by default on the map. */
  withdrawn: v.boolean(),
  element: v.nullable(v.string()),
  /** Requirement ids the task's links resolve to, by Ratchet's label-to-requirement rule. */
  requirementIds: v.array(v.string()),
  /** Links that resolve to no requirement of the grouping (shown, not hidden). */
  unresolvedLinks: v.array(v.string()),
  /**
   * The tasks this one waits for, as Ratchet recorded them (existing tasks only, not reduced). The map draws
   * the direct ones among the tasks it shows (`transitiveReduction`); `depends-on` edges are reduced over all.
   */
  deps: v.array(v.string()),
  acceptedCommit: v.nullable(CommitIdSchema),
  updatedAt: v.nullable(TimeSchema),
})

export const TryNodeSchema = v.object({
  id: v.string(),
  kind: v.literal('try'),
  taskId: v.string(),
  n: TryNumber,
  /** Null while the try runs. */
  outcome: v.nullable(v.string()),
  running: v.boolean(),
  /** Guidance reached the worker during this try (GDN-5). */
  steered: v.boolean(),
  runner: v.nullable(v.string()),
  startedAt: v.nullable(TimeSchema),
  endedAt: v.nullable(TimeSchema),
  /** The candidate commit the gate built, when it got that far. */
  commit: v.nullable(CommitIdSchema),
})

export const CommitNodeSchema = v.object({
  id: v.string(),
  kind: v.literal('commit'),
  sha: CommitIdSchema,
  taskId: v.string(),
  attempt: v.nullable(TryNumber),
  /** When the commit became part of the finished-work branch. */
  acceptedAt: v.nullable(TimeSchema),
  /** State-relative path of the receipt that minted the acceptance (`evidence/T0070/1/gate.json`). */
  receipt: v.nullable(v.string()),
  /** Set when a full-suite run took this work back out. */
  takenOut: v.nullable(v.object({ batch: v.nullable(Count), at: v.nullable(TimeSchema) })),
})

export const WorkNodeSchema = v.variant('kind', [
  RequirementNodeSchema,
  ElementNodeSchema,
  NotMappedNodeSchema,
  TaskNodeSchema,
  TryNodeSchema,
  CommitNodeSchema,
])

export type WorkNode = v.InferOutput<typeof WorkNodeSchema>

export type RequirementNode = v.InferOutput<typeof RequirementNodeSchema>

export type ElementNode = v.InferOutput<typeof ElementNodeSchema>

export type NotMappedNode = v.InferOutput<typeof NotMappedNodeSchema>

export type TaskNode = v.InferOutput<typeof TaskNodeSchema>

export type TryNode = v.InferOutput<typeof TryNodeSchema>

export type CommitNode = v.InferOutput<typeof CommitNodeSchema>

export type WorkNodeKind = WorkNode['kind']

/**
 * Edge kinds. `from → to` is the map's left-to-right reading direction:
 * - `covers`: element → requirement it covers
 * - `serves`: requirement (or the not-mapped group) → task that serves it
 * - `depends-on`: prerequisite task → task that depends on it (transitively reduced, ruling 17)
 * - `replaced-by`: retired task → the accepted task that replaced it
 * - `try-of`: task → one of its tries
 * - `accepted-as`: try (or the task, when its try is unknown) → the accepted commit
 */
export const WorkEdgeKindSchema = v.picklist(['covers', 'serves', 'depends-on', 'replaced-by', 'try-of', 'accepted-as'])

export type WorkEdgeKind = v.InferOutput<typeof WorkEdgeKindSchema>

export const WorkEdgeSchema = v.object({
  id: v.string(),
  kind: WorkEdgeKindSchema,
  from: v.string(),
  to: v.string(),
})

export type WorkEdge = v.InferOutput<typeof WorkEdgeSchema>

export const WorkGraphStatsSchema = v.object({
  tasks: Count,
  requirements: Count,
  notMapped: Count,
  tries: Count,
  commits: Count,
  /** Dependency edges as recorded on the tasks, and after transitive reduction (what is drawn). */
  dependencyEdges: Count,
  reducedDependencyEdges: Count,
  /** Dependencies naming a task that does not exist. */
  danglingDependencies: Count,
})

/** `GET /api/projects/:p/graph`. Derived, never stored (ARCHITECTURE §5.3). */
export const WorkGraphSchema = v.object({
  grouping: WorkGroupingSchema,
  nodes: v.array(WorkNodeSchema),
  edges: v.array(WorkEdgeSchema),
  stats: WorkGraphStatsSchema,
  /** The moment the graph describes (now, or the `?at=` of history). */
  at: TimeSchema,
})

export type WorkGraph = v.InferOutput<typeof WorkGraphSchema>

/**
 * Transitive reduction of a dependency graph given as `[prerequisite, dependent]` pairs: keep an edge
 * only if no other path leads from the prerequisite to the dependent. Duplicates and self-loops are
 * dropped. On a cycle (Ratchet refuses them, but records are read leniently) edges inside it are kept.
 */
export function transitiveReduction(edges: readonly (readonly [string, string])[]): [string, string][] {
  const out = new Map<string, Set<string>>()
  for (const [from, to] of edges) {
    if (from === to) continue
    let targets = out.get(from)
    if (!targets) {
      targets = new Set()
      out.set(from, targets)
    }
    targets.add(to)
  }
  const descendants = new Map<string, Set<string>>()
  const reach = (start: string): Set<string> => {
    const known = descendants.get(start)
    if (known) return known
    const seen = new Set<string>()
    const stack = [...(out.get(start) ?? [])]
    while (stack.length > 0) {
      const node = stack.pop() as string
      if (seen.has(node)) continue
      seen.add(node)
      for (const next of out.get(node) ?? []) if (!seen.has(next)) stack.push(next)
    }
    descendants.set(start, seen)
    return seen
  }
  const kept: [string, string][] = []
  for (const [from, targets] of out) {
    for (const to of targets) {
      let redundant = false
      for (const other of targets) {
        if (other === to) continue
        if (reach(other).has(to) && !reach(to).has(other)) {
          redundant = true
          break
        }
      }
      if (!redundant) kept.push([from, to])
    }
  }
  return kept
}

/** What an accepted commit traces back to through the graph (PRODUCT P5). */
export interface CommitTrace {
  commit: CommitNode
  task: TaskNode | null
  try: TryNode | null
  requirementIds: string[]
}

/**
 * Follow a commit back through the graph: the `accepted-as` edge to its try (or task), `try-of` to the task,
 * and the task's resolved requirement links. Null when the commit is not in the graph.
 */
export function traceCommit(graph: WorkGraph, sha: string): CommitTrace | null {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const commit = byId.get(workNodeId.commit(sha))
  if (commit?.kind !== 'commit') return null
  const into = (kind: WorkEdgeKind, to: string) =>
    graph.edges.find((edge) => edge.kind === kind && edge.to === to)?.from ?? null
  const source = into('accepted-as', commit.id)
  const sourceNode = source === null ? undefined : byId.get(source)
  const tryNode = sourceNode?.kind === 'try' ? sourceNode : null
  const taskId = tryNode ? into('try-of', tryNode.id) : (sourceNode?.id ?? null)
  const taskNode = taskId === null ? undefined : byId.get(taskId)
  const task = taskNode?.kind === 'task' ? taskNode : null
  return { commit, task, try: tryNode, requirementIds: task ? [...task.requirementIds] : [] }
}
