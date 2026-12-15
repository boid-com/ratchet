/** Validated operator views of the project, stops and possible remedies. */
import * as v from 'valibot'
import { PENDING_REQUEST_STATES } from './run-records.ts'
import {
  IDLE_REASONS,
  ProjectModeSchema,
  RECORD_REF_KINDS,
  REMEDY_ACTIONS,
  RUN_STATES,
  STANDING_ACTORS,
  STANDING_CAUSES,
  STANDING_KINDS,
  TASK_HELD_REASONS,
} from './view-codes.ts'

// ---------------------------------------------------------------------------------------------------------
// Wire entities (strict)
export const Iso = v.string()

export const Nullable = <TSchema extends v.GenericSchema>(schema: TSchema) => v.nullable(schema)

/** A project this server knows (ARCHITECTURE §5.1). `id` is Ratchet's timer slug (RULINGS 7). */
export const ProjectSchema = v.object({
  id: v.string(),
  name: v.string(),
  repo: v.string(),
  stateDir: v.string(),
  workRoot: Nullable(v.string()),
  mode: ProjectModeSchema,
  /** The Ratchet entry point this server runs commands with (operate mode), and the one the schedule runs. */
  ratchet: v.object({ cli: Nullable(v.string()), schedule: Nullable(v.string()) }),
  /** The systemd user unit of the project's schedule, when one exists. */
  scheduleUnit: Nullable(v.string()),
  /** Agent session stores named when the project was added (RULINGS 11), read before the configured ones. */
  sessionsRoots: v.optional(v.array(v.string())),
  addedAt: Iso,
})

export type Project = v.InferOutput<typeof ProjectSchema>

/**
 * A record a standing rests on. `id`: the journal `seq` (event), a path in the state directory (file), a git ref
 * (ref), a commit, a question, task or request id. `label`: what it is, for the technical column (the event's
 * type, a violation's reason).
 */
export const RecordRefSchema = v.object({
  kind: v.picklist(RECORD_REF_KINDS),
  id: v.string(),
  label: Nullable(v.string()),
  at: Nullable(Iso),
})

export type RecordRef = v.InferOutput<typeof RecordRefSchema>

/**
 * One step of what ends a standing. `command`: the shell words to show and copy (null when the step is not a
 * command: answer a question, wait); `targets`: what it acts on (the files `trust` accepts, the question to
 * answer, the commit to adopt).
 */
/** RS-1: what a remedy step must also say, worded by `REMEDY_NOTE_WORDS`. */
export const REMEDY_NOTES = [
  'trust-takes-state',
  'restore-may-leave',
  'resumes-by-itself',
  'no-discard-command',
] as const

export type RemedyNote = (typeof REMEDY_NOTES)[number]

export const RemedyStepSchema = v.object({
  action: v.picklist(REMEDY_ACTIONS),
  /**
   * The command as it runs, to copy: Ratchet's begin with the project's own line (its entry, `--repo`, `--state`),
   * or with `<this project's ratchet>` when the server cannot name it; null when the step is not a command.
   */
  command: Nullable(v.array(v.string())),
  targets: v.array(v.string()),
  /** What the step must also say here (what it accepts, what it may leave); absent when nothing. */
  note: v.optional(v.picklist(REMEDY_NOTES)),
})

export type RemedyStep = v.InferOutput<typeof RemedyStepSchema>

/**
 * RS-1: one thing that stands in the run's way, with the answers to the owner's test (the brief, section 1):
 * since when; why (a cause code, Ratchet's own words in `detail`, and the records); what ends it (`remedy`, in
 * order; empty when it ends by itself); who must act (`actor.who`; `actor.at`: when Ratchet acts next, when
 * known); and how often Ratchet has said so while it stands (`said`: `halt.reported` or `run.stalled` lines,
 * and for a halt the cycles skipped, which is all an older release writes).
 */
export const StandingSchema = v.object({
  kind: v.picklist(STANDING_KINDS),
  since: Nullable(Iso),
  cause: v.object({
    code: v.picklist(STANDING_CAUSES),
    detail: Nullable(v.string()),
    records: v.array(RecordRefSchema),
  }),
  remedy: v.array(RemedyStepSchema),
  actor: v.object({ who: v.picklist(STANDING_ACTORS), at: Nullable(Iso) }),
  said: v.object({ times: v.number(), lastAt: Nullable(Iso), skippedCycles: v.number() }),
})

export type Standing = v.InferOutput<typeof StandingSchema>

/**
 * RS-1 S10: whether anybody is told. `configured`: `notify.cmd` is set (its content is never sent: it may hold a
 * secret); the repeat settings as configured; `last`: the last notification that went out (journal `notify`).
 */
export const TellingSchema = v.object({
  configured: v.boolean(),
  haltRepeatMinutes: v.number(),
  stallMinutes: v.number(),
  last: Nullable(v.object({ at: Iso, event: v.string(), state: v.string() })),
})

export type Telling = v.InferOutput<typeof TellingSchema>

/** RS-1 S8: accepted changes that wait for the full suite (FL-11), since when, and whether a run is due or running. */
export const SuiteWaitSchema = v.object({
  changes: v.number(),
  taskIds: v.array(v.string()),
  since: Nullable(Iso),
  running: v.boolean(),
  /** Whether the next cycle runs it (`batch.mjs` batchDue); else when it falls due by time, when known. */
  due: v.boolean(),
  dueAt: Nullable(Iso),
})

export type SuiteWait = v.InferOutput<typeof SuiteWaitSchema>

