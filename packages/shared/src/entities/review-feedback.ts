/** Feedback requests, routing and observed delivery events. */
import * as v from 'valibot'
import { CommitIdSchema, Count, TimeSchema, TryNumber } from './review-common.ts'

// ---------------------------------------------------------------------------------------------------------
// Feedback (REV-5, REV-6, ARCHITECTURE §15, ruling 21).
// ---------------------------------------------------------------------------------------------------------

/** A region of an image as fractions of its width and height. */
export const RegionSchema = v.object({
  x: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  y: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  width: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  height: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
})

export const FeedbackAnchorSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('preview'),
    previewId: v.string(),
    commit: v.nullable(CommitIdSchema),
    region: v.nullable(RegionSchema),
    /** Seconds into a video or audio preview. */
    time: v.nullable(v.pipe(v.number(), v.minValue(0))),
  }),
  v.strictObject({ kind: v.literal('task'), taskId: v.string() }),
  v.strictObject({ kind: v.literal('requirement'), requirementId: v.string() }),
  v.strictObject({ kind: v.literal('commit'), commit: CommitIdSchema }),
])

export type FeedbackAnchor = v.InferOutput<typeof FeedbackAnchorSchema>

/**
 * Where feedback goes (ruling 21). The defaults are task guidance, planner guidance or a directive; a
 * discovery change request reopens the reviewed element and is offered only as an explicit choice.
 */
export const FeedbackRouteSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('task-guidance'), taskId: v.string() }),
  v.strictObject({ kind: v.literal('planner-guidance'), commit: v.nullable(CommitIdSchema) }),
  v.strictObject({ kind: v.literal('directive') }),
  v.strictObject({ kind: v.literal('discovery-change'), element: v.string(), presentation: v.string() }),
])

export type FeedbackRoute = v.InferOutput<typeof FeedbackRouteSchema>

/** The hops of a feedback item's life, in order (REV-6). */
export const FeedbackHopKindSchema = v.picklist(['received', 'routed', 'in-brief', 'in-plan', 'accepted'])

export type FeedbackHopKind = v.InferOutput<typeof FeedbackHopKindSchema>

export const FeedbackHopSchema = v.object({
  hop: FeedbackHopKindSchema,
  at: TimeSchema,
  taskId: v.nullable(v.string()),
  attempt: v.nullable(TryNumber),
  plan: v.nullable(Count),
  commit: v.nullable(CommitIdSchema),
  /** The command that carried it, for `routed`. */
  commandId: v.nullable(v.string()),
})

export type FeedbackHop = v.InferOutput<typeof FeedbackHopSchema>

/** `received` until confirmed; `failed` when the routing command failed (its error is in `problem`). */
export const FeedbackStateSchema = v.picklist(['received', 'routed', 'in-brief', 'in-plan', 'accepted', 'failed'])

export type FeedbackState = v.InferOutput<typeof FeedbackStateSchema>

export const FeedbackSchema = v.object({
  id: v.string(),
  anchor: FeedbackAnchorSchema,
  text: v.string(),
  /**
   * The words routing sends to Ratchet: the text, what it is about, and the item's id, by which its hops are
   * found again in briefs and plan prompts.
   */
  message: v.string(),
  author: v.string(),
  createdAt: TimeSchema,
  /** What the interface proposes from the anchor (ARCHITECTURE §15). */
  proposedRoute: FeedbackRouteSchema,
  /** What the user confirmed; null until then. */
  route: v.nullable(FeedbackRouteSchema),
  /** The command that routed it (lane D's queue); null until routed. */
  commandId: v.nullable(v.string()),
  state: FeedbackStateSchema,
  hops: v.array(FeedbackHopSchema),
  /** Tasks it reached: the guided task, or the tasks the plan that read it made. */
  tasks: v.array(v.string()),
  problem: v.nullable(v.string()),
})

export type Feedback = v.InferOutput<typeof FeedbackSchema>

/**
 * Longest feedback text accepted. Guidance to a task or the planner is bounded at 2000 characters
 * (`GUIDANCE_MAX_CHARS`); the rest is room for what routing adds (what it is about, the item's id).
 */
export const FEEDBACK_MAX_CHARS = 1700

/** Longest routed message: what Ratchet's guidance takes. */
export const FEEDBACK_MESSAGE_MAX_CHARS = 2000

/**
 * `POST /api/projects/:p/feedback`: the item is received and a route proposed. The page routes it by issuing
 * the route's command (`routeCommand`) and reporting it with `PATCH`.
 */
export const FeedbackCreateSchema = v.strictObject({
  anchor: FeedbackAnchorSchema,
  text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(FEEDBACK_MAX_CHARS)),
})

export type FeedbackCreate = v.InferOutput<typeof FeedbackCreateSchema>

/**
 * `PATCH /api/projects/:p/feedback/:id`: the item was routed with this route by this command (issued by the
 * page through the command queue, like every action). Refused once an item is routed.
 */
export const FeedbackRouteUpdateSchema = v.strictObject({ route: FeedbackRouteSchema, commandId: v.string() })

export type FeedbackRouteUpdate = v.InferOutput<typeof FeedbackRouteUpdateSchema>

/** `GET /api/projects/:p/feedback`. Newest first. */
export const FeedbackListSchema = v.object({ items: v.array(FeedbackSchema) })

export type FeedbackList = v.InferOutput<typeof FeedbackListSchema>

/** The action that carries a route, and its parameters for a message. */
export function routeCommand(
  route: FeedbackRoute,
  message: string,
): { action: 'task.tell' | 'plan.guidance' | 'lessons.add' | 'discovery.feedback'; params: Record<string, unknown> } {
  switch (route.kind) {
    case 'task-guidance':
      return { action: 'task.tell', params: { taskId: route.taskId, text: message } }
    case 'planner-guidance':
      return { action: 'plan.guidance', params: { text: message } }
    case 'directive':
      return { action: 'lessons.add', params: { text: message } }
    case 'discovery-change':
      return {
        action: 'discovery.feedback',
        params: { elementId: route.element, presentation: route.presentation, feedback: message },
      }
  }
}
