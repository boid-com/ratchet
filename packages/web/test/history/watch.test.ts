import { describe, expect, it } from 'vitest'
import { gapAt, WATCH_SLACK_MS } from '../../src/routes/history/watch.ts'

const T = (minutes: number) => Date.parse('2026-11-19T00:00:00Z') + minutes * 60_000
const iso = (ms: number) => new Date(ms).toISOString()
const watched = [
  { from: iso(T(0)), to: iso(T(30)) },
  { from: iso(T(60)), to: iso(T(90)) },
  { from: iso(T(120)), to: iso(T(125)) },
]

describe('was the server watching at a moment', () => {
  it('inside a period, or within a beat after its last sign of life: watching', () => {
    expect(gapAt(watched, T(10))).toBeNull()
    expect(gapAt(watched, T(30) + WATCH_SLACK_MS)).toBeNull()
    expect(gapAt(watched, T(75))).toBeNull()
  })

  it('between two periods: a gap, with the last moment the server saw', () => {
    expect(gapAt(watched, T(45))).toEqual({ lastSeen: T(30), resumed: T(60) })
    expect(gapAt(watched, T(100))).toEqual({ lastSeen: T(90), resumed: T(120) })
  })

  it('the latest period is still open; before the first there is no history at all', () => {
    expect(gapAt(watched, T(500))).toBeNull()
    expect(gapAt(watched, T(-5))).toBeNull()
    expect(gapAt([], T(5))).toBeNull()
  })
})
