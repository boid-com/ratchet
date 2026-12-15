import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readForView } from '../../src/lib/live/api.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readForView', () => {
  it('drops an old response even when the server ignores cancellation', async () => {
    let resolveReply!: (response: Response) => void
    const reply = new Promise<Response>((resolve) => {
      resolveReply = resolve
    })
    const apply = vi.fn()
    const fail = vi.fn()
    vi.stubGlobal('fetch', () => reply)
    const stop = readForView('/api/example', v.string(), apply, fail)
    stop()
    resolveReply(Response.json('stale'))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(apply).not.toHaveBeenCalled()
    expect(fail).not.toHaveBeenCalled()
  })

  it('applies a valid response and reports an invalid one without exposing its content', async () => {
    const apply = vi.fn()
    const fail = vi.fn()
    vi.stubGlobal('fetch', async () => Response.json('ready'))
    const stop = readForView('/api/example', v.string(), apply, fail)
    await vi.waitFor(() => expect(apply).toHaveBeenCalledWith('ready'))
    stop()
    const done = readForView('/api/example', v.number(), apply, fail)
    await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(1))
    expect(fail.mock.calls[0]?.[0]).not.toContain('ready')
    expect(apply).toHaveBeenCalledTimes(1)
    done()
  })
})
