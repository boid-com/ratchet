import {
  applyReviewChanges,
  PROTOCOL_PARAM,
  PROTOCOL_VERSION,
  type ReviewChange,
  type ReviewSnapshot,
  ReviewSnapshotSchema,
  TimelineSchema,
  WorkGraphSchema,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { budget } from '../../../tools/budgets/budget.ts'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { type RunningServer, startServer } from '../src/app.ts'
import { createProjectReview } from '../src/review/live.ts'
import { reviewModule } from '../src/review/module.ts'
import { sandboxProject } from './helpers/sandbox-project.ts'

type Frame = Record<string, unknown>

async function socketTo(server: RunningServer) {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws?${PROTOCOL_PARAM}=${PROTOCOL_VERSION}`)
  const frames: Frame[] = []
  socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame))
  await new Promise((resolve) => socket.once('open', resolve))
  const next = async (test: (frame: Frame) => boolean, after = 0, timeoutMs = 5000): Promise<Frame> => {
    const started = Date.now()
    for (;;) {
      const found = frames.slice(after).find(test)
      if (found) return found
      if (Date.now() - started > timeoutMs)
        throw new Error(`no matching frame in ${timeoutMs} ms; got ${JSON.stringify(frames).slice(0, 2000)}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  return { socket, frames, next }
}

describe('review module: graph and timeline routes, live review topic (WP E1, E2.2)', () => {
  const sandbox = useSandboxes()
  let server: RunningServer | null = null
  afterEach(async () => {
    await server?.close()
    server = null
  })

  it('serves the graph and timeline of a project and keeps them live over the review topic', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    await s.tickToEnd()
    const project = sandboxProject({ id: 'demo-00000000', repo: s.repo, stateDir: s.stateDir })
    server = await startServer({
      port: 0,
      modules: [reviewModule()],
      projects: { get: (id) => (id === 'demo-00000000' ? project.context : null), list: () => [project.context] },
    })

    // REST.
    const graph = (await (await fetch(`${server.url}/api/projects/demo-00000000/graph`)).json()) as { nodes: Frame[] }
    expect(v.safeParse(WorkGraphSchema, graph).success).toBe(true)
    expect(graph.nodes.find((n: Frame) => n.id === 'task:add')).toMatchObject({ status: 'accepted', tries: 1 })
    const timeline = (await (await fetch(`${server.url}/api/projects/demo-00000000/timeline`)).json()) as {
      entries: Frame[]
    }
    expect(v.safeParse(TimelineSchema, timeline).success).toBe(true)
    expect(timeline.entries.map((e: Frame) => [e.kind, e.taskId])).toEqual([['accept', 'add']])
    expect((await fetch(`${server.url}/api/projects/nope/graph`)).status).toBe(404)
    // This server serves no previews (no data directory): a known project's list is empty, not missing.
    const previews = await fetch(`${server.url}/api/projects/demo-00000000/previews`)
    expect(previews.status).toBe(200)
    expect(await previews.json()).toEqual({ previews: [] })
    expect((await fetch(`${server.url}/api/projects/nope/previews`)).status).toBe(404)

    // Socket: a snapshot first.
    const client = await socketTo(server)
    client.socket.send(JSON.stringify({ t: 'sub', id: 1, topic: { k: 'review', p: 'demo-00000000' } }))
    const snap = await client.next((f) => f.t === 'snap' && f.id === 1)
    let state = v.parse(ReviewSnapshotSchema, snap.data) as ReviewSnapshot
    expect(state.graph.stats.tasks).toBe(1)

    // A state change (acknowledging the work) arrives as a node delta, not a new snapshot.
    s.ratchet(['review', 'ack', 'add'])
    const mark = client.frames.length
    const changedAt = Date.now()
    project.bump()
    // Waits generously; the latency is printed, and bounded only in the budget suite (ruling 31).
    const delta = await client.next((f) => f.id === 1 && (f.t === 'delta' || f.t === 'snap'), mark, 30_000)
    budget('E1 review: a state change → its node delta', Date.now() - changedAt, { below: 2000 })
    expect(delta.t, 'a status change must not resend the whole graph').toBe('delta')
    state = applyReviewChanges(state, delta.changes as ReviewChange[])
    expect(state.graph.nodes.find((n) => n.id === 'task:add')).toMatchObject({ status: 'merged' })

    // A new task changes the structure: a fresh snapshot.
    await s.addTask('mul')
    const mark2 = client.frames.length
    project.bump()
    const snap2 = await client.next((f) => f.id === 1 && (f.t === 'delta' || f.t === 'snap'), mark2, 30_000)
    expect(snap2.t).toBe('snap')
    expect((snap2.data as ReviewSnapshot).graph.nodes.some((n) => n.id === 'task:mul')).toBe(true)
    expect(snap2.rev as number).toBeGreaterThan(delta.rev as number)

    // Nothing changed: nothing is sent.
    const mark3 = client.frames.length
    project.bump()
    await new Promise((r) => setTimeout(r, 300))
    expect(client.frames.slice(mark3).filter((f) => f.id === 1)).toEqual([])
    client.socket.close()
  }, 60_000)
})

