import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { createProjectFiles } from '../src/fs/readonly.ts'
import { healthOf } from '../src/live/derive/health.ts'
import { type LiveProject, openLiveProject } from '../src/live/project.ts'
import { JournalTail } from '../src/ratchet/journal.ts'
import { projectRecord } from './support/live-server.ts'

const sandbox = useSandboxes()

/**
 * A sandbox polls every 0.2 s, so Ratchet's own rule (5 polls + the kill grace) calls its lock stale after
 * 2 s without a heartbeat, which a loaded machine can produce. Tests that watch a live lock give the grace
 * 30 s; the rule itself stays Ratchet's.
 */
const PATIENT = { monitor: { killGraceSeconds: 30 } }

/**
 * A live project that states its idle reason at once (no 60 s wait), and whose clock a test can move forward
 * when no lock is held (a moved clock would make a live lock's heartbeat look old).
 */
async function watch(repo: string, stateDir: string, technical = { value: false }) {
  let offset = 0
  const live = await openLiveProject(projectRecord(repo, stateDir), {
    now: () => new Date(Date.now() + offset),
    alertPrefs: () => ({ technical: technical.value }),
    idleAfterMs: 0,
  })
  return {
    live,
    /** Re-read everything, as if `ms` had passed since now. */
    async at(ms: number): Promise<LiveProject['index']> {
      offset = ms
      await live.index.refresh('reconcile')
      return live.index
    },
  }
}

const MINUTE = 60_000

describe('WP A5.1: idle reasons on a real Ratchet', () => {
  it('paused, then stopped', async () => {
    const s = await sandbox()
    await s.addTask('add')
    const w = await watch(s.repo, s.stateDir)
    try {
      await s.ratchet(['pause'])
      expect((await w.at(0)).view().runState).toMatchObject({ state: 'paused', idleReason: 'paused' })
      await s.ratchet(['halt', 'stopped for the test'])
      expect((await w.at(0)).view().runState).toMatchObject({
        state: 'stopped',
        idleReason: 'stopped',
        detail: 'stopped for the test',
      })
    } finally {
      w.live.close()
    }
  }, 60_000)

  it('nothing eligible because of an open question, and not scheduled once cycles stop coming', async () => {
    const s = await sandbox({ worker: 'blocked-report' })
    await s.addTask('add')
    await s.tickToEnd()
    const w = await watch(s.repo, s.stateDir)
    try {
      const view = (await w.at(0)).view()
      expect(view.questions.some((question) => question.taskId === 'add' && question.status === 'open')).toBe(true)
      expect(view.runState.idleReason).toBe('nothing-eligible')
      expect(view.runOrder.entries).toContainEqual(
        expect.objectContaining({ taskId: 'add', waitsFor: expect.objectContaining({ kind: 'question' }) }),
      )
      expect((await w.at(11 * MINUTE)).view().runState).toMatchObject({
        state: 'not-scheduled',
        idleReason: 'not-scheduled',
      })
    } finally {
      w.live.close()
    }
  }, 60_000)

  it('a command holding the lock', async () => {
    const s = await sandbox({ config: PATIENT })
    const w = await watch(s.repo, s.stateDir)
    try {
      // Admission runs the task's check while `task add` holds the lock: a slow check holds it for seconds.
      const adding = s.start([
        'task',
        'add',
        '--id',
        'slow',
        '--title',
        'A slow check',
        '--goal',
        'Wait.',
        '--check',
        'sleep 3; exit 1',
        '--json',
      ])
      let reason: string | null = null
      for (let i = 0; i < 100 && reason !== 'command-holds-lock'; i++) {
        reason = (await w.at(0)).view().runState.idleReason
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(reason).toBe('command-holds-lock')
      await adding.done
    } finally {
      w.live.close()
    }
  }, 60_000)

  it('the suite checking the current version, then held when it fails', async () => {
    const s = await sandbox({
      config: { ...PATIENT, project: { regression: { cmd: 'sleep 2; exit 1', format: 'exit', timeoutSec: 30 } } },
    })
    await s.addTask('add')
    const w = await watch(s.repo, s.stateDir)
    try {
      const tick = s.tick()
      let reason: string | null = null
      for (let i = 0; i < 200 && reason !== 'baseline-running'; i++) {
        reason = (await w.at(0)).view().runState.idleReason
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(reason).toBe('baseline-running')
      await tick.done
      const view = (await w.at(0)).view()
      expect(view.supervisor.holds.map((hold) => hold.kind)).toContain('baseline')
      expect(view.runState).toMatchObject({ state: 'held', idleReason: 'held', detail: 'baseline' })
    } finally {
      w.live.close()
    }
  }, 60_000)

  it('stuck once the supervisor died holding the lock', async () => {
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 200 })
    await s.addTask('add', { steps: 100 })
    const w = await watch(s.repo, s.stateDir)
    try {
      const tick = s.tick()
      await s.until((journal) => journal.find((event) => event.type === 'attempt.start'))
      tick.child.kill('SIGKILL')
      await tick.done.catch(() => {})
      expect((await w.at(0)).view().runState).toMatchObject({ state: 'stuck', idleReason: 'stuck' })
    } finally {
      w.live.close()
    }
  }, 60_000)
})

