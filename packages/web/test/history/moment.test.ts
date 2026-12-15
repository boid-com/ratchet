import { describe, expect, it } from 'vitest'
import { momentWords } from '../../src/lib/format/moment.ts'

/** The moment of history in the words of the rest of the interface (lane Q, look-back-shows-raw-date-strings). */
describe('a moment of history in words', () => {
  const now = Date.UTC(2026, 10, 19, 3, 0, 0) // 10:00 in UTC+7
  const zone = { timeZone: 'Asia/Ho_Chi_Minh' }
  it.each([
    ['today', Date.UTC(2026, 10, 19, 1, 5, 30), 'at 08:05'],
    ['yesterday', Date.UTC(2026, 10, 18, 16, 53, 0), 'yesterday at 23:53'],
    ['an earlier day', Date.UTC(2026, 10, 16, 16, 53, 0), 'on 16 Nov at 23:53'],
    ['another year', Date.UTC(2020, 0, 1, 0, 0, 0), 'on 1 Jan 2020 at 07:00'],
  ])('%s: %s', (_name, ms, words) => {
    expect(momentWords(ms, now, zone)).toBe(words)
  })
})
