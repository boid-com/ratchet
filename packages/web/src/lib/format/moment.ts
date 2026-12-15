import { formatClock, formatWhen, type ZoneOptions } from './time.ts'

const yearOf = (ms: number, { timeZone }: ZoneOptions) =>
  new Intl.DateTimeFormat('en-GB', { year: 'numeric', ...(timeZone ? { timeZone } : {}) }).format(ms)

/**
 * A moment of history in the words the rest of the interface uses (PRODUCT §7.9), placed against the real
 * today (`clock.present`, not the page's frozen clock): "at 03:22", "yesterday at 23:53", "on 16 Nov at
 * 23:53", "on 1 Jan 2020 at 07:00". The exact time and zone go on hover (`formatAbsolute`).
 */
export function momentWords(ms: number, now: number, options: ZoneOptions = {}): string {
  const clock = formatClock(ms, options)
  const day = formatWhen(ms, now, options).slice(0, -clock.length).trim()
  if (day === '') return `at ${clock}`
  if (day === 'yesterday') return `yesterday at ${clock}`
  const year = yearOf(ms, options)
  return year === yearOf(now, options) ? `on ${day} at ${clock}` : `on ${day} ${year} at ${clock}`
}
