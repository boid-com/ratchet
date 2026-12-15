/** Integration history and the suite evidence attached to each change. */
import * as v from 'valibot'
import { CommitIdSchema, Count, TimeSchema, TryNumber } from './review-common.ts'
import { CaptureBriefSchema } from './review-summary.ts'

// ---------------------------------------------------------------------------------------------------------
// Integration timeline (REV-1): one entry per move of the finished-work branch, from the journal's hops.
// ---------------------------------------------------------------------------------------------------------

/**
 * `accept`: a task's work joined; `sync`: the user's main branch was merged in; `revert`: a full-suite run
 * took work back out; `test-fix`: an approved repair of a task's protected tests was applied.
 */
/**
 * `outside`: work no task made, taken onto the branch as it is (`integration.accepted`, by `ratchet trust`): no
 * task's check and no review ran on it (FLOW.md F15.2; RS38-M2).
 */
export const IntegrationKindSchema = v.picklist(['accept', 'sync', 'revert', 'test-fix', 'outside'])

export type IntegrationKind = v.InferOutput<typeof IntegrationKindSchema>

/** State of the full test suite on an entry: passed on it or a later tip, failed, not yet run, or undetermined. */
/** `none`: the project has no full test suite (`project.regression.cmd` is empty); only each try's check ran. */
export const SuiteStateSchema = v.picklist(['passed', 'failed', 'not-run', 'undetermined', 'none'])

export type SuiteState = v.InferOutput<typeof SuiteStateSchema>

export const IntegrationEntrySchema = v.object({
  /** Journal `seq` of the hop: unique, and the order of the timeline. */
  seq: Count,
  at: TimeSchema,
  kind: IntegrationKindSchema,
  from: v.nullable(CommitIdSchema),
  to: CommitIdSchema,
  /** For `accept`: the task and try. Null for `sync` and `revert`. */
  taskId: v.nullable(v.string()),
  attempt: v.nullable(TryNumber),
  /** The task's title as the user knows it ("what was added"). */
  title: v.nullable(v.string()),
  /** The accept was replayed onto a tip that moved meanwhile. */
  replayed: v.boolean(),
  /** For `sync`: the main-branch commit merged in. */
  main: v.nullable(CommitIdSchema),
  /** For `revert`: the batch run, the tasks it took out and its culprit. */
  batch: v.nullable(Count),
  reverted: v.array(v.string()),
  culprit: v.nullable(v.string()),
  /** For an `accept` later taken back out: when and by which batch run. */
  takenOut: v.nullable(v.object({ seq: Count, at: TimeSchema, batch: v.nullable(Count) })),
  /**
   * The first full-suite result that covers this entry. `on` is the commit the suite actually ran on: this
   * entry's own commit, or a later one that still contains this work. `batch` is null for a sync, whose
   * merge the suite checked before the branch moved.
   */
  suite: v.object({
    state: SuiteStateSchema,
    on: v.nullable(CommitIdSchema),
    batch: v.nullable(Count),
    at: v.nullable(TimeSchema),
    /** The suite failed on this work before a later run passed with it still in: when and which run. */
    failedBefore: v.nullable(v.object({ batch: v.nullable(Count), at: v.nullable(TimeSchema) })),
    /**
     * The suite ran inside the try's own check (schedule `every-attempt`), on the try's version `on`, before
     * the work joined the branch.
     */
    byTry: v.boolean(),
    /**
     * For `failed`: the first version the suite failed on, as the run that failed it found it
     * (`batch.result.commit`): this entry's own commit, or an earlier one it still contains. Null when the run
     * named none, or the state is not `failed`.
     */
    since: v.nullable(CommitIdSchema),
  }),
  /** For `test-fix`: the number of the fix of `taskId`. */
  fix: v.nullable(Count),
  /**
   * For `outside`: who took it onto the branch (`trust`) and its commits, oldest first, with their subject and
   * author when read-only git could say (null: not known).
   */
  outside: v.nullable(
    v.object({
      by: v.string(),
      commits: v.array(
        v.object({ commit: CommitIdSchema, subject: v.nullable(v.string()), author: v.nullable(v.string()) }),
      ),
    }),
  ),
  /** `git diff --shortstat from..to`, when git could be read. */
  changed: v.nullable(v.object({ files: Count, insertions: Count, deletions: Count })),
  /** Number of previews bound to `to`. */
  previews: Count,
  /** The capture recipe's run on `to` (REV-10, lane F), when the project has a recipe and it ran or will. */
  capture: v.optional(v.nullable(v.lazy(() => CaptureBriefSchema))),
})

export type IntegrationEntry = v.InferOutput<typeof IntegrationEntrySchema>

/** `GET /api/projects/:p/timeline`. Oldest first. */
export const TimelineSchema = v.object({
  entries: v.array(IntegrationEntrySchema),
  /** The current tip of the finished-work branch, as Ratchet's state records it. */
  tip: v.nullable(CommitIdSchema),
})

export type Timeline = v.InferOutput<typeof TimelineSchema>
