/** Project health, requirements, directives and view snapshots. */
import * as v from 'valibot'
import { UNKNOWN } from './lenient.ts'
import { DISPOSITIONS, ELEMENT_STATES } from './record-codes.ts'
import { ActivitySchema, WaitingCommandSchema } from './run-records.ts'
import { Iso, Nullable, ProjectSchema, RunStateSchema } from './standing-view.ts'
import { QuestionDetailSchema, QuestionSchema, TaskSchema } from './task-records.ts'
import { AttemptSchema, RunOrderSchema, SupervisorSchema, TaskSummarySchema } from './task-view.ts'
import { ALERT_KINDS, QUESTION_LANES } from './view-codes.ts'

const HealthWindowSchema = v.object({
  /** Share of the window a local worker was generating (NOW-10), 0..1. */
  localBusyShare: Nullable(v.number()),
  /** Tries that ended or started in the window, the running one included (`metrics.mjs` attempts). */
  attempts: v.number(),
  /** Tasks accepted in the window. */
  accepted: v.number(),
  /** Accepted tries of the tries whose worker ran (`metrics.mjs` acceptRate). */
  acceptRate: Nullable(v.number()),
  falseDoneRate: Nullable(v.number()),
  triesPerAccepted: Nullable(v.number()),
  stoppedForPersonMs: v.number(),
  stoppedForPersonShare: Nullable(v.number()),
})

/**
 * How the calls Ratchet charges against its daily budget are priced (F-FU2 item 4). Ratchet charges every
 * call of a runner marked `frontier`, at an assumed price when the run reports none; `notCloud` names the
 * charged runners that are no cloud model (a scripted or a local agent), whose calls cost nothing. `priced`:
 * `cloud` when every charged runner is a cloud model (or none is charged), `none` when none is (the figure
 * is not money), `mixed` when both are (Ratchet's figure includes calls that cost nothing).
 */
export const SpendPricingSchema = v.object({
  priced: v.picklist(['cloud', 'mixed', 'none']),
  notCloud: v.array(v.object({ runner: v.string(), kind: v.picklist(['scripted', 'local']) })),
})

export type SpendPricing = v.InferOutput<typeof SpendPricingSchema>

/**
 * The `Health` entity of ARCHITECTURE §5.3: NOW-10 over the last 24 hours and over the retained journal.
 * (Named `RunHealth` because `Health` is the server's own `GET /api/health` document in `protocol.ts`.)
 */
export const RunHealthSchema = v.object({
  last24h: HealthWindowSchema,
  allTime: HealthWindowSchema,
  frontierToday: v.object({
    calls: v.number(),
    usd: v.number(),
    maxCalls: Nullable(v.number()),
    maxUsd: Nullable(v.number()),
    usdPerHour: Nullable(v.number()),
    pricing: SpendPricingSchema,
  }),
  suite: v.object({
    state: v.picklist(['passing', 'failing', 'unknown']),
    since: Nullable(Iso),
    lastRunAt: Nullable(Iso),
  }),
})

export type RunHealth = v.InferOutput<typeof RunHealthSchema>

/** A condition worth a person's attention (NOW-11). `id` is stable so an alert fires once. */
export const AlertSchema = v.object({
  id: v.string(),
  kind: v.picklist(ALERT_KINDS),
  lane: v.picklist(QUESTION_LANES),
  since: Iso,
  taskId: Nullable(v.string()),
  questionId: Nullable(v.string()),
  /** Facts for the words: the hold reason, the share of the cap, … */
  detail: Nullable(v.string()),
})

export type Alert = v.InferOutput<typeof AlertSchema>

/** One note for operators from `NOTES.md` (DIR-4). */
export const NoteSchema = v.object({ at: Nullable(Iso), from: v.string(), text: v.string() })

export type Note = v.InferOutput<typeof NoteSchema>

const DirectiveTextSchema = v.object({
  text: v.string(),
  chars: v.number(),
  /** How many characters Ratchet allows (decisions) or includes in every brief (lessons). */
  limit: Nullable(v.number()),
  /** How many characters of it reach a worker's brief. */
  inBriefs: Nullable(v.number()),
})

/** The standing decisions and the lessons for workers (DIR-1). */
export const DirectivesSchema = v.object({ decisions: DirectiveTextSchema, lessons: DirectiveTextSchema })

export type Directives = v.InferOutput<typeof DirectivesSchema>

/** A requirement of the approved plan, with the tasks that serve it (WRK-1, RULINGS 17). */
export const RequirementSchema = v.object({
  id: v.string(),
  source: Nullable(v.string()),
  disposition: v.picklist([...DISPOSITIONS, UNKNOWN]),
  acceptance: v.array(v.string()),
  element: Nullable(v.string()),
  finished: v.array(v.string()),
  open: v.array(v.string()),
})

export type Requirement = v.InferOutput<typeof RequirementSchema>

/** A reviewed element of the approved plan and its latest presentation. */
export const ElementSchema = v.object({
  id: v.string(),
  title: Nullable(v.string()),
  outcome: Nullable(v.string()),
  state: v.picklist([...ELEMENT_STATES, UNKNOWN]),
  requirements: v.array(v.string()),
  dependsOn: v.array(v.string()),
  criteria: v.array(v.string()),
  presentation: Nullable(v.string()),
  technicalPassed: Nullable(v.boolean()),
  artifacts: v.array(
    v.object({
      label: v.string(),
      kind: v.string(),
      sha256: v.string(),
      bytes: Nullable(v.number()),
      url: Nullable(v.string()),
    }),
  ),
})

export type Element = v.InferOutput<typeof ElementSchema>

/** Kinds of numbered records. */
export const RECORD_KINDS = ['plan', 'manager', 'audit', 'canary', 'batch'] as const

export type RecordKind = (typeof RECORD_KINDS)[number]

/** A summary of one numbered record (a plan, a manager review, an audit, a canary, a batch revert). */
export const RecordSummarySchema = v.object({
  kind: v.picklist(RECORD_KINDS),
  n: v.number(),
  at: Nullable(Iso),
  /** The directory exists without its result: the run is in flight, or was cut short. */
  running: v.boolean(),
  result: Nullable(v.string()),
  summary: Nullable(v.string()),
  counts: v.record(v.string(), v.number()),
})

export type RecordSummary = v.InferOutput<typeof RecordSummarySchema>

/** What the `project` topic's snapshot holds (ARCHITECTURE §10). */
export const ProjectViewSchema = v.object({
  project: ProjectSchema,
  supervisor: SupervisorSchema,
  runState: RunStateSchema,
  tasks: v.array(TaskSummarySchema),
  questions: v.array(QuestionSchema),
  activities: v.array(ActivitySchema),
  waiting: v.array(WaitingCommandSchema),
  runOrder: RunOrderSchema,
  alerts: v.array(AlertSchema),
  health: Nullable(RunHealthSchema),
})

export type ProjectView = v.InferOutput<typeof ProjectViewSchema>

/** What the `task` topic's snapshot holds: the full task, its tries and its questions. */
export const TaskViewSchema = v.object({
  task: TaskSchema,
  attempts: v.array(AttemptSchema),
  questions: v.array(QuestionDetailSchema),
})

export type TaskView = v.InferOutput<typeof TaskViewSchema>
