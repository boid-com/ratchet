/** Run summaries, retention and preview capture state. */

import * as v from 'valibot'
import { SpendPricingSchema, STANDING_CAUSES } from './core.ts'
import { CommitIdSchema, Count, TimeSchema, TryNumber } from './review-common.ts'

// ---------------------------------------------------------------------------------------------------------
// "Since you last looked" (REV-9): what happened between two moments, counted from the journal. Added by
// lane F (server: `packages/server/src/history/summary.ts`, which defines each list); lane E shows it.
// ---------------------------------------------------------------------------------------------------------
const SummaryItem = { seq: Count, at: TimeSchema }

export const RunSummarySchema = v.object({
  from: TimeSchema,
  to: TimeSchema,
  /** Where the counted journal starts within the window (null: no journal events are mirrored). */
  coveredFrom: v.nullable(TimeSchema),
  /** Totals; each list below holds at most its newest 200 entries. */
  counts: v.object({
    tries: Count,
    accepted: Count,
    failed: Count,
    asked: Count,
    answered: Count,
    operatorActions: Count,
    rollbacks: Count,
  }),
  /** Work that was finished: accepted, or `satisfied` (already done before any change). */
  accepted: v.array(
    v.object({
      ...SummaryItem,
      taskId: v.string(),
      title: v.nullable(v.string()),
      commit: v.nullable(CommitIdSchema),
      satisfied: v.boolean(),
    }),
  ),
  /** Tries that ended without their work being kept, with how. */
  failed: v.array(
    v.object({
      ...SummaryItem,
      taskId: v.string(),
      title: v.nullable(v.string()),
      attempt: TryNumber,
      outcome: v.string(),
      killReason: v.nullable(v.string()),
    }),
  ),
  /** Questions opened: technical issues, and plans waiting for your approval. */
  asked: v.array(
    v.object({
      ...SummaryItem,
      questionId: v.string(),
      kind: v.string(),
      taskId: v.nullable(v.string()),
      lane: v.picklist(['you', 'operator']),
    }),
  ),
  /** Questions answered, and by whom (`supervisor` when it resolved one itself). */
  answered: v.array(
    v.object({
      ...SummaryItem,
      questionId: v.string(),
      kind: v.string(),
      taskId: v.nullable(v.string()),
      lane: v.picklist(['you', 'operator']),
      by: v.nullable(v.string()),
    }),
  ),
  /** What people did: every action through Ratchet's CLI (any operator, this interface included). */
  operatorActions: v.array(
    v.object({
      ...SummaryItem,
      action: v.string(),
      by: v.nullable(v.string()),
      taskId: v.nullable(v.string()),
      questionId: v.nullable(v.string()),
      detail: v.nullable(v.string()),
    }),
  ),
  /** Full-suite runs that took finished work back out. */
  rollbacks: v.array(
    v.object({
      ...SummaryItem,
      batch: v.nullable(Count),
      culprit: v.nullable(v.string()),
      reverted: v.array(v.string()),
    }),
  ),
  /**
   * RS-1: the stretches in the window when the run stood still, oldest first: a halt from its `halt` to its
   * `unhalt` (FL-17's `halt.reported` and release da327fb's skipped cycles alike: one stretch, not one line a
   * cycle), and a stall Ratchet reported (`run.stalled`) until something moved. `from` is null when the stretch
   * began before the journal the server holds; `to` is null while it still stands.
   */
  stops: v.array(
    v.object({
      kind: v.picklist(['halted', 'stalled']),
      from: v.nullable(TimeSchema),
      to: v.nullable(TimeSchema),
      /** From `from` (or the first event of it the server holds) to `to` (or the end of the window). */
      ms: Count,
      reason: v.nullable(v.string()),
      cause: v.picklist(STANDING_CAUSES),
      /** Who ended it (`unhalt { by }`); null for a stall, or while it stands. */
      endedBy: v.nullable(v.string()),
      skippedCycles: Count,
      reported: Count,
    }),
  ),
  /**
   * Calls Ratchet charged in the window and their price, from the server's budget samples; null when it has
   * none. `pricing` says whether they are cloud-model calls (F-FU2 item 4).
   */
  spend: v.nullable(
    v.object({ calls: v.number(), usd: v.number(), complete: v.boolean(), pricing: SpendPricingSchema }),
  ),
})

