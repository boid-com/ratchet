/** A WebSocket test client that records every frame and can wait for one. */
import { type Change, PROTOCOL_PARAM, PROTOCOL_VERSION } from '@ratchet-ui/shared'
import { WebSocket } from 'ws'

/** A received frame, with when it arrived: `at` (monotonic) and `wall` (wall clock, comparable with file times). */
export type Frame = Record<string, unknown> & { t: string; at: number; wall: number }

export interface TestClient {
  socket: WebSocket
  frames: Frame[]
  next(test: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>
  send(message: unknown): void
  closed: Promise<number>
  close(): void
}

export async function connect(url: string, query = `${PROTOCOL_PARAM}=${PROTOCOL_VERSION}`): Promise<TestClient> {
  const socket = new WebSocket(`${url.replace('http', 'ws')}/ws?${query}`)
  const frames: Frame[] = []
  const waiters: { test: (frame: Frame) => boolean; done: (frame: Frame) => void }[] = []
  socket.on('message', (data) => {
    const frame = {
      ...(JSON.parse(String(data)) as Record<string, unknown>),
      at: performance.now(),
      wall: Date.now(),
    } as Frame
    frames.push(frame)
    for (const waiter of [...waiters]) {
      if (waiter.test(frame)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.done(frame)
      }
    }
  })
  socket.on('error', () => {})
  const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)))
  const client: TestClient = {
    socket,
    frames,
    next: (test, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const seen = frames.find(test)
        if (seen !== undefined) return resolve(seen)
        const timer = setTimeout(() => reject(new Error(`no matching frame within ${timeoutMs} ms`)), timeoutMs)
        waiters.push({
          test,
          done: (frame) => {
            clearTimeout(timer)
            resolve(frame)
          },
        })
      }),
    send: (message) => socket.send(JSON.stringify(message)),
    closed,
    close: () => socket.close(),
  }
  await client.next((frame) => frame.t === 'hello' || frame.t === 'error')
  return client
}

/** A client-side copy of a topic's entities, kept by snapshots and deltas as the browser store does. */
export class EntityStore {
  entities = new Map<string, unknown>()
  rev = -1

  /** Load a `project` topic snapshot (a ProjectView). */
  loadProjectView(view: Record<string, unknown>): void {
    this.entities = projectViewEntities(view)
  }

  apply(frame: Frame): void {
    if (frame.t === 'snap') {
      this.loadProjectView(frame.data as Record<string, unknown>)
      this.rev = frame.rev as number
    } else if (frame.t === 'delta') {
      if (frame.from !== this.rev) throw new Error(`delta from ${String(frame.from)} applied at ${this.rev}`)
      for (const change of frame.changes as Change[]) {
        const key = `${change.entity}:${change.id}`
        if (change.op === 'upsert') this.entities.set(key, change.value)
        else this.entities.delete(key)
      }
      this.rev = frame.rev as number
    }
  }
}

/** The entities of a ProjectView, keyed `<entity>:<id>` as the index keys them. */
export function projectViewEntities(view: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>()
  for (const kind of ['project', 'supervisor', 'runState', 'runOrder', 'health'] as const) {
    if (kind === 'health' && view.health === null) continue
    map.set(`${kind}:`, view[kind])
  }
  const lists: [string, string, (item: Record<string, unknown>) => string][] = [
    ['tasks', 'task', (item) => String(item.id)],
    ['questions', 'question', (item) => String(item.id)],
    ['activities', 'activity', (item) => String(item.id)],
    ['waiting', 'waiting', (item) => String(item.pid)],
    ['alerts', 'alert', (item) => String(item.id)],
  ]
  for (const [field, entity, id] of lists) {
    for (const item of (view[field] as Record<string, unknown>[]) ?? []) map.set(`${entity}:${id(item)}`, item)
  }
  return map
}
