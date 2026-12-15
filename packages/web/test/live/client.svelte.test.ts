import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveClient } from '../../src/lib/live/client.svelte.ts'
import { activity, iso, listItem, project, question, task, view } from '../fixtures/project-view.ts'
import { type FakeSocket, fakeServer } from './fake-socket.ts'

let server: ReturnType<typeof fakeServer>
let client: LiveClient

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 19, 1, 0, 0) })
  server = fakeServer()
  client = new LiveClient({ factory: server.factory, url: 'ws://test/ws?protocol=1', baseDelayMs: 100 })
})
afterEach(() => {
  client.stop()
  vi.useRealTimers()
})

function connect(): FakeSocket {
  client.start()
  const socket = server.last()
  socket.hello()
  return socket
}

const subs = (socket: FakeSocket) => socket.take().filter((m) => m.t === 'sub' || m.t === 'unsub')

describe('WP B2.1: snapshots and deltas', () => {
  it('a snapshot followed by deltas yields the expected entities', () => {
    const socket = connect()
    const { store } = client.project('demo')
    const [sub] = subs(socket)
    expect(sub).toEqual({ t: 'sub', id: 1, topic: { k: 'project', p: 'demo' } })
    expect(store.status).toBe('loading')

    socket.deliver({
      t: 'snap',
      id: 1,
      rev: 5,
      data: view({ tasks: [task({ id: 'T1' }), task({ id: 'T2' })], questions: [question({ id: 'E1', lane: 'you' })] }),
    })
    expect(store.status).toBe('ready')
    expect([...store.tasks.keys()]).toEqual(['T1', 'T2'])
    expect(store.questionsForYou.map((q) => q.id)).toEqual(['E1'])

    socket.deliver({
      t: 'delta',
      id: 1,
      rev: 6,
      changes: [
        {
          op: 'upsert',
          entity: 'task',
          id: 'T1',
          value: task({ id: 'T1', status: 'running', running: { n: 1, startedAt: iso(0) } }),
        },
        { op: 'upsert', entity: 'activity', id: 'a1', value: activity({ id: 'a1', taskId: 'T1', attempt: 1 }) },
        {
          op: 'upsert',
          entity: 'runState',
          id: '',
          value: { state: 'working', idleReason: null, since: iso(0), detail: null, agents: 1 },
        },
      ],
    })
    socket.deliver({
      t: 'delta',
      id: 1,
      rev: 7,
      changes: [
        { op: 'delete', entity: 'task', id: 'T2' },
        {
          op: 'upsert',
          entity: 'question',
          id: 'E1',
          value: question({ id: 'E1', lane: 'you', status: 'resolved', resolvedBy: 'ui:owner' }),
        },
      ],
    })
    expect(store.tasks.get('T1')?.status).toBe('running')
    expect(store.tasks.has('T2')).toBe(false)
    expect(store.activities.get('a1')?.taskId).toBe('T1')
    expect(store.runState?.state).toBe('working')
    expect(store.questionsForYou).toEqual([])
    expect(store.rev).toBe(7)
  })

  it('a missing revision triggers a fresh subscription, never a silently wrong store', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.take()
    socket.deliver({ t: 'snap', id: 1, rev: 5, data: view({ tasks: [task({ id: 'T1' })] }) })
    socket.deliver({ t: 'delta', id: 1, rev: 7, changes: [{ op: 'delete', entity: 'task', id: 'T1' }] })
    expect(store.tasks.has('T1')).toBe(true)
    expect(subs(socket)).toEqual([
      { t: 'unsub', id: 1 },
      { t: 'sub', id: 1, topic: { k: 'project', p: 'demo' } },
    ])
    // Deltas still in flight are ignored until the fresh snapshot comes; no second resubscribe.
    socket.deliver({ t: 'delta', id: 1, rev: 8, changes: [] })
    expect(subs(socket)).toEqual([])
    socket.deliver({ t: 'snap', id: 1, rev: 8, data: view({ tasks: [] }) })
    expect(store.tasks.size).toBe(0)
    expect(store.rev).toBe(8)
  })

  it('an out-of-order or repeated revision is ignored', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.deliver({ t: 'snap', id: 1, rev: 5, data: view({ tasks: [task({ id: 'T1' })] }) })
    socket.deliver({
      t: 'delta',
      id: 1,
      rev: 6,
      changes: [{ op: 'upsert', entity: 'task', id: 'T1', value: task({ id: 'T1', title: 'new' }) }],
    })
    socket.take()
    socket.deliver({ t: 'delta', id: 1, rev: 6, changes: [{ op: 'delete', entity: 'task', id: 'T1' }] })
    socket.deliver({ t: 'delta', id: 1, rev: 4, changes: [{ op: 'delete', entity: 'task', id: 'T1' }] })
    expect(store.tasks.get('T1')?.title).toBe('new')
    expect(subs(socket)).toEqual([])
  })

  it('a change it cannot read is refused whole and a fresh snapshot asked for', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.deliver({ t: 'snap', id: 1, rev: 1, data: view({ tasks: [task({ id: 'T1' })] }) })
    socket.take()
    socket.deliver({
      t: 'delta',
      id: 1,
      rev: 2,
      changes: [
        { op: 'delete', entity: 'task', id: 'T1' },
        { op: 'upsert', entity: 'runState', id: '', value: { state: 'dancing' } },
      ],
    })
    expect(store.tasks.has('T1')).toBe(true)
    expect(subs(socket).map((m) => m.t)).toEqual(['unsub', 'sub'])
  })

  it('an unreadable snapshot puts the topic in an error state', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.deliver({ t: 'snap', id: 1, rev: 1, data: { nonsense: true } })
    expect(store.status).toBe('error')
    expect(store.problem).toMatch(/cannot read/)
  })

  it('the project list takes its snapshot and deltas', () => {
    const socket = connect()
    const { store } = client.projects()
    socket.deliver({
      t: 'snap',
      id: 1,
      rev: 1,
      data: {
        projects: [
          listItem({ project: project({ id: 'b', name: 'beta' }) }),
          listItem({ project: project({ id: 'a', name: 'alpha' }) }),
        ],
      },
    })
    expect(store.sorted.map((p) => p.project.name)).toEqual(['alpha', 'beta'])
    socket.deliver({ t: 'delta', id: 1, rev: 2, changes: [{ op: 'delete', entity: 'project', id: 'b' }] })
    expect(store.sorted.map((p) => p.project.name)).toEqual(['alpha'])
  })

  it('a removed project ends its topic', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.deliver({ t: 'gone', id: 1, reason: 'The project was removed from this server.' })
    expect(store.status).toBe('gone')
  })
})