describe('WP A5.2: run order', () => {
  it('equals the order in which Ratchet starts three ready tasks with priorities and a dependency', async () => {
    const s = await sandbox({ config: { tick: { maxAttempts: 10 } } })
    await s.addTask('add', { override: { priority: 50 } })
    await s.addTask('mul', { override: { priority: 10 } })
    await s.addTask('sum', { override: { priority: 5 } })
    const w = await watch(s.repo, s.stateDir)
    try {
      const order = (await w.at(0)).view().runOrder.entries
      expect(order.find((entry) => entry.taskId === 'sum')?.waitsFor).toMatchObject({
        kind: 'dependencies',
        taskIds: ['add'],
      })
      const predicted = [
        ...order.filter((entry) => entry.position !== null).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
        ...order.filter((entry) => entry.position === null),
      ].map((entry) => entry.taskId)
      for (let i = 0; i < 4 && s.journal().filter((event) => event.type === 'attempt.start').length < 3; i++)
        await s.tickToEnd()
      const started = s
        .journal()
        .filter((event) => event.type === 'attempt.start')
        .map((event) => event.taskId)
      expect(predicted).toEqual(['mul', 'add', 'sum'])
      expect(started).toEqual(predicted)
    } finally {
      w.live.close()
    }
  }, 90_000)
})

/** Health's numbers beside `ratchet metrics --json`'s, for both windows. */
function sameAsMetrics(health: ReturnType<typeof healthOf>, metrics: Record<string, unknown>): void {
  for (const [ours, theirs] of [
    [health.last24h, metrics.last24h],
    [health.allTime, metrics.allTime],
  ] as const) {
    const m = theirs as {
      attempts: number
      accepted: number
      acceptRate: number | null
      falseDoneRate: number | null
      localBusy: { share: number | null }
      stoppedForHuman: { ms: number; share: number | null }
    }
    expect(ours.attempts).toBe(m.attempts)
    expect(ours.accepted).toBe(m.accepted)
    expect(ours.acceptRate).toBe(m.acceptRate)
    expect(ours.falseDoneRate).toBe(m.falseDoneRate)
    expect(ours.localBusyShare).toBe(m.localBusy.share)
    expect(ours.stoppedForPersonMs).toBe(m.stoppedForHuman.ms)
    expect(ours.stoppedForPersonShare).toBe(m.stoppedForHuman.share)
  }
}

