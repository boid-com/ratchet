/** Validated task summaries, the active supervisor and run order. */
import * as v from 'valibot'
import { UNKNOWN } from './lenient.ts'
import { ACTIVITY_KINDS, HOLD_KINDS, LOCK_MODES, NOTICE_KINDS, OUTCOMES, TASK_STATUSES } from './record-codes.ts'
import { Iso, Nullable, TaskHeldSchema } from './standing-view.ts'
import { AttemptSummarySchema } from './task-records.ts'
import { FAILURE_CLASSES, WAIT_KINDS } from './view-codes.ts'

/** A task as the `project` topic carries it (RULINGS 9): no goal, acceptance or tries beyond the latest. */
export const TaskSummarySchema = v.object({
  id: v.string(),
  title: v.string(),
  kind: v.string(),
  status: v.picklist([...TASK_STATUSES, UNKNOWN]),
  statusReason: v.string(),
  priority: v.number(),
  origin: v.string(),
  element: Nullable(v.string()),
  requirements: v.array(v.string()),
  /**
   * The requirement ids this task counts under in Ratchet's own trace (`requirementTrace`: a link names a
   * requirement or an acceptance label, and with a plan only its element's requirements count). Empty: not
   * mapped. Null when the project has no requirements to map to.
   */
  mappedTo: v.optional(Nullable(v.array(v.string()))),
  deps: v.array(v.string()),
  replacementTaskId: Nullable(v.string()),
  /** RS-1 S5, S6: held while the rest of the run goes on (its check file exists nowhere; a crash loop); else null. */
  held: v.optional(Nullable(TaskHeldSchema)),
  flags: v.array(v.string()),
  /** Finished tries, plus one while a try runs. */
  tries: v.number(),
  /** Of those, the tries guidance reached (GDN-5: marked wherever tries are counted). */
  guidedTries: v.optional(v.number()),
  latestOutcome: Nullable(v.picklist([...OUTCOMES, UNKNOWN])),
  latestFailureClass: Nullable(v.picklist(FAILURE_CLASSES)),
  /** The latest failed try in one sentence (Ratchet's feedback, else the outcome in words), for NOW-9. */
  latestFailure: v.optional(Nullable(v.string())),
  /** The running try, when there is one; `steered`: guidance has reached it (GDN-5). */
  running: Nullable(v.object({ n: v.number(), startedAt: Nullable(Iso), steered: v.optional(v.boolean()) })),
  accepted: Nullable(v.object({ commit: v.string(), at: Nullable(Iso) })),
  /** Reviewer-added checks (NOW-9). */
  reviewerChecks: v.number(),
  createdAt: Nullable(Iso),
  updatedAt: Nullable(Iso),
  problem: Nullable(v.string()),
})

export type TaskSummary = v.InferOutput<typeof TaskSummarySchema>

/** A try with what the evidence directory and the journal add (the `task` topic, TSK-2…4). */
export const AttemptSchema = v.object({
  ...AttemptSummarySchema.entries,
  /** Names of the files in `evidence/<task>/<n>/`. */
  files: v.array(v.string()),
  /** The activity kind of the running try's current step, when it is running. */
  step: Nullable(v.picklist([...ACTIVITY_KINDS, UNKNOWN])),
})

export type Attempt = v.InferOutput<typeof AttemptSchema>

/** The supervisor of one project (ARCHITECTURE §5.1, PRODUCT NOW-6). */
export const SupervisorSchema = v.object({
  tick: v.number(),
  integration: Nullable(v.string()),
  halted: Nullable(v.object({ reason: v.string(), at: Nullable(Iso) })),
  paused: Nullable(v.object({ at: Nullable(Iso), by: Nullable(v.string()) })),
  holds: v.array(
    v.object({ kind: v.picklist([...HOLD_KINDS, UNKNOWN]), reason: Nullable(v.string()), since: Nullable(Iso) }),
  ),
  notices: v.array(
    v.object({ kind: v.picklist([...NOTICE_KINDS, UNKNOWN]), reason: Nullable(v.string()), since: Nullable(Iso) }),
  ),
  budget: v.object({
    day: Nullable(v.string()),
    calls: v.number(),
    usd: v.number(),
    maxCalls: Nullable(v.number()),
    maxUsd: Nullable(v.number()),
  }),
  /** The lock holder, without its token; `alive` is null when this server cannot judge the pid. */
  lock: Nullable(
    v.object({
      pid: v.number(),
      mode: v.picklist([...LOCK_MODES, UNKNOWN]),
      host: Nullable(v.string()),
      startedAt: Nullable(Iso),
      heartbeatAt: Nullable(Iso),
      alive: Nullable(v.boolean()),
      stale: v.boolean(),
    }),
  ),
  /** The last cycle: its number, when it started and ended, and how (`idle`, `end`, `skipped`, …). */
  lastCycle: Nullable(
    v.object({ tick: v.number(), startedAt: Nullable(Iso), endedAt: Nullable(Iso), ending: Nullable(v.string()) }),
  ),
  /**
   * The schedule (systemd timer) as its unit files say; null when the project has none known. `active` is
   * whether the timer runs now, which only `systemctl` knows and this server never asks: always null today.
   * `enabled`: whether the timer is enabled (its link in `timers.target.wants`), read from the files.
   */
  schedule: Nullable(
    v.object({
      unit: v.string(),
      active: Nullable(v.boolean()),
      enabled: v.optional(Nullable(v.boolean())),
      lastRunAt: Nullable(Iso),
      nextRunAt: Nullable(Iso),
    }),
  ),
  suite: Nullable(
    v.object({ green: Nullable(v.string()), greenAt: Nullable(Iso), failingSince: Nullable(Iso), runs: v.number() }),
  ),
  manager: Nullable(
    v.object({ lastAt: Nullable(Iso), reviews: v.number(), running: v.boolean(), summary: Nullable(v.string()) }),
  ),
  /** The Ratchet release the running cycle uses, when known. */
  release: Nullable(v.string()),
  /** The journal `seq` this view is consistent with. */
  asOfSeq: v.number(),
})

export type Supervisor = v.InferOutput<typeof SupervisorSchema>

/** One ready or waiting task in the order Ratchet would start it (WRK-3). */
export const RunOrderEntrySchema = v.object({
  taskId: v.string(),
  /** 1 for the task that starts next; null for a task that cannot start now. */
  position: Nullable(v.number()),
  waitsFor: Nullable(
    v.object({ kind: v.picklist(WAIT_KINDS), taskIds: v.array(v.string()), detail: Nullable(v.string()) }),
  ),
})

export const RunOrderSchema = v.object({ entries: v.array(RunOrderEntrySchema) })

export type RunOrderEntry = v.InferOutput<typeof RunOrderEntrySchema>

export type RunOrder = v.InferOutput<typeof RunOrderSchema>
