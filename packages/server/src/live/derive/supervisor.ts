/**
 * The supervisor of one project (PRODUCT NOW-6), what runs now (NOW-4) and the commands waiting for the
 * lock (NOW-7), from the records, the journal facts and a look at `/proc`.
 */
import type { Activity, LockRecord, StateRecord, Supervisor, Task, WaitingCommand } from '@ratchet-ui/shared'
import { activityLimitSeconds, type ConfigFacts, runnerKind } from '../../ratchet/read/config.ts'
import type { ProjectRecords } from '../../ratchet/read/project.ts'
import { type ProcReader, processView, sameProcess } from '../proc.ts'
import { type JournalFacts, tryKey } from './journal-facts.ts'
import { toolCallBudget } from './sizing.ts'

/** The UTC day of a moment, as Ratchet's budget counts days. */
const utcDay = (now: Date) => now.toISOString().slice(0, 10)

/** Ratchet's stale rule for a heartbeat (`lock.mjs` judgeLock): older than 5 polls plus the kill grace. */
export function heartbeatLimitMs(facts: ConfigFacts): number {
  return (5 * facts.monitor.pollSeconds + facts.monitor.killGraceSeconds) * 1000
}

export interface LockView {
  record: LockRecord
  alive: boolean | null
  stale: boolean
}

export function lockView(lock: LockRecord | null, facts: ConfigFacts, now: Date, proc?: ProcReader): LockView | null {
  if (lock === null) return null
  const alive = sameProcess(
    processView(lock.pid, { host: lock.host, pidNamespace: lock.pidNamespace }, proc),
    lock.pidStartedAt,
  )
  const beat = lock.heartbeatAt === null ? Number.NaN : Date.parse(lock.heartbeatAt)
  const old = !Number.isFinite(beat) || now.getTime() - beat > heartbeatLimitMs(facts)
  return { record: lock, alive, stale: alive === false || old }
}

/** `no-progress` is reported only once the failed tries reach the configured count (`serve.mjs` pageState). */
function conditions<T extends { kind: string }>(list: readonly T[], state: StateRecord, facts: ConfigFacts): T[] {
  return list.filter(
    (entry) =>
      entry.kind !== 'no-progress' || state.failedAttemptsSinceProgress >= facts.progress.noProgressFailedAttempts,
  )
}

export function supervisorOf(
  records: ProjectRecords,
  journal: JournalFacts,
  lock: LockView | null,
  now: Date,
): Supervisor {
  const facts = records.config.facts
  const state = records.state
  const budgetToday = state !== null && state.budget.day === utcDay(now)
  const manager = state?.manager ?? null
  const managerResult = manager?.result
  const summary =
    managerResult !== null &&
    typeof managerResult === 'object' &&
    typeof (managerResult as { summary?: unknown }).summary === 'string'
      ? (managerResult as { summary: string }).summary
      : null
  return {
    tick: state?.tick ?? 0,
    integration: state?.integration ?? null,
    halted:
      records.halted !== null
        ? records.halted
        : state?.halted?.reason
          ? { reason: state.halted.reason, at: state.halted.at }
          : null,
    paused: records.paused,
    holds: state === null ? [] : conditions(state.holds, state, facts),
    notices: state === null ? [] : conditions(state.notices, state, facts),
    budget: {
      day: utcDay(now),
      calls: budgetToday ? (state?.budget.frontierCalls ?? 0) : 0,
      usd: budgetToday ? (state?.budget.frontierUsd ?? 0) : 0,
      maxCalls: facts.budget.frontier.maxCallsPerDay,
      maxUsd: facts.budget.frontier.maxUsdPerDay,
    },
    lock:
      lock === null
        ? null
        : {
            pid: lock.record.pid,
            mode: lock.record.mode,
            host: lock.record.host,
            startedAt: lock.record.startedAt,
            heartbeatAt: lock.record.heartbeatAt,
            alive: lock.alive,
            stale: lock.stale,
          },
    lastCycle: journal.lastCycle,
    schedule: null,
    suite:
      state?.batch === null || state?.batch === undefined
        ? null
        : {
            green: state.batch.green,
            greenAt: state.batch.at,
            failingSince: state.batch.failing?.at ?? null,
            runs: state.batch.runs,
          },
    manager:
      manager === null
        ? null
        : { lastAt: manager.lastAt, reviews: manager.reviews, running: managerResult === 'running', summary },
    release: null,
    asOfSeq: journal.lastSeq,
  }
}

/**
 * What runs now, which only a live lock holder can say: under a lock that is gone or stale (no heartbeat, or
 * a dead holder) nothing is listed as running. The entries of `activity.json` count when the lock holder
 * wrote them (the same pid; the lock itself is judged with its host, PID namespace and start token, as
 * Ratchet judges it); otherwise, while a live cycle holds the lock, the workers of the running tasks are
 * listed (`serve.mjs` nowSection). An `activity.json` left by another process says nothing about now.
 */
export function activitiesOf(
  records: ProjectRecords,
  tasks: ReadonlyMap<string, Task>,
  journal: JournalFacts,
  lock: LockView | null,
): Activity[] {
  const facts = records.config.facts
  const decorate = (activity: Activity, pid: number): Activity => ({
    ...activity,
    id: `${pid}-${activity.id}`,
    runnerKind: runnerKind(facts, activity.runner),
    limitSeconds: activityLimitSeconds(facts, activity.kind),
    toolCallBudget:
      activity.kind === 'worker' && activity.runner !== null
        ? toolCallBudget(journal.healthEvents, activity.runner, facts)
        : null,
  })
  if (lock === null || lock.stale) return []
  const file = records.activity
  if (file !== null && file.pid === lock.record.pid) {
    return file.activities.map((activity) => decorate(activity, file.pid))
  }
  if (lock.record.mode !== 'tick') return []
  const running = [...tasks.values()].filter((task) => task.status === 'running' && task.lease !== null)
  return running.map((task) => {
    const n = task.lease?.attempt ?? 0
    const start = journal.starts.get(tryKey(task.id, n))
    return decorate(
      {
        id: `worker-${task.id}-${n}`,
        kind: 'worker',
        taskId: task.id,
        attempt: n,
        runner: start?.runner ?? null,
        where: null,
        startedAt: start?.at ?? task.lease?.startedAt ?? null,
        detail: task.title,
        runnerKind: null,
        limitSeconds: null,
        toolCallBudget: null,
      },
      lock.record.pid,
    )
  })
}

/** The waiting commands whose process still runs (`serve.mjs` liveWaiting), oldest first. */
export function waitingOf(records: ProjectRecords, proc?: ProcReader): WaitingCommand[] {
  return records.waiting
    .filter((command) => sameProcess(processView(command.pid, {}, proc), command.pidStartedAt) !== false)
    .sort((a, b) => String(a.since).localeCompare(String(b.since)))
}
