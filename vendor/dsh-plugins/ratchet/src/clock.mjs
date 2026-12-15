/**
 * Time. This is the only module that reads the system clocks.
 *
 * - The wall clock is for timestamps written to files and for calendar comparisons.
 * - The monotonic clock is for every elapsed-time decision (timeouts, monitors, `ms` fields).
 *
 * `RATCHET_FAKE_NOW` (an ISO timestamp) sets the wall clock at process start; from then on it advances
 * in real time. It never affects the monotonic clock (DESIGN.md section 4, "Clocks").
 */
import { performance } from 'node:perf_hooks'
import { RatchetError } from './errors.mjs'

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/

/**
 * Milliseconds on the monotonic clock, counted from process start. Fractional; never goes backwards and
 * is unaffected by wall-clock changes and by `RATCHET_FAKE_NOW`.
 * @returns {number}
 */
export function monoNow() {
  return performance.now()
}

/**
 * Number of days in a month of the proleptic Gregorian calendar.
 * @param {number} year
 * @param {number} month 1 to 12
 * @returns {number}
 */
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * Parse the value of `RATCHET_FAKE_NOW`.
 *
 * Accepts `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM[:SS[.fraction]]`, optionally followed by `Z` or a numeric
 * offset (`+02:00`, `+0200`, `+02`). A timestamp without a zone designator is read as UTC, because every
 * timestamp ratchet writes is UTC.
 *
 * @param {string} value
 * @returns {number} milliseconds since the Unix epoch
 * @throws {RatchetError} `E_USAGE_FAKE_NOW` when the value is not a valid ISO timestamp
 */
export function parseFakeNow(value) {
  const fail = () =>
    new RatchetError('E_USAGE_FAKE_NOW', `RATCHET_FAKE_NOW is not an ISO timestamp: ${JSON.stringify(value)}`, { value })
  if (typeof value !== 'string') throw fail()
  const m = ISO_TIMESTAMP.exec(value.trim())
  if (!m) throw fail()
  const [, y, mo, d, h = '00', mi = '00', s = '00', fraction = '', zone = 'Z'] = m
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h)
  const minute = Number(mi)
  const second = Number(s)
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) throw fail()
  if (hour > 23 || minute > 59 || second > 59) throw fail()
  const millis = Number(`${fraction}000`.slice(0, 3))
  let offsetMinutes = 0
  if (zone !== 'Z' && zone !== 'z') {
    const digits = zone.slice(1).replace(':', '')
    const offsetHours = Number(digits.slice(0, 2))
    const offsetMins = digits.length > 2 ? Number(digits.slice(2, 4)) : 0
    if (offsetHours > 23 || offsetMins > 59) throw fail()
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMins)
  }
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, millis)
  const ms = date.getTime() - offsetMinutes * 60_000
  if (!Number.isFinite(ms)) throw fail()
  return ms
}

/**
 * Build the clock object carried as `ctx.clock`.
 *
 * Without `RATCHET_FAKE_NOW` the wall clock is the system clock. With it, the wall clock reads the given
 * instant at process start and advances with the monotonic clock afterwards, so every clock created in
 * one process agrees no matter when it was created.
 *
 * @param {Record<string, string | undefined>} [env] environment to read `RATCHET_FAKE_NOW` from
 * @returns {{ now(): Date, iso(): string, mono(): number }} `now` is the wall clock, `iso` the same
 *   instant as an ISO-8601 UTC string, `mono` monotonic milliseconds
 * @throws {RatchetError} `E_USAGE_FAKE_NOW` when `RATCHET_FAKE_NOW` is set but invalid
 */
export function createClock(env = process.env) {
  const fake = env?.RATCHET_FAKE_NOW
  const hasFake = fake !== undefined && fake !== null && String(fake).trim() !== ''
  const atProcessStart = hasFake ? parseFakeNow(String(fake)) : null
  const now = atProcessStart === null ? () => new Date() : () => new Date(atProcessStart + performance.now())
  return Object.freeze({
    now,
    iso: () => now().toISOString(),
    mono: monoNow,
  })
}

/**
 * A clock that moves only when told to, for hermetic tests of calendar and elapsed-time logic.
 *
 * @param {{ now?: string | number | Date, mono?: number }} [start] initial wall time (default
 *   `2026-01-01T00:00:00.000Z`) and initial monotonic milliseconds (default 0)
 * @returns {{ now(): Date, iso(): string, mono(): number, advance(ms: number): void, setNow(value: string | number | Date): void }}
 *   `advance` moves both clocks forward by `ms`; `setNow` moves only the wall clock
 */
export function createManualClock({ now = '2026-01-01T00:00:00.000Z', mono = 0 } = {}) {
  const toMs = (value) => {
    const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : parseFakeNow(String(value))
    if (!Number.isFinite(ms)) throw new TypeError('createManualClock: invalid wall time')
    return ms
  }
  let wall = toMs(now)
  let elapsed = mono
  return {
    now: () => new Date(wall),
    iso: () => new Date(wall).toISOString(),
    mono: () => elapsed,
    advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new TypeError('advance: ms must be a non-negative number')
      wall += ms
      elapsed += ms
    },
    setNow(value) {
      wall = toMs(value)
    },
  }
}

/**
 * The UTC calendar day of an instant, as `YYYY-MM-DD` (the budget day of section 9.5).
 * @param {Date} date
 * @returns {string}
 */
export function utcDay(date) {
  return date.toISOString().slice(0, 10)
}

/**
 * Wait for a number of milliseconds of real time.
 * @param {number} ms
 * @param {{ signal?: AbortSignal }} [options] when the signal aborts, the wait ends early (it resolves; it
 *   does not reject)
 * @returns {Promise<void>}
 */
export function sleep(ms, { signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, Math.max(0, ms))
    signal?.addEventListener('abort', finish, { once: true })
  })
}
