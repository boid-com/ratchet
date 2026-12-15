import {
  ActivityFileSchema,
  JournalEventSchema,
  LockRecordSchema,
  parseRecord,
  type Task,
  TaskSchema,
} from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { emptyFacts } from '../src/live/derive/journal-facts.ts'
import { runOrderOf, runStateOf } from '../src/live/derive/run.ts'
import { activitiesOf, lockView, supervisorOf } from '../src/live/derive/supervisor.ts'
import type { ProcReader } from '../src/live/proc.ts'
import { DEFAULT_CONFIG_FACTS } from '../src/ratchet/read/config.ts'
import type { ProjectRecords } from '../src/ratchet/read/project.ts'

// var/night/issues/r-working-shown-under-a-stale-lock.md (lane R): the "alive or stuck?" case of NOW-5/NOW-6.

const NOW = new Date('2026-11-18T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const PID = 4242
const HOUR = 3_600_000

/** `/proc/<pid>/stat` of a running process whose start time is `start` clock ticks. */
const statLine = (pid: number, start: number) =>
  `${pid} (node) R 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 1 1`

function proc(alive: Record<number, number>, host = 'runner-01', namespace = 'pid:[4026531836]'): ProcReader {
  return {
    hostname: () => host,
    pidNamespace: () => namespace,
    stat: (pid) => (alive[pid] === undefined ? null : statLine(pid, alive[pid])),
  }
}

function records(lock: { host?: string; heartbeatAgo: number; pid?: number }, activityPid = PID): ProjectRecords {
  const task: Task = parseRecord(TaskSchema, {
    id: 'T1',
    title: 'Build the thing',
    goal: 'g',
    kind: 'change',
    priority: 100,
    origin: 'human',
    status: 'running',
    lease: { lockToken: 'x', attempt: 1, startedAt: ago(30 * 60_000) },
  })
  return {
    config: { redacted: null, facts: DEFAULT_CONFIG_FACTS },
    state: null,
    tasks: new Map([[task.id, task]]),
    questions: new Map(),
    lock: parseRecord(LockRecordSchema, {
      pid: lock.pid ?? PID,
      pidStartedAt: 'ticks:100',
      pidNamespace: 'pid:[4026531836]',
      host: lock.host ?? 'runner-01',
      mode: 'tick',
      startedAt: ago(40 * 60_000),
      heartbeatAt: ago(lock.heartbeatAgo),
    }),
    activity: parseRecord(ActivityFileSchema, {
      pid: activityPid,
      tick: 7,
      updatedAt: ago(30 * 60_000),
      activities: [
        {
          id: 'a1',
          kind: 'worker',
          taskId: 'T1',
          attempt: 1,
          runner: 'local',
          where: 'runner-01',
          startedAt: ago(30 * 60_000),
          detail: 'Build the thing',
        },
      ],
    }),
    waiting: [],
    requests: [],
    paused: null,
    halted: null,
    notes: [],
    decisions: { text: '', chars: 0, limit: null, inBriefs: null },
    lessons: { text: '', chars: 0, limit: null, inBriefs: null },
    discovery: null,
    records: [],
    checkpoint: null,
    integrity: null,
  }
}

/** The run state and the activities the Now page would show for these records. */
function shown(r: ProjectRecords, reader: ProcReader) {
  const facts = emptyFacts()
  const lock = lockView(r.lock, r.config.facts, NOW, reader)
  const supervisor = supervisorOf(r, facts, lock, NOW)
  const activities = activitiesOf(r, r.tasks, facts, lock)
  const runState = runStateOf({
    supervisor,
    activities,
    runOrder: runOrderOf(r.tasks, r.state),
    now: NOW,
    lastWorkerAt: ago(30 * 60_000),
    watchingSince: ago(2 * HOUR),
    scheduleIntervalSec: 5,
  })
  return { lock: supervisor.lock, activities, runState }
}

describe('a stale lock is never shown as working (NOW-5, NOW-6)', () => {
  it('holder alive on this host with a fresh heartbeat: working, its activities listed', () => {
    const view = shown(records({ heartbeatAgo: 5_000 }), proc({ [PID]: 100 }))
    expect(view.lock).toMatchObject({ alive: true, stale: false })
    expect(view.activities.map((activity) => activity.kind)).toEqual(['worker'])
    expect(view.runState).toMatchObject({ state: 'working', idleReason: null })
  })

  it('a listed worker carries the tool-call budget Ratchet measured for its runner (NOW-4)', () => {
    const r = records({ heartbeatAgo: 5_000 })
    const facts = emptyFacts()
    // Three long tries of the runner: 20, 40 and 60 tool calls in 10 minutes each, over the default 45-minute limit.
    for (const [i, calls] of [20, 40, 60].entries()) {
      facts.healthEvents.push(
        parseRecord(JournalEventSchema, {
          seq: i + 1,
          ts: ago(HOUR),
          type: 'attempt.end',
          taskId: `T${i + 10}`,
          attempt: 1,
          runner: 'local',
          ms: 600_000,
          toolCalls: calls,
        }),
      )
    }
    const lock = lockView(r.lock, r.config.facts, NOW, proc({ [PID]: 100 }))
    const [worker] = activitiesOf(r, r.tasks, facts, lock)
    expect(worker).toMatchObject({ kind: 'worker', runner: 'local', toolCallBudget: 4 * 45 })
    // Without measured tries and with no configured budget, it is unknown.
    expect(activitiesOf(r, r.tasks, emptyFacts(), lock)[0]?.toolCallBudget).toBeNull()
  })

  it('holder alive on this host but hung (no heartbeat for a day): stuck, nothing listed as running', () => {
    const view = shown(records({ heartbeatAgo: 24 * HOUR }), proc({ [PID]: 100 }))
    expect(view.lock).toMatchObject({ alive: true, stale: true })
    expect(view.activities).toEqual([])
    expect(view.runState).toMatchObject({ state: 'stuck', idleReason: 'stuck' })
    expect(view.runState.detail).toContain(String(PID))
  })

  it('lock written on another host, the same pid number in use here, no heartbeat: stuck', () => {
    const view = shown(records({ host: 'other-box', heartbeatAgo: 24 * HOUR }), proc({ [PID]: 999 }))
    expect(view.lock).toMatchObject({ alive: null, stale: true })
    expect(view.activities).toEqual([])
    expect(view.runState).toMatchObject({ state: 'stuck', idleReason: 'stuck' })
  })

  it('lock written on another host with a fresh heartbeat: judged by the heartbeat alone, working', () => {
    const view = shown(records({ host: 'other-box', heartbeatAgo: 5_000 }), proc({}))
    expect(view.lock).toMatchObject({ alive: null, stale: false })
    expect(view.activities.map((activity) => activity.kind)).toEqual(['worker'])
    expect(view.runState.state).toBe('working')
  })

  it('holder dead on this host: stuck', () => {
    const view = shown(records({ heartbeatAgo: 5_000 }), proc({}))
    expect(view.lock).toMatchObject({ alive: false, stale: true })
    expect(view.activities).toEqual([])
    expect(view.runState).toMatchObject({ state: 'stuck', idleReason: 'stuck' })
  })

  it('a pid reused by another process is not the holder: stuck', () => {
    const view = shown(records({ heartbeatAgo: 5_000 }), proc({ [PID]: 555 }))
    expect(view.lock).toMatchObject({ alive: false, stale: true })
    expect(view.runState.state).toBe('stuck')
  })

  it('an activity file left by another process is not the holder’s: the running tasks are shown instead', () => {
    const view = shown(records({ heartbeatAgo: 5_000 }, 1111), proc({ [PID]: 100, 1111: 50 }))
    expect(view.activities).toHaveLength(1)
    expect(view.activities[0]).toMatchObject({ kind: 'worker', taskId: 'T1', attempt: 1, id: `${PID}-worker-T1-1` })
    expect(view.runState.state).toBe('working')
  })
})
