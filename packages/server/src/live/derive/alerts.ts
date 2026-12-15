/**
 * Alerts (PRODUCT NOW-11): conditions worth a person's attention, derived from the view. Each has a stable id
 * made of what identifies its condition, so it appears once when the condition starts, stays while it lasts
 * and goes when it ends; the browser notifies on appearance (RULINGS 25). Technical issues raise alerts only
 * when the user asked for them (P4). A project part of which cannot be read always says so.
 */
import type { Alert, Question, RunHealth, RunOrder, RunState, Supervisor, Task } from '@ratchet-ui/shared'
import type { ReadProblem } from '../../ratchet/read/problems.ts'

export interface AlertPrefs {
  /** Raise alerts for technical issues (escalations) too. Default off. */
  technical: boolean
}

export interface TakenBack {
  n: number
  at: string
  reverted: string[]
}

export interface AlertInput {
  questions: readonly Question[]
  supervisor: Supervisor
  runState: RunState
  runOrder: RunOrder
  health: RunHealth | null
  tasks: ReadonlyMap<string, Task>
  /** Batched-suite runs that took accepted work back out (`batch.result` with `reverted`). */
  takenBack: readonly TakenBack[]
  /** Since when a task has been in line to start while no worker ran (the index remembers it); null: not now. */
  workWaitingSince: string | null
  now: Date
  prefs: AlertPrefs
  /** Files of the project that exist but could not be read at their latest read (paths in the state directory). */
  unreadable?: readonly ReadProblem[]
}

/** Idle this long with work that could run (NOW-11). */
export const IDLE_ALERT_MS = 10 * 60_000
/** The run states in which work that could run is not running for no stated choice. */
const IDLE_STATES: ReadonlySet<string> = new Set(['idle', 'not-scheduled', 'stuck'])
/** Spend at this share of the cap (NOW-11). */
export const BUDGET_ALERT_SHARE = 0.8
/** A take-back stays an alert for a day, or until its tasks are finished again. */
const TAKEN_BACK_MS = 24 * 3_600_000

export function alertsOf(input: AlertInput): Alert[] {
  const { supervisor, now } = input
  const alerts: Alert[] = []
  const add = (
    alert: Omit<Alert, 'taskId' | 'questionId' | 'detail'> & Partial<Pick<Alert, 'taskId' | 'questionId' | 'detail'>>,
  ) => alerts.push({ taskId: null, questionId: null, detail: null, ...alert })

  for (const question of input.questions) {
    if (question.status !== 'open') continue
    if (question.lane === 'you') {
      add({
        id: `question:${question.id}`,
        kind: 'question-for-you',
        lane: 'you',
        since: question.createdAt ?? now.toISOString(),
        taskId: question.taskId,
        questionId: question.id,
      })
    } else if (input.prefs.technical && question.active) {
      add({
        id: `question:${question.id}`,
        kind: 'question-technical',
        lane: 'operator',
        since: question.createdAt ?? now.toISOString(),
        taskId: question.taskId,
        questionId: question.id,
      })
    }
  }
  if (supervisor.halted !== null) {
    add({
      id: `stopped:${supervisor.halted.at ?? 'unknown'}`,
      kind: 'stopped',
      lane: 'you',
      since: supervisor.halted.at ?? now.toISOString(),
      detail: supervisor.halted.reason,
    })
  }
  for (const hold of supervisor.holds) {
    add({
      id: `held:${hold.kind}:${hold.since ?? 'unknown'}`,
      kind: 'held',
      lane: 'you',
      since: hold.since ?? now.toISOString(),
      detail: hold.kind,
    })
  }
  // Idle with work: only while nothing runs for another stated cause (stopped, paused, held have their own
  // alert or were the user's choice), counted from when work in line and no worker began to coincide.
  const waitingSince = input.workWaitingSince === null ? Number.NaN : Date.parse(input.workWaitingSince)
  if (
    IDLE_STATES.has(input.runState.state) &&
    Number.isFinite(waitingSince) &&
    now.getTime() - waitingSince > IDLE_ALERT_MS
  ) {
    add({
      id: `idle:${input.workWaitingSince}`,
      kind: 'idle-with-work',
      lane: 'you',
      since: input.workWaitingSince ?? now.toISOString(),
      detail: input.runState.idleReason,
    })
  }
  const suite = input.health?.suite
  if (suite?.state === 'failing') {
    add({
      id: `suite:${suite.since ?? 'unknown'}`,
      kind: 'suite-failing',
      lane: 'you',
      since: suite.since ?? now.toISOString(),
    })
  }
  for (const revert of input.takenBack) {
    const recent = now.getTime() - Date.parse(revert.at) < TAKEN_BACK_MS
    const outstanding = revert.reverted.some(
      (id) => !['accepted', 'merged'].includes(input.tasks.get(id)?.status ?? ''),
    )
    if (recent && outstanding) {
      add({
        id: `taken-back:${revert.n}`,
        kind: 'work-taken-back',
        lane: 'you',
        since: revert.at,
        taskId: revert.reverted[0] ?? null,
        detail: revert.reverted.join(', '),
      })
    }
  }
  const budget = supervisor.budget
  const share = Math.max(
    budget.maxCalls ? budget.calls / budget.maxCalls : 0,
    budget.maxUsd ? budget.usd / budget.maxUsd : 0,
  )
  if (share >= BUDGET_ALERT_SHARE && budget.day !== null) {
    add({
      id: `budget:${budget.day}`,
      kind: 'budget-high',
      lane: 'you',
      since: `${budget.day}T00:00:00.000Z`,
      detail: `${Math.round(share * 100)} %`,
    })
  }
  // Raised whatever the preferences: what every page shows may be out of date while it lasts.
  const unreadable = input.unreadable ?? []
  const first = unreadable[0]
  if (first !== undefined) {
    add({
      id: `unreadable:${first.since}`,
      kind: 'unreadable',
      lane: 'operator',
      since: first.since,
      // The task or question the file holds, so the alert can lead to it.
      taskId: /^tasks\/([^/]+)\.json$/.exec(first.path)?.[1] ?? null,
      questionId: /^escalations\/([^/]+)\.json$/.exec(first.path)?.[1] ?? null,
      detail: `${first.path}: ${first.problem}${unreadable.length > 1 ? ` (and ${unreadable.length - 1} more)` : ''}`,
    })
  }
  return alerts
}
