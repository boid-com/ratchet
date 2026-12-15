/**
 * The history of a project (ARCHITECTURE §8, PRODUCT REV-8, RULINGS 22): what this server recorded about a
 * project over time. Owned by lane F.
 *
 * The server keeps a version of every entity of the `project` topic and of every task's full view whenever
 * its content changes, and mirrors the journal in full. "State as of a moment" is answered from those
 * versions by the ordinary read routes with `?at=<ISO time>` (they then carry a `HistoryMark`; a moment
 * before history starts is refused with `invalid` and `details.startsAt`); the routes below say where
 * history starts and list the versions of one record.
 *
 * Wire types: strict.
 */
import * as v from 'valibot'

const Iso = v.string()

/**
 * Kinds of recorded version: the entity kinds of the `project` topic (`PROJECT_ENTITY_KINDS`, whichever the
 * live index emits) and `task-detail`, the full view of one task (its record, tries and questions).
 */
export const TASK_DETAIL_KIND = 'task-detail'

/** `GET /api/projects/:p/history`: where this server's history of a project starts, and what it holds. */
export const HistoryInfoSchema = v.object({
  /** When this server first recorded the project: `?at=` answers from here on. Null before the first record. */
  startsAt: v.nullable(Iso),
  /** The newest moment recorded. */
  lastAt: v.nullable(Iso),
  /**
   * The journal as mirrored here: it outlives Ratchet's rotation, and also holds what the journal on disk
   * still had when this server first read it, so it usually starts before `startsAt`.
   */
  journal: v.object({
    firstSeq: v.nullable(v.number()),
    firstAt: v.nullable(Iso),
    lastSeq: v.nullable(v.number()),
    lastAt: v.nullable(Iso),
    events: v.number(),
  }),
  /**
   * When this server was watching the project, oldest first (the newest 100 periods; a period's end is
   * known to within a minute). Between two periods it was not running: a moment there shows the last state
   * it saw.
   */
  watched: v.array(v.object({ from: Iso, to: Iso })),
  /** How many versions are stored, and their size on disk in bytes (compressed). */
  versions: v.number(),
  bytes: v.number(),
})
export type HistoryInfo = v.InferOutput<typeof HistoryInfoSchema>

/** One stored version of a record: valid from `at` until `until` (null while it is the current one). */
export const VersionSchema = v.object({
  at: Iso,
  until: v.nullable(Iso),
  /** The journal `seq` the server had read when it recorded this version. */
  seq: v.number(),
  /** The record's content; present when the request asked for values. */
  value: v.optional(v.unknown()),
})
export type Version = v.InferOutput<typeof VersionSchema>

/**
 * `GET /api/projects/:p/history/versions?kind=&id=&values=1&from=&to=&limit=`: the versions of one record
 * valid within `[from, to]` (default: all), oldest first, at most `limit` (default 200, at most 2000): the
 * newest of them when `more` says there are older ones.
 */
export const VersionListSchema = v.object({
  kind: v.string(),
  id: v.string(),
  versions: v.array(VersionSchema),
  more: v.boolean(),
})
export type VersionList = v.InferOutput<typeof VersionListSchema>

// ---------------------------------------------------------------------------------------------------------
// Time series (NOW-10, SET-1; lane F's F3): what Ratchet does not keep, for the Health panel and Settings.

/** The spread of an observed sample: the median as Ratchet computes it, other quantiles by nearest rank; null while it is empty. */
export const DistributionSchema = v.object({
  count: v.number(),
  min: v.nullable(v.number()),
  p50: v.nullable(v.number()),
  p90: v.nullable(v.number()),
  p99: v.nullable(v.number()),
  max: v.nullable(v.number()),
  mean: v.nullable(v.number()),
})
export type Distribution = v.InferOutput<typeof DistributionSchema>

/** `GET /api/projects/:p/series?from=&to=` (default: the last 7 days). */
export const SeriesSchema = v.object({
  from: Iso,
  to: Iso,
  /** Where the journal mirror starts within the window (null: no event mirrored); hours before it are unknown. */
  coveredFrom: v.nullable(Iso),
  /**
   * Cloud spend as Ratchet counts it (per UTC day, growing through the day), sampled by this server
   * whenever it changed; starts when the server first saw the project.
   */
  budget: v.array(v.object({ at: Iso, day: v.nullable(v.string()), calls: v.number(), usd: v.number() })),
  /**
   * Per UTC day: the day's cloud calls and dollars (its last sample; null on a day the server did not
   * watch), and the runs of each role (from the journal).
   */
  days: v.array(
    v.object({
      day: v.string(),
      calls: v.nullable(v.number()),
      usd: v.nullable(v.number()),
      runs: v.array(v.object({ role: v.string(), frontier: v.boolean(), runs: v.number() })),
    }),
  ),
  /**
   * Per hour: the share of it a local worker was generating (null for an hour before `coveredFrom`: not
   * known, not 0), and the tries that ended in it by outcome.
   */
  hours: v.array(
    v.object({ hour: Iso, workerBusyShare: v.nullable(v.number()), tries: v.record(v.string(), v.number()) }),
  ),
  /** Observed distributions, shown next to the limits they relate to (SET-1). */
  distributions: v.object({
    /** A worker's run time per try (`limits.attemptSeconds`). */
    trySeconds: DistributionSchema,
    toolCallsPerTry: DistributionSchema,
    /** An independent review's run time (`verification.timeoutSec`). */
    reviewSeconds: DistributionSchema,
    /** A full-suite or baseline run (`project.regression.timeoutSec`); seen by this server only. */
    suiteSeconds: DistributionSchema,
    /** A command's wait for the supervisor lock; seen by this server only. */
    commandWaitSeconds: DistributionSchema,
  }),
})
export type Series = v.InferOutput<typeof SeriesSchema>
