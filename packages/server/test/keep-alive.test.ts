/**
 * An idle keep-alive connection stays open longer than a client pauses between two requests. With Node's
 * default (5 s) the server closes it after a short pause, and a client that reuses it at that moment gets
 * "socket hang up" (ECONNRESET): browsers retry such a request, test clients do not (flaky issues
 * `flaky-e2e-history-spec-ts-rev-8-in-the-past-the-moment-can-be-changed…` and E7.3, both on a request made
 * a few seconds after the previous one, under load).
 */
import { Agent, request } from 'node:http'
import { describe, expect, it } from 'vitest'
import { startTestUi } from './support/ui.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('keep-alive', () => {
  it('a connection idle for 6 s is still open for the next request', async () => {
    const test = await startTestUi()
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const get = () =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request(`${test.url}/api/projects`, { agent }, (res) => {
          res.resume()
          res.on('end', () => resolve(req.socket?.localPort))
        })
        req.on('error', reject)
        req.end()
      })
    try {
      const first = await get()
      await sleep(6000)
      const second = await get()
      // The same connection: the server did not close it during the pause.
      expect(first).toBeDefined()
      expect(second).toBe(first)
    } finally {
      agent.destroy()
      await test.close()
    }
  }, 30_000)
})
