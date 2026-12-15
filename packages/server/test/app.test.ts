import { HealthSchema, HelloSchema, PROTOCOL_VERSION, parse } from '@ratchet-ui/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type RunningServer, startServer } from '../src/app.ts'

describe('server skeleton', () => {
  let server: RunningServer

  beforeAll(async () => {
    server = await startServer({ port: 0 })
  })

  afterAll(async () => {
    await server.close()
  })

  it('reports health with the protocol version', async () => {
    const response = await fetch(`${server.url}/api/health`)
    expect(response.status).toBe(200)
    const health = parse(HealthSchema, await response.json())
    expect(health?.protocol).toBe(PROTOCOL_VERSION)
  })

  it('answers unknown API routes with 404 JSON, not the web client', async () => {
    const response = await fetch(`${server.url}/api/nope`)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: { code: 'not_found', message: 'no such route' } })
  })

  it('greets a WebSocket client with hello', async () => {
    const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws`)
    const first = await new Promise<unknown>((resolve, reject) => {
      socket.once('message', (data) => resolve(JSON.parse(String(data))))
      socket.once('error', reject)
    })
    socket.close()
    expect(parse(HelloSchema, first)?.protocol).toBe(PROTOCOL_VERSION)
  })

  it('refuses WebSocket upgrades on other paths', async () => {
    const socket = new WebSocket(`${server.url.replace('http', 'ws')}/other`)
    const outcome = await new Promise<string>((resolve) => {
      socket.once('open', () => resolve('open'))
      socket.once('error', () => resolve('error'))
    })
    expect(outcome).toBe('error')
  })
})
