import { describe, expect, it } from 'vitest'
import { budget } from '../../../tools/budgets/budget.ts'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { openLiveProject } from '../src/live/project.ts'
import { type LiveServer, projectRecord, startLiveServer } from './support/live-server.ts'
import { connect, EntityStore, type Frame, projectViewEntities } from './support/ws-client.ts'

const sandbox = useSandboxes()

/**
 * A sandbox polls every 0.2 s, so Ratchet's own rule (5 polls + the kill grace) calls its lock stale after
 * 2 s without a heartbeat, which a loaded machine can produce. Tests that watch a live lock give the grace
 * 30 s; the rule itself stays Ratchet's.
 */
const PATIENT = { monitor: { killGraceSeconds: 30 } }

function deltaWith(frames: Frame[], test: (change: Record<string, unknown>) => boolean): Frame | undefined {
  return frames.find((frame) => frame.t === 'delta' && (frame.changes as Record<string, unknown>[]).some(test))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Wait until the index stops moving (reconcile passes change nothing) and coalesced deltas are out. */
async function settle(live: LiveServer): Promise<void> {
  let rev = -1
  for (let i = 0; i < 50 && rev !== live.live.index.rev; i++) {
    rev = live.live.index.rev
    await live.live.index.refresh('reconcile')
    await sleep(150)
  }
}

async function freshView(live: LiveServer): Promise<Map<string, unknown>> {
  await settle(live)
  const response = await fetch(`${live.server.url}/api/projects/${live.project.id}`)
  return projectViewEntities(((await response.json()) as { view: Record<string, unknown> }).view)
}

describe('WP A3: live index and hub on a real Ratchet', () => {
  it('A3.1 sends the move to running, the activity and the outcome as deltas within 2 s of the file change', async () => {
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 100, config: PATIENT })
    await s.addTask('add', { steps: 15 })
    const live = await startLiveServer(s.repo, s.stateDir)
    try {
      const client = await connect(live.server.url)
      client.send({ t: 'sub', id: 1, topic: { k: 'project', p: live.project.id } })
      await client.next((frame) => frame.t === 'snap')
      await s.tick().done
      const accepted = (c: Record<string, unknown>) =>
        c.entity === 'task' && (c.value as { status?: string })?.status === 'accepted'
      await client.next((frame) => deltaWith([frame], accepted) !== undefined)
      // Ratchet stamps each change as it writes it (a task's `updatedAt`, an activity's `startedAt`), and the
      // stamp travels in the delta: the latency is the frame's arrival minus that stamp.
      const latencyOf = (
        test: (change: Record<string, unknown>) => boolean,
        stamp: (value: Record<string, unknown>) => unknown,
      ) => {
        const frame = deltaWith(client.frames, test)
        const change = (frame?.changes as Record<string, unknown>[] | undefined)?.find(test)
        const at = Date.parse(String(stamp((change?.value ?? {}) as Record<string, unknown>)))
        return (frame?.wall ?? Number.NaN) - at
      }
      const task = (status: string) => (c: Record<string, unknown>) =>
        c.entity === 'task' && (c.value as { status?: string })?.status === status
      const latency = {
        running: latencyOf(task('running'), (value) => value.updatedAt),
        activity: latencyOf(
          (c) => c.entity === 'activity' && c.op === 'upsert' && (c.value as { kind?: string })?.kind === 'worker',
          (value) => value.startedAt,
        ),
        outcome: latencyOf(accepted, (value) => value.updatedAt),
      }
      console.log(`A3.1 latency from file change to delta (ms): ${JSON.stringify(latency)}`)
      for (const [name, ms] of Object.entries(latency)) {
        // NOW-2/NOW-4 require 2 s: a budget (RULINGS 31), printed here and enforced by `npm run test:budgets`.
        // Typical: 60-110 ms.
        budget(`A3.1 ${name}: file change → delta`, Math.round(ms), { below: 2000 })
        expect(ms, `${name}: a delta cannot come before the change it reports`).toBeGreaterThanOrEqual(0)
      }
      client.close()
    } finally {
      await live.close()
    }
  }, 60_000)

  it('A3.2 deltas applied to the snapshot give exactly the fresh snapshot after a whole tick', async () => {
    const s = await sandbox({ worker: 'fail-then-solve', stepMs: 20 })
    await s.addTask('add')
    await s.addTask('mul')
    await s.addTask('sum')
    const live = await startLiveServer(s.repo, s.stateDir)
    try {
      const client = await connect(live.server.url)
      const store = new EntityStore()
      client.socket.on('message', () => {})
      client.send({ t: 'sub', id: 1, topic: { k: 'project', p: live.project.id } })
      await client.next((frame) => frame.t === 'snap')
      await s.tickToEnd()
      await s.tickToEnd()
      const fresh = await freshView(live)
      for (const frame of client.frames) store.apply(frame)
      expect(client.frames.filter((frame) => frame.t === 'delta').length).toBeGreaterThan(3)
      expect(client.frames.filter((frame) => frame.t === 'snap')).toHaveLength(1)
      expect(Object.fromEntries(store.entities)).toEqual(Object.fromEntries(fresh))
      client.close()
    } finally {
      await live.close()
    }
  }, 90_000)

  it('A3.3 a client resuming with since gets only what it missed; one too far behind gets a snapshot', async () => {
    const s = await sandbox({ worker: 'solve', stepMs: 20 })
    await s.addTask('add')
    const live = await startLiveServer(s.repo, s.stateDir)
    try {
      const first = await connect(live.server.url)
      first.send({ t: 'sub', id: 1, topic: { k: 'project', p: live.project.id } })
      const snap = await first.next((frame) => frame.t === 'snap')
      const store = new EntityStore()
      store.apply(snap)
      first.close()

      await s.tickToEnd()
      const fresh = await freshView(live)

      const resumed = await connect(live.server.url)
      resumed.send({ t: 'sub', id: 1, topic: { k: 'project', p: live.project.id }, since: snap.rev })
      const frame = await resumed.next((f) => f.t === 'delta' || f.t === 'snap')
      expect(frame.t).toBe('delta')
      expect(frame.from).toBe(snap.rev)
      store.apply(frame)
      expect(Object.fromEntries(store.entities)).toEqual(Object.fromEntries(fresh))

      const current = await connect(live.server.url)
      current.send({ t: 'sub', id: 1, topic: { k: 'project', p: live.project.id }, since: live.live.index.rev })
      await current.send({ t: 'ping' })
      await current.next((f) => f.t === 'pong')
      expect(current.frames.filter((f) => f.t === 'snap' || f.t === 'delta')).toEqual([])
      resumed.close()
      current.close()
    } finally {
      await live.close()
    }

    // An index that keeps only two revisions cannot replay older ones: the client gets a snapshot.
    const short = await openLiveProject(projectRecord(s.repo, s.stateDir), { keepRevisions: 2 })
    try {
      const old = short.index.rev
      await s.addTask('mul')
      await s.tickToEnd()
      for (let i = 0; i < 20 && short.index.rev < old + 3; i++) await short.index.refresh('reconcile')
      expect(short.index.rev).toBeGreaterThan(old + 2)
      expect(short.index.changesSince(old)).toBeNull()
    } finally {
      short.close()
    }
  }, 60_000)

  it('A3.5 a supervisor killed mid-try makes the run look stuck; a restarted server rebuilds the same model', async () => {
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 200, config: PATIENT })
    await s.addTask('add', { steps: 100 })
    const live = await startLiveServer(s.repo, s.stateDir)
    try {
      const tick = s.tick()
      await s.until((journal) => journal.find((event) => event.type === 'attempt.start'))
      // The lease is journaled before checkout preparation. For a mid-worker
      // crash wait for the scripted process to receive its brief, independently
      // of the view under test. A live lease alone may still be between steps.
      await s.until(() => s.agentRuns().find((run) => run.role === 'worker' && run.taskId === 'add'), {
        what: 'the add worker to start',
      })
      await live.live.index.refresh('reconcile')
      expect(live.live.index.view().runState.state).toBe('working')
      tick.child.kill('SIGKILL')
      await tick.done.catch(() => {})
      await live.live.index.refresh('reconcile')
      const view = live.live.index.view()
      expect(view.supervisor.lock).toMatchObject({ alive: false, stale: true })
      expect(view.runState.state).toBe('stuck')
      expect(view.activities).toEqual([])
      expect(view.tasks.find((task) => task.id === 'add')?.status).toBe('running')

      const rebuilt = await openLiveProject(live.project)
      try {
        expect(projectViewEntities(rebuilt.index.view() as unknown as Record<string, unknown>)).toEqual(
          projectViewEntities(view as unknown as Record<string, unknown>),
        )
      } finally {
        rebuilt.close()
      }
    } finally {
      await live.close()
    }
  }, 60_000)
})
