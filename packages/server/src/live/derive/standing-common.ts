/** Shared run facts and command rendering for operator remedies. */
import {
  type IdleReason,
  type Question,
  type RecordRef,
  type RemedyStep,
  type RequestFile,
  type RunState,
  type StateRecord,
  type Supervisor,
  type Task,
  UNKNOWN_RATCHET,
} from '@ratchet-ui/shared'
import type { ConfigFacts } from '../../ratchet/read/config.ts'
import type { JournalFacts } from './journal-facts.ts'

export interface StandingInput {
  supervisor: Supervisor
  /** The run state of `run.ts` (its state, idle reason and since). */
  runState: RunState
  /**
   * Why no worker runs, as `run.ts` idleReasonOf says it now, without the minute the run state waits before it
   * states a reason (null while a worker runs). What the records already show (no cycle for hours, the budget
   * spent) stands from the first look.
   */
  reasonNow: { reason: IdleReason; detail: string | null } | null
  facts: JournalFacts
  config: ConfigFacts
  questions: readonly Question[]
  /** The open question each hold asked (`context.hold` of the question `holds.mjs` opens), by hold kind. */
  holdQuestions: ReadonlyMap<string, string>
  /** Every `requests/<id>.json` (FLOW.md F1). */
  requests: readonly RequestFile[]
  /** `state.json`, for the batched suite's record (`batch`). */
  state: StateRecord | null
  /** Every task (a stall counts those with status `ready`, as Ratchet's `stalledSince` does). */
  tasks: readonly Task[]
  /** Whether the full suite runs now (an activity of kind `regression`). */
  suiteRunning: boolean
  /** The capabilities of the project's Ratchet release (`ratchet/capabilities.ts`); null when not known. */
  capabilities?: readonly string[] | null
  /**
   * The project's own Ratchet line (`ratchet/command-line.ts`: its entry, `--repo`, `--state`), which every remedy's
   * Ratchet command starts with; null when the server cannot name it.
   */
  ratchet?: readonly string[] | null
  /** The repository and the state directory, for the steps that are not Ratchet's (git, a file to look at). */
  repo: string
  stateDir: string
  /** The subject and author of a commit no task made, when git has told the server (null: not known). */
  described?: (commit: string) => { subject: string | null; author: string | null } | null
  now: Date
}

export const NOT_SAID = { times: 0, lastAt: null, skippedCycles: 0 }

export const step = (action: RemedyStep['action'], command: string[] | null, targets: string[] = []): RemedyStep => ({
  action,
  command,
  targets,
})

export const event = (seq: number, label: string, at: string | null): RecordRef => ({
  kind: 'event',
  id: String(seq),
  label,
  at,
})

/** The open question Ratchet asked about it, as a record and as the question to answer. */
export function openQuestion(questions: readonly Question[], kinds: readonly string[]): Question | null {
  return questions.find((question) => question.status === 'open' && kinds.includes(question.kind)) ?? null
}

/** Whether the project's release declares a capability (unknown: only what every release since da327fb has). */
export const capable = (input: StandingInput) => (capability: string) =>
  input.capabilities?.includes(capability) ?? false

/**
 * Every Ratchet step starts with the project's own line (RS-CMD): a bare `ratchet` fails on a machine without one on
 * the PATH, and one there could be another release acting on this run's state. Steps are built as `ratchet …`
 * and given the line here, once.
 */
export function lineOf(ratchet: readonly string[] | null): (step: RemedyStep) => RemedyStep {
  return (remedy) =>
    remedy.command?.[0] === 'ratchet'
      ? { ...remedy, command: [...(ratchet ?? [UNKNOWN_RATCHET]), ...remedy.command.slice(1)] }
      : remedy
}
