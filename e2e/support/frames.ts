/**
 * Socket frames as the page receives them, with the time each arrived, so a test can wait for one and
 * measure an update's latency (RULINGS 31: the gate prints it, `npm run test:budgets` enforces it).
 */
import type { Page } from '@playwright/test'
import { budget } from '../../tools/budgets/budget.ts'

export interface Frame {
  /** Wall clock (ms) when the browser received it. */
  at: number
  data: unknown
}

export interface FrameLog {
  frames: Frame[]
  /** Resolve with the first frame (already received or later) that satisfies `test`. */
  waitFor(test: (data: unknown) => boolean, options?: { timeoutMs?: number; what?: string }): Promise<Frame>
}

/** Start recording every frame of every WebSocket the page opens. Call before `page.goto`. */
export function recordFrames(page: Page): FrameLog {
  const frames: Frame[] = []
  const waiters: Array<{ test: (d: unknown) => boolean; done: (f: Frame) => void }> = []
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      let data: unknown = payload
      if (typeof payload === 'string') {
        try {
          data = JSON.parse(payload)
        } catch {
          // not JSON: keep the text
        }
      }
      const frame = { at: Date.now(), data }
      frames.push(frame)
      for (const w of waiters.splice(0)) {
        if (w.test(data)) w.done(frame)
        else waiters.push(w)
      }
    })
  })
  return {
    frames,
    waitFor(test, { timeoutMs = 30_000, what = 'a socket frame' } = {}) {
      const seen = frames.find((f) => test(f.data))
      if (seen !== undefined) return Promise.resolve(seen)
      return new Promise((done, fail) => {
        const timer = setTimeout(
          () => fail(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)),
          timeoutMs,
        )
        waiters.push({
          test,
          done: (f) => {
            clearTimeout(timer)
            done(f)
          },
        })
      })
    },
  }
}

/**
 * How long after `since` (ms) an update arrived, as a budget (RULINGS 31): printed in the gate, a failure
 * in `npm run test:budgets` when over `limitMs`. Returns the latency.
 */
export function latency(since: number, at: number, limitMs: number, what: string): number {
  return budget(what, at - since, { below: limitMs })
}