describe('WP A5.4: health equals ratchet metrics', () => {
  it('still equals them after Ratchet rotated the oldest events away while the server watched', async () => {
    // A tiny journal: Ratchet rotates it every few events and keeps one rotated file, so the server saw
    // events Ratchet no longer has; "all time" is what the journal still holds.
    const s = await sandbox({ worker: 'fail-then-solve', config: { journal: { maxBytes: 1500, keep: 1 } } })
    const w = await watch(s.repo, s.stateDir)
    try {
      await s.addTask('add')
      await s.addTask('mul', { worker: 'solve' })
      await s.tickToEnd()
      await s.addTask('slugify', { worker: 'solve' })
      await s.tickToEnd()
      const index = await w.at(0)
      const metrics = (await s.json(['metrics'])) as Record<string, Record<string, unknown>> & { at: string }
      // What a fresh read of the files Ratchet kept starts with.
      const kept = new JournalTail(await createProjectFiles([s.stateDir]), `${s.stateDir}/journal`)
      await kept.poll()
      expect(kept.firstRetained?.seq).toBeGreaterThan(1)
      expect(index.facts.firstSeq).toBe(kept.firstRetained?.seq)
      const health = healthOf({
        tasks: [...index.records.tasks.values()],
        events: index.facts.healthEvents,
        firstAt: index.facts.firstAt,
        state: index.records.state,
        facts: index.records.config.facts,
        now: new Date(metrics.at),
      })
      sameAsMetrics(health, metrics)
    } finally {
      w.live.close()
    }
  })

  it('attempts, accepted, rates, local busy share and time stopped for a person, for both windows', async () => {
    const s = await sandbox({ worker: 'fail-then-solve' })
    await s.addTask('add')
    await s.addTask('mul', { worker: 'solve' })
    await s.tickToEnd()
    await s.ratchet(['halt', 'a pause for a person'])
    await new Promise((resolve) => setTimeout(resolve, 300))
    await s.ratchet(['unhalt'])
    await s.tickToEnd()
    const w = await watch(s.repo, s.stateDir)
    try {
      const index = await w.at(0)
      const metrics = (await s.json(['metrics'])) as Record<string, Record<string, unknown>> & { at: string }
      const health = healthOf({
        tasks: [...index.records.tasks.values()],
        events: index.facts.healthEvents,
        firstAt: index.facts.firstAt,
        state: index.records.state,
        facts: index.records.config.facts,
        now: new Date(metrics.at),
      })
      for (const [ours, theirs] of [
        [health.last24h, metrics.last24h],
        [health.allTime, metrics.allTime],
      ] as const) {
        const m = theirs as {
          attempts: number
          accepted: number
          acceptRate: number | null
          falseDoneRate: number | null
          localBusy: { share: number | null }
          stoppedForHuman: { ms: number; share: number | null }
        }
        expect(ours.attempts).toBe(m.attempts)
        expect(ours.accepted).toBe(m.accepted)
        expect(ours.acceptRate).toBe(m.acceptRate)
        expect(ours.falseDoneRate).toBe(m.falseDoneRate)
        expect(ours.localBusyShare).toBe(m.localBusy.share)
        expect(ours.stoppedForPersonMs).toBe(m.stoppedForHuman.ms)
        expect(ours.stoppedForPersonShare).toBe(m.stoppedForHuman.share)
      }
      expect(health.allTime.attempts).toBeGreaterThanOrEqual(3)
      expect(health.allTime.stoppedForPersonMs).toBeGreaterThan(0)
    } finally {
      w.live.close()
    }
  }, 90_000)
})

describe('WP A5.5: alerts on a real Ratchet', () => {
  it('a stop raises one alert that goes when work resumes; technical issues only when asked for', async () => {
    const s = await sandbox({ worker: 'blocked-report' })
    await s.addTask('add')
    await s.tickToEnd()
    const technical = { value: false }
    const w = await watch(s.repo, s.stateDir, technical)
    try {
      expect((await w.at(0)).view().alerts).toEqual([])
      await s.ratchet(['halt', 'look at this'])
      const stopped = (await w.at(0)).view().alerts
      expect(stopped).toEqual([expect.objectContaining({ kind: 'stopped', lane: 'you', detail: 'look at this' })])
      await s.ratchet(['unhalt'])
      expect((await w.at(0)).view().alerts).toEqual([])
      technical.value = true
      expect((await w.at(0)).view().alerts).toEqual([
        expect.objectContaining({ kind: 'question-technical', lane: 'operator', taskId: 'add' }),
      ])
    } finally {
      w.live.close()
    }
  }, 60_000)
})
