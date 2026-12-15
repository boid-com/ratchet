/**
 * Tasks and tries as the interface shows them: a summary for the `project` topic (RULINGS 9) and the tries
 * of the `task` topic, with the running try synthesised from the lease, the journal's `attempt.start` and
 * the activity (ARCHITECTURE §5.1).
 */
import {
  type Activity,
  type Attempt,
  type AttemptSummary,
  type Task,
  type TaskSummary,
  tryWords,
} from '@ratchet-ui/shared'
import { failureClass } from './failure.ts'
import { type JournalFacts, tryKey } from './journal-facts.ts'
import { firstSentence } from './questions.ts'

const NONE: ReadonlySet<string> = new Set()

/**
 * The try a running task is on, from its lease; null for a task that is not running.
 * @param guided the running tries (`tryKey`) whose runner has already given the worker a message
 */
export function runningTry(task: Task, facts: JournalFacts, guided: ReadonlySet<string> = NONE): AttemptSummary | null {
  if (task.status !== 'running' || task.lease === null) return null
  const n = task.lease.attempt
  const start = facts.starts.get(tryKey(task.id, n))
  return {
    n,
    tier: task.tier,
    runner: start?.runner ?? null,
    base: null,
    contractBase: null,
    startedAt: start?.at ?? task.lease.startedAt,
    endedAt: null,
    ended: null,
    killReason: null,
    claimedDone: null,
    outcome: null,
    cause: null,
    commit: null,
    tree: null,
    feedback: null,
    evidence: `evidence/${task.id}/${n}`,
    coaching: null,
    reverted: null,
    // Ratchet records it when it collects the run; the runner's receipt says it as soon as the worker has it.
    steered: guided.has(tryKey(task.id, n)),
    running: true,
    failureClass: null,
    ms: null,
    toolCalls: null,
    outputTokens: null,
  }
}

/** Every try of a task, finished ones with their journal numbers, then the running one (see `runningTry`). */
export function triesOf(task: Task, facts: JournalFacts, guided: ReadonlySet<string> = NONE): AttemptSummary[] {
  const finished = task.attempts.map((attempt) => {
    const key = tryKey(task.id, attempt.n)
    const end = facts.ends.get(key)
    const classified = { ...attempt, failureClass: failureClass(attempt, facts.supervisorHalts.has(key)) }
    return end === undefined
      ? classified
      : { ...classified, ms: end.ms, toolCalls: end.toolCalls, outputTokens: end.outputTokens }
  })
  const running = runningTry(task, facts, guided)
  return running === null || finished.some((attempt) => attempt.n === running.n) ? finished : [...finished, running]
}

/**
 * The latest failure in one sentence (NOW-9), from Ratchet's feedback to the worker: the violated acceptance
 * statement when the review names one (the opening sentence is the same boilerplate for every review), else
 * the opening sentence without its `<outcome>:` label.
 */
export function failureSentence(feedback: string | null): string | null {
  if (feedback === null) return null
  const violated = feedback.split('\n').find((line) => line.startsWith('Violated acceptance statement:'))
  if (violated !== undefined) return firstSentence(violated, 240)
  const sentence = firstSentence(feedback.replace(/^\s*[a-z]+(?:-[a-z]+)*:\s+/, ''))
  return sentence === null ? null : sentence.charAt(0).toUpperCase() + sentence.slice(1)
}

export function taskSummary(
  task: Task,
  facts: JournalFacts,
  mappedTo: string[] | null = null,
  guided: ReadonlySet<string> = NONE,
): TaskSummary {
  const tries = triesOf(task, facts, guided)
  const latest = tries.findLast((attempt) => !attempt.running) ?? null
  const running = tries.find((attempt) => attempt.running) ?? null
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    status: task.status,
    statusReason: task.statusReason,
    priority: task.priority,
    origin: task.origin,
    element: task.element,
    requirements: task.requirements,
    mappedTo,
    deps: task.deps,
    replacementTaskId: task.replacementTaskId,
    flags: task.flags,
    tries: tries.length,
    guidedTries: tries.filter((attempt) => attempt.steered).length,
    latestOutcome: latest?.outcome ?? null,
    latestFailureClass: latest?.failureClass ?? null,
    latestFailure:
      latest === null || latest.failureClass === null ? null : (failureSentence(latest.feedback) ?? tryWords(latest)),
    running: running === null ? null : { n: running.n, startedAt: running.startedAt, steered: running.steered },
    accepted: task.accepted === null ? null : { commit: task.accepted.commit, at: task.accepted.at },
    reviewerChecks: task.extraChecks.filter((check) => check.origin === 'verifier').length,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    problem: task.problem ?? null,
  }
}

/** The tries of the `task` topic, each with its evidence file names and, when running, its current step. */
export function attemptsOf(
  task: Task,
  facts: JournalFacts,
  activities: readonly Activity[],
  evidence: ReadonlyMap<number, readonly string[]>,
  guided: ReadonlySet<string> = NONE,
): Attempt[] {
  return triesOf(task, facts, guided).map((attempt) => {
    const step = attempt.running
      ? (activities.find((activity) => activity.taskId === task.id && activity.attempt === attempt.n)?.kind ?? null)
      : null
    return { ...attempt, files: [...(evidence.get(attempt.n) ?? [])], step }
  })
}
