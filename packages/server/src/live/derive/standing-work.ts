/** Explain individual work, pending requests and suites awaiting verification. */

import {
  type ForeignWork,
  PENDING_REQUEST_STATES,
  type Question,
  type QueuedCommand,
  type RemedyStep,
  type RequestFile,
  type RunState,
  type SuiteWait,
  type Task,
  type TaskHeld,
  type TaskSummary,
} from '@ratchet-ui/shared'
import type { JournalFacts } from './journal-facts.ts'
import { lineOf, type StandingInput, step } from './standing-common.ts'

/**
 * S8: accepted work that waits for the full suite (`project.regression.schedule: "batched"`, FL-11): the work
 * integrated since the suite last passed, since when, and whether the next cycle runs it (`batch.mjs` batchDue).
 * Null when the suite runs on every try.
 */
export function suiteWaitOf(input: StandingInput): SuiteWait | null {
  const { config, state, facts, now } = input
  if (config.project.regression.schedule !== 'batched') return null
  const batch = state?.batch ?? null
  const waiting = facts.sinceGreen
  const { minutes, accepted } = config.project.regression.batch
  const tip = state?.integration ?? null
  const byTime = batch?.at == null || minutes <= 0 ? null : Date.parse(batch.at) + minutes * 60_000
  const due =
    tip !== null &&
    tip !== (batch?.green ?? null) &&
    (batch === null ||
      batch.failing !== null ||
      batch.green === null ||
      batch.at === null ||
      (accepted > 0 && batch.acceptedSince >= accepted) ||
      (byTime !== null && now.getTime() >= byTime))
  return {
    changes: waiting.length,
    taskIds: [...new Set(waiting.map((entry) => entry.taskId))],
    since: waiting[0]?.at ?? null,
    running: input.suiteRunning,
    due,
    dueAt: due || byTime === null ? null : new Date(byTime).toISOString(),
  }
}

/**
 * S7: work no task made, kept aside on its branch, newest first, with what brings it back. A batched suite's
 * report names each commit's subject and author; for work kept when the branch was put back, git does.
 */
export function foreignOf(
  facts: JournalFacts,
  described: StandingInput['described'],
  has: (capability: string) => boolean,
  questions: readonly Question[] = [],
): ForeignWork[] {
  // The question a failing suite's set-aside asked (FLOW.md F17.5): its facts name each commit it took out.
  const askedAbout = (commit: string) =>
    questions.find(
      (question) =>
        question.kind === 'foreign-set-aside' &&
        question.facts?.kind === 'foreign-set-aside' &&
        question.facts.setAside.some((entry) => entry.commit === commit),
    ) ?? null
  return [...facts.setAside].reverse().map((work) => {
    const question = askedAbout(work.commit)
    // Ruling 40 (5): it stops waiting once adopted, discarded (FL-20), or once its question is closed otherwise.
    const state =
      work.adoptedAt !== null
        ? 'adopted'
        : work.discardedAt !== null
          ? 'dismissed'
          : question !== null && question.status !== 'open'
            ? 'settled'
            : 'waiting'
    return {
      ...describedWork(work, described, has, question),
      ...(state === 'waiting' ? {} : { remedy: [] }),
      question: question?.id ?? null,
      state,
      waits: state === 'waiting',
    }
  })
}

function describedWork(
  work: JournalFacts['setAside'][number],
  described: StandingInput['described'],
  has: (capability: string) => boolean,
  question: Question | null,
): ForeignWork {
  return {
    ref: work.ref,
    commit: work.commit,
    subject: work.subject ?? described?.(work.commit)?.subject ?? null,
    author: work.author ?? described?.(work.commit)?.author ?? null,
    at: work.at,
    how: work.how,
    adoptedAt: work.adoptedAt,
    remedy: waitingRemedy(work, has, question),
  }
}

/**
 * What ends work that waits: bring it in through the checks, or (FL-20, where the release has it) record that it is
 * not wanted. A release without that command keeps it waiting until it is brought in, and the step says so.
 */
