import { describe, expect, it } from 'vitest'
import { formatAbsolute, formatAgo, formatClock, formatDuration, plural, timeOf } from '../../src/lib/format/time.ts'

const MIN = 60_000
const H = 60 * MIN

describe('formatDuration (PRODUCT §4: durations computed by code)', () => {
  it('says "under a minute" below a minute unless seconds are asked for', () => {
    expect(formatDuration(0)).toBe('under a minute')
    expect(formatDuration(59_999)).toBe('under a minute')
    expect(formatDuration(45_000, { seconds: true })).toBe('45 s')
  })
  it('counts minutes, then hours and minutes, then days and hours', () => {
    expect(formatDuration(12 * MIN + 30_000)).toBe('12 min')
    expect(formatDuration(3 * MIN + 5_000, { seconds: true })).toBe('3 min 5 s')
    expect(formatDuration(12 * MIN + 5_000, { seconds: true })).toBe('12 min')
    expect(formatDuration(H)).toBe('1 h')
    expect(formatDuration(H + 5 * MIN)).toBe('1 h 5 min')
    expect(formatDuration(28 * H + 24 * MIN)).toBe('28 h 24 min')
    expect(formatDuration(50 * H)).toBe('2 d 2 h')
  })
  it('treats negative and invalid values as zero', () => {
    expect(formatDuration(-5)).toBe('under a minute')
    expect(formatDuration(Number.NaN, { seconds: true })).toBe('0 s')
  })
})

describe('formatAgo', () => {
  const now = Date.UTC(2026, 10, 19, 1, 0, 0)
  it.each([
    [0, 'just now'],
    [30_000, 'under a minute ago'],
    [25 * MIN, '25 min ago'],
    [3 * H + 10 * MIN, '3 h ago'],
    [50 * H, '2 d ago'],
  ])('%i ms ago reads "%s"', (delta, words) => {
    expect(formatAgo(now - delta, now)).toBe(words)
  })
  it('handles a time in the future (clock skew) without saying "ago"', () => {
    expect(formatAgo(now + 5 * MIN, now)).toBe('in 5 min')
  })
})

describe('local times with their zone', () => {
  const t = Date.UTC(2026, 10, 18, 15, 16, 59)
  it('renders the clock time in the given zone, 24-hour', () => {
    expect(formatClock(t, { timeZone: 'Asia/Ho_Chi_Minh' })).toBe('22:16')
    expect(formatClock(t, { timeZone: 'UTC' })).toBe('15:16')
  })
  it('names the zone in the absolute form', () => {
    const text = formatAbsolute(t, { timeZone: 'Asia/Ho_Chi_Minh' })
    expect(text).toContain('22:16:59')
    expect(text).toContain('2026')
    expect(text).toMatch(/GMT\+7/)
  })
})

describe('helpers', () => {
  it('parses times leniently', () => {
    expect(timeOf('2026-11-18T15:16:59.902Z')).toBe(Date.UTC(2026, 10, 18, 15, 16, 59, 902))
    expect(timeOf('not a time')).toBeNull()
    expect(timeOf(null)).toBeNull()
    expect(timeOf(5)).toBe(5)
  })
  it('puts the noun with the count', () => {
    expect(plural(1, 'try', 'tries')).toBe('1 try')
    expect(plural(3, 'try', 'tries')).toBe('3 tries')
    expect(plural(1200, 'event', 'events')).toBe('1,200 events')
  })
})
