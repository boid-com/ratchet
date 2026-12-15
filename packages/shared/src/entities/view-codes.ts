/** Operator states, remedies, board columns and display identifiers. */
import * as v from 'valibot'
import { HOLD_KINDS, type TaskStatus } from './record-codes.ts'

// ---------------------------------------------------------------------------------------------------------
// Closed lists of this interface

/** Project modes (PRODUCT PRJ-3). */
export const PROJECT_MODES = ['observe', 'operate'] as const

export type ProjectMode = (typeof PROJECT_MODES)[number]

export const ProjectModeSchema = v.picklist(PROJECT_MODES)

/** Run states (ARCHITECTURE §5.3). */
export const RUN_STATES = ['working', 'idle', 'paused', 'stopped', 'held', 'stuck', 'not-scheduled'] as const

export type RunStateCode = (typeof RUN_STATES)[number]

/**
 * RS-1 (docs/briefs/RUN-STATES-BRIEF.md section 2): what stands in a run's way. `halted` … `budget-spent` keep
 * all new work from moving; `planning-refused` and `goal-claimed` stop planning only (the tasks that exist go on).
 */
export const STANDING_KINDS = [
  'halted',
  'stalled',
  'paused',
  'stuck',
  'not-scheduled',
  'held',
  'budget-spent',
  'planning-refused',
  'goal-claimed',
] as const

export type StandingKind = (typeof STANDING_KINDS)[number]

/** The kinds that stop planning only: the run itself still moves. */
export const PLANNING_ONLY_STANDINGS: readonly StandingKind[] = ['planning-refused', 'goal-claimed']

/**
 * Why it stands, as a code the shared words turn into a sentence. A hold's cause is its hold kind; `foreign` is a
 * `baseline` hold whose cause is work no task made (S7).
 */
export const STANDING_CAUSES = [
  'outside-edit',
  'crash-loop',
  'internal-error',
  'person',
  'halt',
  'stall',
  'dead-holder',
  'no-cycles',
  'budget',
  'plan-refused',
  'goal-claim',
  'foreign',
  ...HOLD_KINDS,
] as const

export type StandingCause = (typeof STANDING_CAUSES)[number]

/**
 * A step of what ends a standing, as a code the shared words turn into a sentence. This round shows the command
 * and never runs it (the brief's rule "show, do not act").
 */
export const REMEDY_ACTIONS = [
  'trust',
  'unhalt',
  'resume',
  'answer',
  'task-contract',
  'task-retry',
  'integration-adopt',
  'restore-branch',
  'restore',
  'trust-unchecked',
  'look-file',
  'keep-commits',
  'integration-discard',
  'start-schedule',
  'remove-checkout',
  'review',
  'new-goal',
  'look',
  'fix-suite',
  'fix-foreign',
  'decline',
  'sync',
  'doctor',
  'find-stall',
  'pause',
  'find-crash',
  'repair',
  'wait',
] as const

export type RemedyAction = (typeof REMEDY_ACTIONS)[number]

/** Who must act to end a standing: a person, or Ratchet by itself. */
export const STANDING_ACTORS = ['person', 'ratchet'] as const

export type StandingActor = (typeof STANDING_ACTORS)[number]

/** Kinds of the records a standing rests on (S1 point 3: "the records behind it one tap away"). */
export const RECORD_REF_KINDS = [
  'event',
  'file',
  'ref',
  'commit',
  'question',
  'task',
  'request',
  'plan',
  'audit',
] as const

/** RS-1 S5, S6: why one task is held while the rest of the run goes on. */
export const TASK_HELD_REASONS = ['check-missing', 'crash-loop'] as const

/**
 * Why no worker is running (PRODUCT NOW-5): exactly one is stated once no worker has run for 60 s.
 * `manager-running` and `cycle-busy` extend the PRODUCT list for the two cases it does not name: the hourly
 * manager review, and a cycle that holds the lock between steps with no activity listed.
 */
export const IDLE_REASONS = [
  'nothing-eligible',
  'planner-running',
  'manager-running',
  'reviewer-running',
  'suite-running',
  'baseline-running',
  'cycle-busy',
  'command-holds-lock',
  'paused',
  'stopped',
  'held',
  'budget-spent',
  'not-scheduled',
  'stuck',
  /** A task is first in line and no cycle runs now: it starts at the next one. */
  'between-cycles',
] as const

export type IdleReason = (typeof IDLE_REASONS)[number]

/** Failure classes of a finished try (ARCHITECTURE §5.3; the mapping lives in A5's derive module). */
export const FAILURE_CLASSES = ['product', 'check', 'scope-size', 'environment', 'operator'] as const

export type FailureClass = (typeof FAILURE_CLASSES)[number]

/** What a ready task waits for before it can run (WRK-3, NOW-5). */
export const WAIT_KINDS = ['dependencies', 'entry-check', 'discovery', 'question', 'shared-file', 'budget'] as const

export type WaitKind = (typeof WAIT_KINDS)[number]

/** Question lanes (PRODUCT NOW-2, RULINGS 14). */
export const QUESTION_LANES = ['you', 'operator'] as const

export type QuestionLane = (typeof QUESTION_LANES)[number]

/** Alert kinds (PRODUCT NOW-11). */
export const ALERT_KINDS = [
  'question-for-you',
  'question-technical',
  'stopped',
  'held',
  'idle-with-work',
  'suite-failing',
  'work-taken-back',
  'budget-high',
  /** Part of the project's state cannot be read (permissions, a link out of the project): views may be stale. */
  'unreadable',
] as const

export type AlertKind = (typeof ALERT_KINDS)[number]

/** Board columns (PRODUCT WRK-3), each a group of task statuses. */
export const BOARD_COLUMNS = [
  'proposed',
  'ready',
  'running',
  'in-review',
  'for-your-look',
  'done',
  'blocked',
  'withdrawn',
] as const

export type BoardColumn = (typeof BOARD_COLUMNS)[number]

/** Which board column each task status belongs in. */
export const BOARD_COLUMN_OF: Readonly<Record<TaskStatus, BoardColumn>> = {
  proposed: 'proposed',
  ready: 'ready',
  running: 'running',
  gated: 'in-review',
  accepted: 'for-your-look',
  merged: 'done',
  satisfied: 'done',
  blocked: 'blocked',
  failed: 'blocked',
  superseded: 'withdrawn',
  rejected: 'withdrawn',
  unknown: 'blocked',
}

/** The id of a singleton entity in a `Change` (supervisor, run state, run order, health). */
export const SINGLETON_ID = ''
