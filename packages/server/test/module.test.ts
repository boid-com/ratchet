import { CLOSE_CODES, PROTOCOL_PARAM, PROTOCOL_VERSION, parse, ServerMessageSchema } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type RunningServer, startServer } from '../src/app.ts'
import type { ServerContext, ServerModule, TopicProvider } from '../src/module.ts'

/** A socket that records every frame it receives. */
async function connect(server: RunningServer, query = `${PROTOCOL_PARAM}=${PROTOCOL_VERSION}`) {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws?${query}`)
  const frames: unknown[] = []
  const waiters: { test: (frame: unknown) => boolean; done: (frame: unknown) => void }[] = []
  socket.on('message', (data) => {
    const frame = JSON.parse(String(data)) as unknown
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
  const next = (test: (frame: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const seen = frames.find((frame) => test(frame as Record<string, unknown>))
      if (seen !== undefined) return resolve(seen as Record<string, unknown>)
      const timer = setTimeout(() => reject(new Error(`no matching frame; got ${JSON.stringify(frames)}`)), 5000)
      waiters.push({
        test: (frame) => test(frame as Record<string, unknown>),
        done: (frame) => {
          clearTimeout(timer)
          resolve(frame as Record<string, unknown>)
        },
      })
    })
  return { socket, frames, next, closed }
}

describe('WP A1.4: the server refuses a client of another protocol version', () => {
  let server: RunningServer
  afterEach(async () => server?.close())

  it('answers a mismatched client with a typed error and closes', async () => {
    server = await startServer({ port: 0 })
    const client = await connect(server, `${PROTOCOL_PARAM}=${PROTOCOL_VERSION + 1}`)
    const error = await client.next((frame) => frame.t === 'error')
    expect(parse(ServerMessageSchema, error)).toMatchObject({ t: 'error', code: 'protocol_mismatch' })
    expect(await client.closed).toBe(CLOSE_CODES.protocolMismatch)
    expect(client.frames.some((frame) => (frame as { t: string }).t === 'hello')).toBe(false)
  })

  it('greets a client of the same version with hello', async () => {
    server = await startServer({ port: 0, user: 'tester' })
    const client = await connect(server)
    expect(await client.next((frame) => frame.t === 'hello')).toMatchObject({
      protocol: PROTOCOL_VERSION,
      user: 'tester',
    })
    client.socket.close()
  })
})

describe('WP A1.5: a module adds a route and a topic without touching app.ts', () => {
  let server: RunningServer
  afterEach(async () => server?.close())

  /** The example: a route, a journal-like topic for one fake project, and a lifecycle. */
  function exampleModule(log: string[]): ServerModule {
    let context: ServerContext | null = null
    const topic: TopicProvider<'journal'> = {
      kind: 'journal',
      open(topic, { since }, sink) {
        if (topic.p !== 'demo-00000000') {
          sink.error('not_found', `no project ${topic.p}`)
          return { close: () => {} }
        }
        sink.snapshot(7, { since, user: context?.user })
        const timer = setTimeout(() => sink.events([{ seq: 8, type: 'tick.start' }]), 10)
        return {
          close: () => {
            clearTimeout(timer)
            log.push('topic closed')
          },
        }
      },
    }
    return {
      name: 'example',
      routes(api, server) {
        api.get('/example/ping', (c) => c.json({ pong: true, user: server.user }))
      },
      topics: [topic],
      start(server) {
        context = server
        log.push('started')
      },
      stop() {
        log.push('stopped')
      },
    }
  }

  it('serves the module’s route under /api', async () => {
    const log: string[] = []
    server = await startServer({ port: 0, modules: [exampleModule(log)] })
    const response = await fetch(`${server.url}/api/example/ping`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ pong: true, user: 'owner' })
    expect((await fetch(`${server.url}/api/example/other`)).status).toBe(404)
    expect(log).toEqual(['started'])
    await server.close()
    expect(log).toEqual(['started', 'stopped'])
  })

  it('serves the module’s topic over the socket: snapshot, events, unsubscribe', async () => {
    const log: string[] = []
    server = await startServer({ port: 0, modules: [exampleModule(log)] })
    const client = await connect(server)
    await client.next((frame) => frame.t === 'hello')
    client.socket.send(JSON.stringify({ t: 'sub', id: 1, topic: { k: 'journal', p: 'demo-00000000' }, since: 3 }))
    expect(await client.next((frame) => frame.t === 'snap')).toEqual({
      t: 'snap',
      id: 1,
      rev: 7,
      data: { since: 3, user: 'owner' },
    })
    expect(await client.next((frame) => frame.t === 'event')).toEqual({
      t: 'event',
      id: 1,
      events: [{ seq: 8, type: 'tick.start' }],
    })
    client.socket.send(JSON.stringify({ t: 'unsub', id: 1 }))
    client.socket.send(JSON.stringify({ t: 'ping' }))
    await client.next((frame) => frame.t === 'pong')
    expect(log).toContain('topic closed')
    client.socket.close()
  })

  it('reports a topic no module serves, and an invalid message, as typed errors', async () => {
    server = await startServer({ port: 0, modules: [exampleModule([])] })
    const client = await connect(server)
    await client.next((frame) => frame.t === 'hello')
    client.socket.send(JSON.stringify({ t: 'sub', id: 2, topic: { k: 'review', p: 'demo-00000000' } }))
    expect(await client.next((frame) => frame.t === 'error' && frame.id === 2)).toMatchObject({ code: 'unknown_topic' })
    client.socket.send(JSON.stringify({ t: 'sub', id: 3, topic: { k: 'everything' } }))
    expect(await client.next((frame) => frame.t === 'error' && frame.id === undefined)).toMatchObject({
      code: 'invalid',
    })
    client.socket.close()
  })

  it('refuses two modules with one name or one topic kind', async () => {
    await expect(startServer({ port: 0, modules: [exampleModule([]), exampleModule([])] })).rejects.toThrow(
      /named "example"/,
    )
    const other = { ...exampleModule([]), name: 'other' }
    await expect(startServer({ port: 0, modules: [exampleModule([]), other] })).rejects.toThrow(/topic kind "journal"/)
  })
})
