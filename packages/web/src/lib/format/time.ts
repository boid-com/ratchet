/**
 * Times and durations in words (PRODUCT §4: local time zone, relative with the absolute time and zone on
 * hover, durations computed by code). Pure functions; the caller passes `now`, and tests pass `timeZone`
 * and `locale` so they do not depend on the machine.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Epoch milliseconds of an ISO string or a number; null when it is not a valid time. */
export function timeOf(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export interface DurationOptions {
  /** Show seconds below one minute ("45 s") instead of "under a minute"; and "12 min 5 s" below 10 min. */
  seconds?: boolean
}

/** A length of time in words: "under a minute", "45 s", "12 min", "1 h 5 min", "2 d 3 h". */
export function formatDuration(ms: number, options: DurationOptions = {}): string {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  if (value < MINUTE) {
    if (!options.seconds) return 'under a minute'
    return `${Math.floor(value / 1000)} s`
  }
  if (value < HOUR) {
    const minutes = Math.floor(value / MINUTE)
    const seconds = Math.floor((value % MINUTE) / 1000)
    if (options.seconds && minutes < 10 && seconds > 0) return `${minutes} min ${seconds} s`
    return `${minutes} min`
  }
  if (value < 2 * DAY) {
    const hours = Math.floor(value / HOUR)
    const minutes = Math.floor((value % HOUR) / MINUTE)
    return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`
  }
  const days = Math.floor(value / DAY)
  const hours = Math.floor((value % DAY) / HOUR)
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`
}

/** How long ago, in words: "just now", "under a minute ago", "12 min ago", "3 h ago", "2 d ago". */
export function formatAgo(then: number, now: number): string {
  const delta = now - then
  if (delta < -MINUTE) return `in ${formatDuration(-delta)}`
  if (delta < 10_000) return 'just now'
  if (delta < MINUTE) return 'under a minute ago'
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} min ago`
  if (delta < DAY) return `${Math.floor(delta / HOUR)} h ago`
  return `${Math.floor(delta / DAY)} d ago`
}

export interface ZoneOptions {
  timeZone?: string
  locale?: string
}

/** Local clock time, "14:05". */
export function formatClock(ms: number, { timeZone, locale }: ZoneOptions = {}): string {
  return new Intl.DateTimeFormat(locale ?? 'en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(timeZone ? { timeZone } : {}),
  }).format(ms)
}

/** The full local time with its zone, for hover text: "Wed 19 Nov 2026, 14:05:12 GMT+7". */
export function formatAbsolute(ms: number, { timeZone, locale }: ZoneOptions = {}): string {
  return new Intl.DateTimeFormat(locale ?? 'en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(ms)
}

/** A count with its noun: "1 try", "3 tries". */
export function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`
}

/** The calendar day of a time in a zone, as `YYYY-MM-DD`, to tell today from other days. */
function dayOf(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(ms)
}

/**
 * A clock time that says its day when it is not today (PRODUCT §7.9): "14:05", "yesterday 23:53",
 * "16 Nov 23:53". The full time with its zone goes on hover (`formatAbsolute`).
 */
export function formatWhen(ms: number, now: number, options: ZoneOptions = {}): string {
  const clock = formatClock(ms, options)
  const day = dayOf(ms, options.timeZone)
  if (day === dayOf(now, options.timeZone)) return clock
  if (day === dayOf(now - 86_400_000, options.timeZone)) return `yesterday ${clock}`
  const date = new Intl.DateTimeFormat(options.locale ?? 'en-GB', {
    day: 'numeric',
    month: 'short',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(ms)
  return `${date} ${clock}`
}

/** A positive amount that rounds to no cents: said as "under $0.01", never "$0.00" (F-FU2 item 5). */
const UNDER_A_CENT = 'under $0.01'
const underACent = (usd: number) => usd > 0 && usd < 0.005

/** Dollars as people write them: "$150", "$2.50", "$109.82"; a fraction of a cent "under $0.01". */
export function formatDollars(value: number): string {
  if (underACent(value)) return UNDER_A_CENT
  return Number.isInteger(value) ? `$${value.toLocaleString('en-US')}` : `$${value.toFixed(2)}`
}

/** A cost to the cent: "$0.42", "$12.30"; a fraction of a cent "under $0.01". */
export function formatCost(usd: number): string {
  return underACent(usd) ? UNDER_A_CENT : `$${usd.toFixed(2)}`
}

/** An estimate: "about $3.50"; a fraction of a cent "under $0.01" (no "about"). */
export function aboutCost(usd: number): string {
  return underACent(usd) ? UNDER_A_CENT : `about $${usd.toFixed(2)}`
}
