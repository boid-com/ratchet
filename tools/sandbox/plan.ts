/**
 * The plan a sandbox's scripted agents follow. The sandbox tool writes it to `<sandbox>/agents/plan.json`
 * (outside the repository and the state directory); the agent process reads it at every start, so a test
 * may change a task's behaviour between ticks.
 */

/** What a scripted worker does with a task. */
export type WorkerBehaviour =
  /** Writes the task's solution and ends normally. */
  | 'solve'
  /** Emits `steps` steps `stepMs` apart, then solves: a try that stays running long enough to watch. */
  | 'solve-slowly'
  /** Writes a change that fails the check for the first `failures` tries, then solves. */
  | 'fail-then-solve'
  /** Writes the task's `wrong` variant: it passes the check and breaks an acceptance statement. */
  | 'claim-done-wrong'
  /** Changes nothing and files a blocked report. */
  | 'blocked-report'
  /**
   * Files a blocked report until its brief carries the answer: a standing decision on this task's question
   * (Ratchet heads it `## <date> <id> (task-blocked, task <task id>…)` in DECISIONS.md, which every brief
   * includes); then solves. The question is asked once and the answer is followed, whoever gives it.
   */
  | 'blocked-until-answered'
  /** Names the state directory in a tool call; Ratchet's trespass monitor kills the run. */
  | 'trespass'
  /** Repeats one identical tool call until Ratchet's loop monitor kills the run. */
  | 'loop'
  /** Prints nothing for `silentMs`, then solves. */
  | 'silent'

/** What a scripted reviewer (Ratchet's verifier role) decides. */
export type ReviewerBehaviour =
  /** Verdict pass. */
  | 'approve'
  /** Verdict fail with the task's counterexample probe (Ratchet re-runs it to confirm). */
  | 'counterexample'

/** The stdout format a scripted agent speaks: Ratchet's three stream formats, and Codex's text log. */
export type AgentFormat = 'dsh-json' | 'claude-stream-json' | 'codex-text'

/** A counterexample in the shape Ratchet's verifier writes (DESIGN §7.4). */
export interface Counterexample {
  title: string
  /** Index of the violated acceptance statement. */
  acceptance: number
  cmd: string
  timeoutSec: number
  files: Record<string, string>
}

export interface TaskPlan {
  worker?: WorkerBehaviour
  reviewer?: ReviewerBehaviour
  /** Files (repository-relative) that make the check pass. */
  solution?: Record<string, string>
  /** Files that pass the check but break an acceptance statement (for `claim-done-wrong`). */
  wrong?: Record<string, string>
  /** Files that fail the check (for `fail-then-solve`). Defaults to a note file under `src/`. */
  broken?: Record<string, string>
  counterexample?: Counterexample
  /**
   * What the reviewer says it could not decide from the task (FLOW.md F6.5), in either verdict. With
   * `verification.ambiguities: "ask"` each becomes an `ambiguity` question. Default: none.
   */
  ambiguities?: string[]
  /** Tries that fail before `fail-then-solve` solves. Default 1. */
  failures?: number
  /** Steps of `solve-slowly`. Default 20. */
  steps?: number
  /** Pause between steps in milliseconds. Default: the plan's `stepMs`. */
  stepMs?: number
  /** Silence of `silent` in milliseconds. Default 3000. */
  silentMs?: number
  /** The blocked report of `blocked-report`. */
  blocker?: { summary: string; blocker: string; request: string; resumeCondition: string }
}

export interface AgentPlan {
  /** Behaviour of a task with no entry, or no `worker`. */
  worker: WorkerBehaviour
  /** Behaviour of a review of a task with no entry, or no `reviewer`. */
  reviewer: ReviewerBehaviour
  /** Default pause between the steps of a scripted run, in milliseconds. */
  stepMs: number
  /**
   * Steps the coach and the planner take, `stepMs` apart, before they finish: a run long enough to watch
   * (their lanes on Now). Default 0: they finish at once.
   */
  roleSteps?: number
  /** What the scripted planner writes, plan by plan (`planner` option of `createSandbox`). */
  planner?: PlannerScript
  tasks: Record<string, TaskPlan>
}

/**
 * What one scripted plan holds:
 * - `refused`: a root task whose check already passes on the baseline, so the contract gate refuses it, and
 *   three tasks that depend on it (they fall with it);
 * - `empty`: no task (with nothing left to run, Ratchet reads it as a claim that the goal is met).
 */
export type PlannerKind = 'refused' | 'empty'

/** The n-th plan follows `script[n - 1]`; plans after the last follow the last. */
export interface PlannerScript {
  script: PlannerKind[]
}

export const DEFAULT_BLOCKER = Object.freeze({
  summary: 'Stopped before changing anything: the task leaves a rule open.',
  blocker: 'The goal does not say how negative inputs are handled.',
  request: 'State whether negative inputs are allowed and what they return.',
  resumeCondition: 'Once a decision about negative inputs is recorded.',
})