export type RunSummary = v.InferOutput<typeof RunSummarySchema>

/** `GET /api/projects/:p/summary/last-look`: when the signed-in user last looked, and what happened since. */
export const LastLookSchema = v.object({ at: v.nullable(TimeSchema), summary: v.nullable(RunSummarySchema) })

export type LastLook = v.InferOutput<typeof LastLookSchema>

/** `PUT /api/projects/:p/summary/last-look`: the user looked now (or at `at`). */
export const LastLookUpdateSchema = v.strictObject({ at: v.optional(TimeSchema) })

export type LastLookUpdate = v.InferOutput<typeof LastLookUpdateSchema>

/**
 * `GET /api/history/retention`: how long this server keeps history (F-FU2 item 3). `keepDays` null keeps
 * everything. Per project: where its history now starts and about how many bytes it keeps. `prunedAt`: the
 * last time old history was forgotten (null before the first time).
 */
export const HistoryRetentionSchema = v.object({
  keepDays: v.nullable(v.number()),
  defaultDays: v.number(),
  projects: v.array(v.object({ projectId: v.string(), startsAt: v.nullable(TimeSchema), bytes: v.number() })),
  prunedAt: v.nullable(TimeSchema),
})

export type HistoryRetention = v.InferOutput<typeof HistoryRetentionSchema>

/** `PUT /api/history/retention`: whole days from 1 to 3650, or null to keep everything. */
export const HistoryRetentionUpdateSchema = v.strictObject({
  keepDays: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3650))),
})

export type HistoryRetentionUpdate = v.InferOutput<typeof HistoryRetentionUpdateSchema>

// ---------------------------------------------------------------------------------------------------------
// Capture recipes (REV-10; lane F's E8): a command run on an exported copy of an accepted commit, whose
// files become `rendered` previews of that commit.
// ---------------------------------------------------------------------------------------------------------
export const CaptureStateSchema = v.picklist(['queued', 'running', 'done', 'failed'])

export type CaptureState = v.InferOutput<typeof CaptureStateSchema>

/** What a timeline entry says about its capture. */
export const CaptureBriefSchema = v.object({ state: CaptureStateSchema, message: v.nullable(v.string()), files: Count })

export type CaptureBrief = v.InferOutput<typeof CaptureBriefSchema>

/** The project's recipe: the command, its time limit, who saved it and when (runs only for later commits). */
export const CaptureRecipeSchema = v.object({
  command: v.string(),
  timeoutSec: Count,
  savedAt: TimeSchema,
  savedBy: v.string(),
})

export type CaptureRecipe = v.InferOutput<typeof CaptureRecipeSchema>

/** `PUT /api/projects/:p/captures/recipe` (operate mode only). */
export const CaptureRecipeUpdateSchema = v.strictObject({
  command: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4000)),
  timeoutSec: v.optional(v.pipe(v.number(), v.integer(), v.minValue(5), v.maxValue(900))),
})

export type CaptureRecipeUpdate = v.InferOutput<typeof CaptureRecipeUpdateSchema>

/** One run of the recipe on one commit. */
export const CaptureRunSchema = v.object({
  commit: CommitIdSchema,
  taskId: v.nullable(v.string()),
  state: CaptureStateSchema,
  startedAt: v.nullable(TimeSchema),
  endedAt: v.nullable(TimeSchema),
  exitCode: v.nullable(v.number()),
  /** Why it failed, in words ("exited with code 3", "stopped after 120 s"), or null. */
  message: v.nullable(v.string()),
  /** The files it produced, relative to its output directory. */
  files: v.array(v.string()),
  /** The end of what it printed (at most 4 KB), for finding out why it failed. */
  output: v.string(),
})

export type CaptureRun = v.InferOutput<typeof CaptureRunSchema>

/** `GET /api/projects/:p/captures`: the recipe, its latest runs (newest first) and what recipes may use. */
export const CaptureStatusSchema = v.object({
  recipe: v.nullable(CaptureRecipeSchema),
  runs: v.array(CaptureRunSchema),
  /** Absolute paths a recipe may call, also given to it as environment variables. */
  tools: v.object({ screenshot: v.string() }),
})

export type CaptureStatus = v.InferOutput<typeof CaptureStatusSchema>