describe('WP B2.2: connection loss and catching up', () => {
  it('marks the data stale while offline, then resumes each topic from its revision', () => {
    const socket = connect()
    const { store } = client.project('demo')
    socket.deliver({ t: 'snap', id: 1, rev: 9, data: view({ tasks: [task({ id: 'T1' })] }) })
    expect(client.socket.state).toBe('live')

    vi.setSystemTime(Date.UTC(2026, 10, 19, 1, 0, 30))
    socket.drop()
    flushSync()
    expect(client.socket.state).toBe('offline')
    expect(client.socket.staleSince).toBe(Date.UTC(2026, 10, 19, 1, 0, 30))
    expect(store.tasks.get('T1')).toBeTruthy()

    vi.advanceTimersByTime(200)
    const next = server.last()
    expect(next).not.toBe(socket)
    next.hello()
    expect(subs(next)).toEqual([{ t: 'sub', id: 1, topic: { k: 'project', p: 'demo' }, since: 9 }])
    expect(client.socket.state).toBe('live')
    expect(client.socket.staleSince).toBeNull()
    next.deliver({
      t: 'delta',
      id: 1,
      rev: 10,
      changes: [{ op: 'upsert', entity: 'task', id: 'T2', value: task({ id: 'T2' }) }],
    })
    expect([...store.tasks.keys()]).toEqual(['T1', 'T2'])
  })

  it('backs off between failed reconnects', () => {
    connect()
    server.last().drop()
    vi.advanceTimersByTime(130)
    expect(server.sockets).toHaveLength(2)
    server.last().drop()
    vi.advanceTimersByTime(130)
    expect(server.sockets).toHaveLength(2)
    vi.advanceTimersByTime(150)
    expect(server.sockets).toHaveLength(3)
  })

  it('a server of another protocol version is refused and asks for a reload, without retrying', () => {
    client.start()
    server.last().hello(2)
    expect(client.socket.state).toBe('incompatible')
    expect(client.socket.problem).toMatch(/protocol/)
    vi.advanceTimersByTime(60_000)
    expect(server.sockets).toHaveLength(1)
  })

  it('a client dropped for falling behind starts over from fresh snapshots', () => {
    const socket = connect()
    client.project('demo')
    socket.deliver({ t: 'snap', id: 1, rev: 9, data: view() })
    socket.drop(4008)
    vi.advanceTimersByTime(1)
    const next = server.last()
    next.hello()
    expect(subs(next)).toEqual([{ t: 'sub', id: 1, topic: { k: 'project', p: 'demo' } }])
  })

  it('replaces a connection that went silent', () => {
    const fast = new LiveClient({ factory: server.factory, url: 'ws://x', silenceMs: 3000, baseDelayMs: 10 })
    fast.start()
    server.last().hello()
    vi.advanceTimersByTime(1000)
    expect(server.last().sent.some((m) => m.t === 'ping')).toBe(true)
    vi.advanceTimersByTime(4000)
    expect(fast.socket.state).not.toBe('live')
    expect(server.sockets.length).toBeGreaterThan(1)
    fast.stop()
  })
})

describe('WP B2.3: one subscription per topic', () => {
  it('two holders of a topic share one subscription; the last release unsubscribes', () => {
    const socket = connect()
    const a = client.project('demo')
    const b = client.project('demo')
    expect(a.store).toBe(b.store)
    expect(subs(socket)).toHaveLength(1)
    a.release()
    a.release()
    expect(subs(socket)).toEqual([])
    expect(client.topicCount).toBe(1)
    b.release()
    expect(subs(socket)).toEqual([{ t: 'unsub', id: 1 }])
    expect(client.topicCount).toBe(0)
  })

  it('subscriptions made before the hello are sent once it arrives', () => {
    client.start()
    client.project('demo')
    client.projects()
    const socket = server.last()
    expect(socket.sent).toEqual([])
    socket.hello()
    expect(subs(socket).map((m) => (m.topic as { k: string }).k)).toEqual(['project', 'projects'])
  })
})
