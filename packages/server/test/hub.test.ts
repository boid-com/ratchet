import type { Change } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RunningServer, startServer } from '../src/app.ts'
import { type RevisionSource, serveRevisions } from '../src/hub/revisioned.ts'
import type { ServerModule, TopicSink } from '../src/module.ts'
import { connect } from './support/ws-client.ts'

/** A source of revisions a test drives by hand. */
class FakeSource implements RevisionSource {
  rev = 1
  history: { rev: number; changes: Change[] }[] = []
  listeners = new Set<(rev: number, changes: Change[]) => void>()
  state = new Map<string, unknown>()
  keep = 1000
  change(id: string, value: unknown) {
    this.state.set(id, value)
    this.rev += 1
    const changes: Change[] = [{ op: 'upsert', entity: 'item', id, value }]
    this.history.push({ rev: this.rev, changes })
    while (this.history.length > this.keep) this.history.shift()
    for (const listener of this.listeners) listener(this.rev, changes)
  }
  changesSince(rev: number) {
    if (rev === this.rev) return []
    const first = this.history[0]
    if (first === undefined || rev < first.rev - 1) return null
    return this.history.filter((entry) => entry.rev > rev).flatMap((entry) => entry.changes)
  }
  subscribe(listener: (rev: number, changes: Change[]) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

function fakeSink() {
  const sent: { kind: string; rev?: number; changes?: Change[] }[] = []
  let backlog = 0
  let slow = false
  const sink: TopicSink = {
    snapshot: (rev) => sent.push({ kind: 'snap', rev }),
    delta: (rev, changes) => sent.push({ kind: 'delta', rev, changes }),
    events: () => {},
    gone: () => {},
    error: () => {},
    backlog: () => backlog,
    tooSlow: () => {
      slow = true
    },
  }
  return { sink, sent, setBacklog: (bytes: number) => (backlog = bytes), slow: () => slow }
}

describe('WP A3.3: resuming and back-pressure', () => {
  afterEach(() => vi.useRealTimers())

  it('sends a resuming client only what it missed, or a snapshot when the source no longer holds it', () => {
    const source = new FakeSource()
    for (let i = 0; i < 5; i++) source.change(`a${i}`, i)
    const current = fakeSink()
    serveRevisions(source, source.rev, current.sink, { snapshot: () => ({}) }).close()
    expect(current.sent).toEqual([])
    const behind = fakeSink()
    serveRevisions(source, 4, behind.sink, { snapshot: () => ({}) }).close()
    expect(behind.sent).toEqual([{ kind: 'delta', rev: 6, changes: source.changesSince(4) }])
    source.keep = 2
    source.change('b', 1)
    expect(source.history.map((entry) => entry.rev)).toEqual([source.rev - 1, source.rev])
    const far = fakeSink()
    serveRevisions(source, 2, far.sink, { snapshot: () => ({}) }).close()
    expect(far.sent).toEqual([{ kind: 'snap', rev: source.rev }])
  })

  it('coalesces changes into one delta per 50 ms, the last change of each entity winning', () => {
    vi.useFakeTimers()
    const source = new FakeSource()
    const client = fakeSink()
    const served = serveRevisions(source, null, client.sink, { snapshot: () => ({}) })
    source.change('x', 1)
    source.change('x', 2)
    source.change('y', 1)
    vi.advanceTimersByTime(60)
    expect(client.sent.slice(1)).toEqual([
      {
        kind: 'delta',
        rev: source.rev,
        changes: [
          { op: 'upsert', entity: 'item', id: 'x', value: 2 },
          { op: 'upsert', entity: 'item', id: 'y', value: 1 },
        ],
      },
    ])
    served.close()
  })

  it('holds deltas back from a congested client, replaces them by a snapshot, and drops it if it never catches up', () => {
    vi.useFakeTimers()
    const source = new FakeSource()
    const client = fakeSink()
    const served = serveRevisions(source, null, client.sink, { snapshot: () => ({}), maxPending: 10, tooSlowMs: 5000 })
    client.setBacklog(10 * 1024 * 1024)
    for (let i = 0; i < 50; i++) source.change(`k${i}`, i)
    vi.advanceTimersByTime(1000)
    expect(client.sent.map((frame) => frame.kind)).toEqual(['snap'])
    client.setBacklog(0)
    vi.advanceTimersByTime(200)
    expect(client.sent.map((frame) => frame.kind)).toEqual(['snap', 'snap'])
    expect(client.sent[1]?.rev).toBe(source.rev)
    client.setBacklog(10 * 1024 * 1024)
    source.change('late', 1)
    vi.advanceTimersByTime(6000)
    expect(client.slow()).toBe(true)
    served.close()
  })
})

describe('WP A3.3: a client that stops reading cannot grow the server’s memory', () => {
  let server: RunningServer
  afterEach(async () => server?.close())

  it('is disconnected as too slow while the server holds its queue under the limit', async () => {
    const source = new FakeSource()
    let peak = 0
    let dropped = false
    const flood: ServerModule = {
      name: 'flood',
      topics: [
        {
          kind: 'projects',
          open: (_topic, { since }, sink) => {
            const watched: TopicSink = {
              ...sink,
              delta: (rev, changes) => {
                peak = Math.max(peak, sink.backlog())
                sink.delta(rev, changes)
              },
              tooSlow: () => {
                dropped = true
                sink.tooSlow()
              },
            }
            return serveRevisions(source, since, watched, {
              snapshot: () => ({}),
              tooSlowMs: 1500,
              backlogLimit: 1024 * 1024,
            })
          },
        },
      ],
    }
    server = await startServer({ port: 0, modules: [flood] })
    const client = await connect(server.url)
    client.send({ t: 'sub', id: 1, topic: { k: 'projects' } })
    await client.next((frame) => frame.t === 'snap')
    // Stop reading from the socket: the kernel buffers fill, then the server's queue.
    ;(client.socket as unknown as { _socket: { pause(): void } })._socket.pause()
    const big = 'x'.repeat(64 * 1024)
    const pump = setInterval(() => {
      for (let i = 0; i < 20; i++) source.change(`k${i}`, `${big}${source.rev}`)
    }, 20)
    for (let i = 0; i < 100 && !dropped; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    clearInterval(pump)
    expect(dropped).toBe(true)
    // The server ends the connection; the client sees it close once it reads again.
    ;(client.socket as unknown as { _socket: { resume(): void } })._socket.resume()
    await client.closed
    // Deltas stop once the queue passes the limit: at most one batch of frames beyond it.
    expect(peak).toBeLessThan(1024 * 1024 + 2 * 20 * 70 * 1024)
  }, 20_000)
})
