/** How settings and what was observed against them read (SET-1, F27). */
import type { ConfigKey, LimitDistribution, SettingKind, SettingsView } from '@ratchet-ui/shared'
import { formatDuration } from '../../lib/format/time.ts'

const count = (value: number) => value.toLocaleString('en')

/** A setting's value in words: "45 min", "3", "US$20", "on", the runner names. */
export function valueWords(kind: SettingKind, value: unknown): string {
  switch (kind) {
    case 'seconds':
      return typeof value === 'number' ? formatDuration(value * 1000, { seconds: true }) : String(value)
    case 'minutes':
      return typeof value === 'number' ? formatDuration(value * 60_000) : String(value)
    case 'usd':
      return typeof value === 'number'
        ? `US$${value.toLocaleString('en', { maximumFractionDigits: 2 })}`
        : String(value)
    case 'switch':
      return value === true ? 'on' : 'off'
    case 'runner':
      return typeof value === 'string' ? value : 'none'
    case 'runners':
      return Array.isArray(value) && value.length > 0 ? value.join(', then ') : 'none'
    default:
      return typeof value === 'number' ? count(value) : String(value)
  }
}

/** The unit beside a number field. */
export const UNIT_WORDS: Partial<Record<SettingKind, string>> = {
  seconds: 'seconds',
  minutes: 'minutes',
  usd: 'US dollars',
}

/** One sentence about what was observed against a limit. */
export function distributionWords(d: LimitDistribution): string {
  const nouns = {
    try: ['try', 'tries'],
    cycle: ['working cycle', 'working cycles'],
    review: ['review', 'reviews'],
    suite: ['run of the full suite', 'runs of the full suite'],
  }
  const noun = nouns[d.what][d.count === 1 ? 0 : 1]
  // `formatDuration` cuts to the unit it shows; a bound ("under …") is rounded up to it so it holds (1.6 s is
  // "under 2 s", never "under 1 s"), the longest to the nearest.
  const unit = (seconds: number) => (seconds < 600 ? 1 : seconds < 2 * 86_400 ? 60 : 3600)
  const shown = (seconds: number, round: (x: number) => number) =>
    formatDuration(round(seconds / unit(seconds)) * unit(seconds) * 1000, { seconds: true })
  const under = (seconds: number) => shown(seconds, Math.ceil)
  /** The longest to the nearest unit; one that rounds to nothing is "under 1 s", never "0 s". */
  const longest = (seconds: number) => (Math.round(seconds) < 1 ? 'under 1 s' : shown(seconds, Math.round))
  const reached =
    d.atLimit === 0
      ? 'none reached the limit'
      : d.atLimit === 1
        ? '1 reached the limit'
        : `${count(d.atLimit)} reached the limit`
  return `${count(d.count)} ${noun}: half took under ${under(d.p50)}, 9 in 10 under ${under(d.p90)}, the longest ${longest(d.max)}; ${reached}.`
}

/** A size on disk as people say it: "under 1 KB", "640 KB", "12.4 MB", "1.2 GB" (1 KB = 1,024 bytes). */
export function sizeWords(bytes: number): string {
  const KB = 1024
  if (bytes < KB) return 'under 1 KB'
  if (bytes < KB * KB) return `${Math.round(bytes / KB).toLocaleString('en')} KB`
  if (bytes < KB * KB * KB) return `${(bytes / (KB * KB)).toFixed(1)} MB`
  return `${(bytes / (KB * KB * KB)).toFixed(1)} GB`
}

/** Ratchet's budget day (a UTC date, `YYYY-MM-DD`) as the product writes a day: "19 Nov"; other text as it is. */
export function budgetDay(day: string): string {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN
  if (!Number.isFinite(ms)) return day
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(ms)
}

/** What the cloud model budget used on Ratchet's budget day, beside its limit (SET-1); null for other keys. */
export function budgetUsed(today: SettingsView['budgetToday'], key: ConfigKey): string | null {
  if (today === null) return null
  const when = today.day === null ? 'so far today' : `so far on ${budgetDay(today.day)} (Ratchet’s budget day, in UTC)`
  if (key === 'budget.frontier.maxCallsPerDay')
    return `Used ${when}: ${count(today.calls)} ${today.calls === 1 ? 'call' : 'calls'}`
  if (key === 'budget.frontier.maxUsdPerDay') return `Used ${when}: ${valueWords('usd', today.usd)}`
  return null
}