describe('the review is rebuilt only when something it shows changed (P10)', () => {
  const sandbox = useSandboxes()

  it('ignores heartbeats, waits for a request while nobody watches, and rebuilds at once for a subscriber', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    await s.tickToEnd()
    const project = sandboxProject({ id: 'demo-00000000', repo: s.repo, stateDir: s.stateDir })
    // Every build reads the journal's size first: counting those reads counts builds.
    let builds = 0
    const files = project.context.files
    const counted = {
      ...files,
      stat: (path: string) => {
        if (path.endsWith('journal.jsonl')) builds += 1
        return files.stat(path)
      },
    }
    const review = createProjectReview(
      { ...project.context, files: counted },
      { git: null, now: () => new Date(), debounceMs: 10, pollMs: 60_000, freshMs: 60_000 },
    )
    const settle = () => new Promise((r) => setTimeout(r, 150))
    try {
      await review.snapshot()
      expect(builds).toBe(1)

      for (let i = 0; i < 3; i++) project.heartbeat()
      await settle()
      await review.snapshot()
      expect(builds, 'a heartbeat changes nothing the review shows').toBe(1)

      s.ratchet(['review', 'ack', 'add'])
      project.bump()
      await settle()
      expect(builds, 'nobody is watching: no rebuild until asked').toBe(1)
      const asked = await review.snapshot()
      expect(builds).toBe(2)
      expect(asked.graph.nodes.find((n) => n.id === 'task:add')).toMatchObject({ status: 'merged' })

      const frames: string[] = []
      const sink = {
        snapshot: () => frames.push('snap'),
        delta: () => frames.push('delta'),
        events: () => {},
        gone: () => {},
        error: (_code: string, message: string) => frames.push(`error ${message}`),
        backlog: () => 0,
        tooSlow: () => {},
      }
      const stop = review.subscribe(sink)
      await vi.waitFor(() => expect(frames).toEqual(['snap']))
      await s.addTask('mul')
      project.bump()
      await vi.waitFor(() => expect(builds, 'a subscriber gets the change at once').toBe(3), { timeout: 30_000 })
      await vi.waitFor(() => expect(frames).toEqual(['snap', 'snap']))
      stop()
    } finally {
      review.close()
    }
  }, 60_000)
})

describe('the timeline’s suite state on real sandboxes (lane R pass 3, item 3)', () => {
  const sandbox = useSandboxes()
  const reviewOf = (s: { repo: string; stateDir: string }) =>
    createProjectReview(sandboxProject({ id: 'demo-00000000', repo: s.repo, stateDir: s.stateDir }).context, {
      git: null,
      now: () => new Date(),
    })

  it('with Ratchet’s default configuration there is no full suite, and the page is told so', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    await s.tickToEnd()
    const review = reviewOf(s)
    try {
      const { timeline } = await review.snapshot()
      expect(timeline.entries.map((e) => [e.kind, e.suite.state])).toEqual([['accept', 'none']])
    } finally {
      review.close()
    }
  })

  it('with a suite run in every try, an accepted entry carries its try’s run on the try’s version', async () => {
    const s = await sandbox({
      config: { project: { regression: { cmd: 'node test/suite.mjs', schedule: 'every-attempt' } } },
    })
    s.commit({ 'test/suite.mjs': "console.log('suite: ok')\n" })
    expect(s.json<{ result: string }>(['sync']).result).toBe('advanced')
    await s.addTask('add')
    await s.tickToEnd()
    const review = reviewOf(s)
    try {
      const { timeline } = await review.snapshot()
      const accept = timeline.entries.find((e) => e.kind === 'accept')
      const receipt = s.readState('evidence/add/1/gate.json') as { candidate: string; regression: { state: string } }
      expect(receipt.regression.state).toBe('pass')
      expect(accept?.suite).toMatchObject({ state: 'passed', byTry: true, since: null, on: receipt.candidate })
    } finally {
      review.close()
    }
  })
})

describe('the timeline as it was at a moment (REV-8)', () => {
  const sandbox = useSandboxes()
  let server: RunningServer | null = null
  afterEach(async () => {
    await server?.close()
    server = null
  })

  it('holds only the moves, suite results and take-backs up to that moment', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    await s.tickToEnd()
    const between = new Date().toISOString()
    await new Promise((r) => setTimeout(r, 20))
    await s.addTask('mul')
    await s.tickToEnd()
    const project = sandboxProject({ id: 'demo-00000000', repo: s.repo, stateDir: s.stateDir })
    server = await startServer({
      port: 0,
      modules: [reviewModule()],
      projects: { get: (id) => (id === 'demo-00000000' ? project.context : null), list: () => [project.context] },
    })
    const url = `${server.url}/api/projects/demo-00000000/timeline`
    const now = (await (await fetch(url)).json()) as { entries: Frame[]; tip: string }
    expect(now.entries.map((e) => e.taskId)).toEqual(['add', 'mul'])
    const then = (await (await fetch(`${url}?at=${encodeURIComponent(between)}`)).json()) as {
      entries: Frame[]
      tip: string
    }
    expect(v.safeParse(TimelineSchema, then).success).toBe(true)
    expect(then.entries.map((e) => e.taskId)).toEqual(['add'])
    expect(then.tip).toBe(then.entries[0]?.to)
    expect((await fetch(`${url}?at=yesterday`)).status).toBe(400)
  }, 60_000)
})
