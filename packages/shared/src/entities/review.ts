/**
 * Review entities (lane E): the work graph behind the map, the integration timeline, previews and feedback.
 *
 * ARCHITECTURE §5.2–5.3 and §15, PRODUCT §6.3 and §6.7, RULINGS 17–22. These are this server's own wire
 * messages, so their schemas are strict about types; Ratchet's own records are read leniently elsewhere.
 * Fields that may be unknown are present and `null`, never absent, so both ends agree on one shape.
 */
import * as v from 'valibot'
import { CommitIdSchema, TimeSchema } from './review-common.ts'
import { IntegrationEntrySchema, TimelineSchema } from './review-timeline.ts'
import {
  WorkEdgeSchema,
  type WorkGraph,
  WorkGraphSchema,
  WorkGraphStatsSchema,
  WorkGroupingSchema,
  WorkNodeSchema,
} from './work-graph.ts'

export { CommitIdSchema } from './review-common.ts'
export * from './review-feedback.ts'
export * from './review-previews.ts'
export * from './review-summary.ts'
export * from './review-timeline.ts'
export * from './work-graph.ts'

// ---------------------------------------------------------------------------------------------------------
// The `review` topic: the work graph and the timeline of one project, kept live.
// ---------------------------------------------------------------------------------------------------------

/** Snapshot of the `review` topic (also `GET /api/projects/:p/review`). */
export const ReviewSnapshotSchema = v.object({ graph: WorkGraphSchema, timeline: TimelineSchema })

export type ReviewSnapshot = v.InferOutput<typeof ReviewSnapshotSchema>

/**
 * The entities a `Change` on the `review` topic names. A delta only replaces things that already exist
 * (a node's state, an entry's suite state, the graph's stats); whenever the set of nodes, edges or entries
 * changes, the server sends a new snapshot instead, so the order of everything stays the server's.
 */
export const REVIEW_ENTITIES = {
  node: 'graph-node',
  edge: 'graph-edge',
  graph: 'graph',
  entry: 'timeline-entry',
  timeline: 'timeline',
} as const

/** A review change: the same shape as a protocol `Change`. */
export type ReviewChange =
  | { op: 'upsert'; entity: string; id: string; value: unknown }
  | { op: 'delete'; entity: string; id: string }

const sameIds = <T>(a: readonly T[], b: readonly T[], key: (x: T) => string) =>
  a.length === b.length && a.every((x, i) => key(x) === key(b[i] as T))

/**
 * The changes that turn `prev` into `next`, or null when the structure changed (nodes, edges or timeline
 * entries added, removed or reordered) and a snapshot must be sent instead.
 */
export function diffReview(prev: ReviewSnapshot, next: ReviewSnapshot): ReviewChange[] | null {
  if (!sameIds(prev.graph.nodes, next.graph.nodes, (n) => n.id)) return null
  if (!sameIds(prev.graph.edges, next.graph.edges, (e) => e.id)) return null
  if (!sameIds(prev.timeline.entries, next.timeline.entries, (e) => String(e.seq))) return null
  const changes: ReviewChange[] = []
  const json = (x: unknown) => JSON.stringify(x)
  next.graph.nodes.forEach((node, i) => {
    if (json(node) !== json(prev.graph.nodes[i]))
      changes.push({ op: 'upsert', entity: REVIEW_ENTITIES.node, id: node.id, value: node })
  })
  next.graph.edges.forEach((edge, i) => {
    if (json(edge) !== json(prev.graph.edges[i]))
      changes.push({ op: 'upsert', entity: REVIEW_ENTITIES.edge, id: edge.id, value: edge })
  })
  const meta = (g: WorkGraph) => ({ grouping: g.grouping, stats: g.stats, at: g.at })
  if (json(meta(next.graph)) !== json(meta(prev.graph))) {
    changes.push({ op: 'upsert', entity: REVIEW_ENTITIES.graph, id: '', value: meta(next.graph) })
  }
  next.timeline.entries.forEach((entry, i) => {
    if (json(entry) !== json(prev.timeline.entries[i])) {
      changes.push({ op: 'upsert', entity: REVIEW_ENTITIES.entry, id: String(entry.seq), value: entry })
    }
  })
  if (next.timeline.tip !== prev.timeline.tip) {
    changes.push({ op: 'upsert', entity: REVIEW_ENTITIES.timeline, id: '', value: { tip: next.timeline.tip } })
  }
  return changes
}

/** Apply review changes in order; unknown entities and ids are ignored. Returns a new snapshot. */
export function applyReviewChanges(snapshot: ReviewSnapshot, changes: readonly ReviewChange[]): ReviewSnapshot {
  let { nodes, edges } = snapshot.graph
  let graph = snapshot.graph
  let entries = snapshot.timeline.entries
  let tip = snapshot.timeline.tip
  for (const change of changes) {
    if (change.op !== 'upsert') continue
    if (change.entity === REVIEW_ENTITIES.node) {
      const value = v.safeParse(WorkNodeSchema, change.value)
      if (value.success) nodes = nodes.map((n) => (n.id === change.id ? value.output : n))
    } else if (change.entity === REVIEW_ENTITIES.edge) {
      const value = v.safeParse(WorkEdgeSchema, change.value)
      if (value.success) edges = edges.map((e) => (e.id === change.id ? value.output : e))
    } else if (change.entity === REVIEW_ENTITIES.graph) {
      const value = v.safeParse(
        v.object({ grouping: WorkGroupingSchema, stats: WorkGraphStatsSchema, at: TimeSchema }),
        change.value,
      )
      if (value.success) graph = { ...graph, ...value.output }
    } else if (change.entity === REVIEW_ENTITIES.entry) {
      const value = v.safeParse(IntegrationEntrySchema, change.value)
      if (value.success) entries = entries.map((e) => (String(e.seq) === change.id ? value.output : e))
    } else if (change.entity === REVIEW_ENTITIES.timeline) {
      const value = v.safeParse(v.object({ tip: v.nullable(CommitIdSchema) }), change.value)
      if (value.success) tip = value.output.tip
    }
  }
  return { graph: { ...graph, nodes, edges }, timeline: { entries, tip } }
}