/** RS-1 S9: a command queued for the cycle (FL-1's inbox) and not yet applied, by anyone. */
export const QueuedCommandSchema = v.object({
  request: v.string(),
  command: v.string(),
  /** The arguments and options as they would be typed (`--name value`). */
  args: v.array(v.string()),
  by: Nullable(v.string()),
  since: Nullable(Iso),
  state: v.picklist(PENDING_REQUEST_STATES),
  /** Why the cycle could not apply it yet (a deferred command). */
  reason: Nullable(v.string()),
})

export type QueuedCommand = v.InferOutput<typeof QueuedCommandSchema>

/**
 * RS-1 S7: work no task made, kept aside on a branch `ratchet/foreign/<stamp>` (set aside by a failing batched
 * suite, or kept by a restore of the integration branch).
 */
export const ForeignWorkSchema = v.object({
  ref: v.string(),
  commit: v.string(),
  subject: Nullable(v.string()),
  author: Nullable(v.string()),
  at: Nullable(Iso),
  /** `suite`: taken out of a failing batched suite; `restored`: kept when the branch was put back. */
  how: v.picklist(['suite', 'restored']),
  /** When it was brought back with `ratchet integration adopt`; null while it waits on its branch. */
  adoptedAt: Nullable(Iso),
  remedy: v.array(RemedyStepSchema),
  /** The `foreign-set-aside` question Ratchet asked about it, open or answered; null when it asked none. */
  question: v.optional(Nullable(v.string())),
  /**
   * Where it stands by Ratchet's records, as `status --json` names it (FL-20): `waiting` for a person; `adopted`
   * (`integration adopt`); `dismissed` (`integration discard`: not wanted); `settled`: its question was answered
   * otherwise. Absent only from views before it.
   */
  state: v.optional(v.picklist(['waiting', 'adopted', 'dismissed', 'settled'])),
  /**
   * Ruling 40: whether it still waits for the owner by Ratchet's own records: not adopted, and its question (when
   * there is one) still open. Absent only from views before it.
   */
  waits: v.optional(v.boolean()),
})

export type ForeignWork = v.InferOutput<typeof ForeignWorkSchema>

/** RS-1 S5, S6: one task held while the rest of the run goes on, why, since when, and what ends it. */
export const TaskHeldSchema = v.object({
  reason: v.picklist(TASK_HELD_REASONS),
  since: Nullable(Iso),
  detail: Nullable(v.string()),
  question: Nullable(v.string()),
  remedy: v.array(RemedyStepSchema),
  /** Who must act, as on a standing (ruling 40 counts a held task whose remedy is a person's). Absent only from views before it. */
  actor: v.optional(v.object({ who: v.picklist(STANDING_ACTORS), at: Nullable(Iso) })),
})

export type TaskHeld = v.InferOutput<typeof TaskHeldSchema>

/** A run state with its single idle reason (NOW-5) and what it rests on. */
export const RunStateSchema = v.object({
  state: v.picklist(RUN_STATES),
  /** Set when no worker has run for 60 s, else null. */
  idleReason: Nullable(v.picklist(IDLE_REASONS)),
  /** Since when this state holds, when known. */
  since: Nullable(Iso),
  /** Facts the reason rests on, for display: a hold kind, the command holding the lock, … */
  detail: Nullable(v.string()),
  /** The number of agents working now (activities of kinds that run an agent). */
  agents: v.number(),
  /**
   * RS-1: whether the run moves (the owner's first question): no standing of a kind that stops all new work.
   * A run whose planning only is refused still moves. The RS-1 fields are absent only from views recorded
   * before RS-1 (history); the server always sends them.
   */
  moving: v.optional(v.boolean()),
  /** RS-1: what stands in the run's way, the one to read first first; empty when nothing does. */
  standing: v.optional(v.array(StandingSchema)),
  /** RS-1 S10: whether anybody is told. Null when the project's configuration cannot be read. */
  told: v.optional(Nullable(TellingSchema)),
  /** RS-1 S8: changes that wait for the full suite; null when the suite is not batched (FL-11). */
  suiteWait: v.optional(Nullable(SuiteWaitSchema)),
  /** RS-1 S9: commands queued for the cycle, oldest first. */
  queued: v.optional(v.array(QueuedCommandSchema)),
  /** RS-1 S7: work no task made, kept aside on its branch, newest first. */
  foreign: v.optional(v.array(ForeignWorkSchema)),
  /**
   * RS-CMD: the project's own Ratchet line (its entry, `--repo`, `--state`), which every command the server gives to
   * copy starts with, for a page that composes one of its own; the status route's `run.ratchet`. Null when the
   * registry names no entry.
   */
  ratchet: v.optional(Nullable(v.object({ argv: v.array(v.string()), line: v.string() }))),
})

export type RunState = v.InferOutput<typeof RunStateSchema>

/** A row of the project list (PRODUCT PRJ-1). */
export const ProjectListItemSchema = v.object({
  project: ProjectSchema,
  runState: Nullable(RunStateSchema),
  questionsForYou: v.number(),
  technicalIssues: v.number(),
  lastAcceptedAt: Nullable(Iso),
  /** Why the project cannot be read now (state directory missing, unreadable), else null. */
  problem: Nullable(v.string()),
  /**
   * Ruling 40: what waits for the owner besides questions: held tasks whose remedy is a person's, and work no task
   * made that still waits. Absent from a server before it.
   */
  waitingForYou: v.optional(v.object({ heldTasks: v.number(), setAside: v.number() })),
})

export type ProjectListItem = v.InferOutput<typeof ProjectListItemSchema>
