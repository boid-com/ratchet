/**
 * Core entities: what the server reads from a Ratchet project and sends to the browser (ARCHITECTURE §5).
 *
 * Two kinds of schema live here:
 *  - **Ratchet records** (`Task`, `AttemptSummary`, `Question`, `ActivityFile`, `Activity`, `WaitingCommand`,
 *    `LockRecord`, `StateRecord`, `JournalEvent`, `NumberedRecord`, `DiscoveryRecord`) mirror files Ratchet
 *    writes. They are lenient (RULINGS 8): parse them with `parseRecord`, which never throws and marks an
 *    odd record with `problem`. Field names are Ratchet's own, so a record parses straight from its file.
 *    Secrets never pass: a schema names no token field (a lease's and a lock's `token` are dropped here) and
 *    the server's `redact.ts` runs before anything reaches the model.
 *  - **Wire entities** (`Project`, `TaskSummary`, `Supervisor`, `RunState`, `RunOrder`, `RunHealth`, `Alert`,
 *    `Note`, `Directives`, `Requirement`, `Element`, `RecordSummary`, …) are composed or derived by the
 *    server. They are strict: `v.parse` them.
 *
 * Every closed list is exported as a constant; `words.ts` holds the words for every code.
 * All times are ISO-8601 UTC strings.
 */

import type { Alert, RunHealth } from './project-view.ts'
import {
  type Activity,
  ActivityFileSchema,
  ActivitySchema,
  DiscoveryRecordSchema,
  JournalEventSchema,
  LockRecordSchema,
  NumberedRecordSchema,
  StateRecordSchema,
  type WaitingCommand,
  WaitingCommandSchema,
} from './run-records.ts'
import type { Project, RunState } from './standing-view.ts'
import {
  AttemptSummarySchema,
  ExtraCheckSchema,
  type Question,
  QuestionDetailSchema,
  QuestionSchema,
  TaskSchema,
} from './task-records.ts'
import type { RunOrder, Supervisor, TaskSummary } from './task-view.ts'

export { parseRecord, UNKNOWN } from './lenient.ts'
export * from './project-view.ts'
export * from './record-codes.ts'
export * from './run-records.ts'
export {
  type ForeignWork,
  ForeignWorkSchema,
  type Project,
  type ProjectListItem,
  ProjectListItemSchema,
  ProjectSchema,
  type QueuedCommand,
  QueuedCommandSchema,
  REMEDY_NOTES,
  type RecordRef,
  RecordRefSchema,
  type RemedyNote,
  type RemedyStep,
  RemedyStepSchema,
  type RunState,
  RunStateSchema,
  type Standing,
  StandingSchema,
  type SuiteWait,
  SuiteWaitSchema,
  type TaskHeld,
  TaskHeldSchema,
  type Telling,
  TellingSchema,
} from './standing-view.ts'
export {
  type AttemptSummary,
  AttemptSummarySchema,
  type ClientDecision,
  ClientDecisionSchema,
  EXPLAINED_QUESTION_KINDS,
  type ExplainedQuestionKind,
  type ExtraCheck,
  ExtraCheckSchema,
  type Question,
  type QuestionDetail,
  QuestionDetailSchema,
  type QuestionFacts,
  QuestionFactsSchema,
  QuestionSchema,
  type Task,
  TaskSchema,
} from './task-records.ts'
export * from './task-view.ts'
export * from './view-codes.ts'

/**
 * The entity kinds a `Change` on the `project` topic can name, and the value each carries.
 * Singletons use `SINGLETON_ID`.
 */
export interface ProjectEntities {
  project: Project
  supervisor: Supervisor
  runState: RunState
  task: TaskSummary
  question: Question
  activity: Activity
  waiting: WaitingCommand
  runOrder: RunOrder
  alert: Alert
  health: RunHealth
}

export type ProjectEntityKind = keyof ProjectEntities

export const PROJECT_ENTITY_KINDS = [
  'project',
  'supervisor',
  'runState',
  'task',
  'question',
  'activity',
  'waiting',
  'runOrder',
  'alert',
  'health',
] as const satisfies readonly ProjectEntityKind[]

/** Every lenient record schema, by name (readers use them; the schema tests check each one is lenient). */
export const RECORD_SCHEMAS = {
  task: TaskSchema,
  attempt: AttemptSummarySchema,
  extraCheck: ExtraCheckSchema,
  question: QuestionSchema,
  questionDetail: QuestionDetailSchema,
  activity: ActivitySchema,
  activityFile: ActivityFileSchema,
  waiting: WaitingCommandSchema,
  lock: LockRecordSchema,
  state: StateRecordSchema,
  journalEvent: JournalEventSchema,
  numberedRecord: NumberedRecordSchema,
  discovery: DiscoveryRecordSchema,
} as const