function waitingRemedy(
  work: JournalFacts['setAside'][number],
  has: (capability: string) => boolean,
  question: Question | null,
): RemedyStep[] {
  if (!has('integration.adopt')) return []
  const adopt = step('integration-adopt', ['ratchet', 'integration', 'adopt', work.commit], [work.commit])
  if (!has('integration.discard')) {
    // Before FL-20, the batch form's "no" is the answer to its question (lane R); the restore form has none.
    if (question === null) return [{ ...adopt, note: 'no-discard-command' }]
    return [adopt, step('decline', ['ratchet', 'decide', question.id, '<answer>'], [question.id])]
  }
  const branch = work.ref.replace(/^refs\/heads\//, '')
  return [adopt, step('integration-discard', ['ratchet', 'integration', 'discard', branch], [work.ref])]
}

/**
 * S5, S6: one task held while the rest of the run goes on: its check names files that exist nowhere
 * (`check-missing`, FLOW.md F15.3), or the supervisor was killed each time it ran (`crash-loop` under
 * `limits.onCrashLoop: "hold-task"`, F17.5). Null for any other task.
 */
export function taskHeldOf(
  task: Task,
  facts: JournalFacts,
  questions: readonly Question[],
  release: { capabilities: readonly string[] | null; ratchet: readonly string[] | null },
): TaskHeld | null {
  const held = heldOf(task, facts, questions, (capability) => release.capabilities?.includes(capability) ?? false)
  // Both holds end only by a person's act (the contract given, the crash's cause found): ruling 40 counts them.
  return held === null
    ? null
    : { ...held, remedy: held.remedy.map(lineOf(release.ratchet)), actor: { who: 'person', at: null } }
}

function heldOf(
  task: Task,
  facts: JournalFacts,
  questions: readonly Question[],
  has: (capability: string) => boolean,
): TaskHeld | null {
  if (task.status !== 'blocked') return null
  const question =
    questions.find(
      (entry) => entry.status === 'open' && entry.taskId === task.id && entry.kind === task.statusReason,
    ) ?? null
  if (task.statusReason === 'check-missing') {
    const paths = task.checkMissing?.paths ?? []
    return {
      reason: 'check-missing',
      since: task.checkMissing?.at ?? task.updatedAt ?? null,
      detail: paths.length === 0 ? null : paths.join(', '),
      question: question?.id ?? null,
      remedy: has('task.contract')
        ? [step('task-contract', ['ratchet', 'task', 'contract', task.id, '--contract-ref', '<commit>'], paths)]
        : [],
    }
  }
  if (task.statusReason === 'crash-loop') {
    const crashes = facts.crashes.get(task.id)
    return {
      reason: 'crash-loop',
      since: crashes?.lastAt ?? task.updatedAt ?? null,
      detail: crashes === undefined ? null : `${crashes.times} crashes`,
      question: question?.id ?? null,
      remedy: [step('find-crash', null), step('task-retry', ['ratchet', 'task', 'retry', task.id])],
    }
  }
  return null
}

/** A request's options as they would be typed: `--flag`, `--name value`, a list as the option repeated. */
function typedOptions(options: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(options).flatMap(([name, value]) => {
    const values = Array.isArray(value) ? value : [value]
    return values.flatMap((item) => {
      if (item === true) return [`--${name}`]
      if (typeof item === 'string' || typeof item === 'number') return [`--${name}`, String(item)]
      return []
    })
  })
}

/** S9: commands from anyone that are queued for the cycle and not applied yet (FLOW.md F1.2), oldest first. */
export function queuedOf(requests: readonly RequestFile[]): QueuedCommand[] {
  const pending = (state: RequestFile['state']): state is QueuedCommand['state'] =>
    (PENDING_REQUEST_STATES as readonly string[]).includes(state)
  return requests
    .flatMap((request) =>
      pending(request.state)
        ? [
            {
              request: request.id,
              command: request.command ?? 'unknown',
              args: [...request.args, ...typedOptions(request.options)],
              by: request.by,
              since: request.queuedAt,
              state: request.state,
              reason: request.reason,
            },
          ]
        : [],
    )
    .sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''))
}

/**
 * Ruling 40: what waits for the owner besides questions, for the project list row: held tasks whose remedy is a
 * person's, and work no task made that still waits.
 */
export function waitingForYouOf(view: { tasks: readonly TaskSummary[]; runState: RunState | null }): {
  heldTasks: number
  setAside: number
} {
  return {
    heldTasks: view.tasks.filter((task) => task.held?.actor?.who === 'person').length,
    setAside: (view.runState?.foreign ?? []).filter((work) => work.waits === true).length,
  }
}
