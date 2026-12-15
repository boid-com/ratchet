/**
 * The settings fields of a project (SET-1; research 04 F12, F27). Pure: the redacted `config.json`, the
 * journal events the live index holds and the time now in; fields out.
 *
 * - The value is what `config.json` holds (what the next cycle uses), else Ratchet's default.
 * - The last change is the newest `human.action config` naming the key, or a whole-file `config set --file`.
 * - A change is pending until a cycle starts after it: a cycle freezes its configuration when it starts
 *   (research 02 §4.1), so the one running keeps the old value.
 * - Time limits carry what was observed against them: the worker's time on each finished try for
 *   `limits.attemptSeconds`, the length of each cycle that started work for `tick.maxSeconds`.
 */
import {
  type CapabilityName,
  CONFIG_KEYS,
  type ConfigKey,
  type JournalEvent,
  type LimitDistribution,
  type OtherLimit,
  READONLY_LIMITS,
  type ReadonlyLimit,
  SETTING_SPECS,
  type SettingChange,
  type SettingField,
} from '@ratchet-ui/shared'
import type { ConfigFacts } from '../ratchet/read/config.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The value at a dotted path, or undefined. */
export function valueAt(config: unknown, key: string): unknown {
  let at: unknown = config
  for (const part of key.split('.')) {
    if (!isRecord(at)) return undefined
    at = at[part]
  }
  return at
}

/** The newest change of each key, from the journal (oldest first in, newest wins). */
export function lastChanges(events: readonly JournalEvent[]): Map<ConfigKey | '*', SettingChange> {
  const changes = new Map<ConfigKey | '*', SettingChange>()
  for (const event of events) {
    if (event.type !== 'human.action' || event.action !== 'config') continue
    const change: SettingChange = {
      at: event.ts,
      by: typeof event.by === 'string' && event.by !== '' ? event.by : null,
      journalSeq: event.seq,
      fromFile: event.file === true,
    }
    if (event.file === true) changes.set('*', change)
    else if (typeof event.key === 'string' && (CONFIG_KEYS as readonly string[]).includes(event.key))
      changes.set(event.key as ConfigKey, change)
  }
  return changes
}

/** The `seq` of the newest cycle start, or null when the journal holds none. */
export function lastCycleStart(events: readonly JournalEvent[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]?.type === 'tick.start') return events[i]?.seq ?? null
  return null
}

/** Durations in seconds of the events of one type that carry `ms`. */
function durations(events: readonly JournalEvent[], type: string): number[] {
  return events
    .filter((event) => event.type === type && typeof event.ms === 'number' && event.ms >= 0)
    .map((event) => (event.ms as number) / 1000)
}

/** Durations in seconds of the worker's time on each finished try (`attempt.end` `ms`). */
export function tryDurations(events: readonly JournalEvent[]): number[] {
  return durations(events, 'attempt.end')
}

/** Durations in seconds of each independent review (`verify.result` `ms`). */
export function reviewDurations(events: readonly JournalEvent[]): number[] {
  return durations(events, 'verify.result')
}

/** Durations in seconds of the cycles that started at least one try (`tick.start` → `tick.end`). */
export function cycleDurations(events: readonly JournalEvent[]): number[] {
  const started = new Map<number, number>()
  const out: number[] = []
  for (const event of events) {
    if (typeof event.tick !== 'number') continue
    if (event.type === 'tick.start') started.set(event.tick, Date.parse(event.ts))
    else if (event.type === 'tick.end') {
      const start = started.get(event.tick)
      const end = Date.parse(event.ts)
      if (start !== undefined && Number.isFinite(start) && Number.isFinite(end) && Number(event.attempts) > 0)
        out.push((end - start) / 1000)
    }
  }
  return out
}

/** The value below which a share `q` of the sorted values lie (nearest rank). */
function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0
}

const BUCKETS = 12

/**
 * What was observed against a limit: count, median, 90th percentile, longest, how many reached the limit,
 * and a histogram of `BUCKETS` equal buckets from 0 to the larger of the limit and the longest.
 */
export function distribution(
  what: LimitDistribution['what'],
  values: readonly number[],
  limit: number,
): LimitDistribution | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const max = sorted.at(-1) ?? 0
  const top = Math.max(limit, max) || 1
  const width = top / BUCKETS
  const edges = Array.from({ length: BUCKETS + 1 }, (_, i) => Math.round(i * width * 10) / 10)
  const counts = new Array<number>(BUCKETS).fill(0)
  for (const value of sorted) {
    const at = Math.min(BUCKETS - 1, Math.floor(value / width))
    counts[at] = (counts[at] ?? 0) + 1
  }
  return {
    what,
    count: sorted.length,
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max,
    atLimit: sorted.filter((value) => value >= limit).length,
    edges,
    counts,
  }
}

/** Every editable setting of a project, in page order. */
/**
 * @param missing the capability an option needs that the release running the cycles is known to lack, or null
 */
export function settingFields(
  config: unknown,
  events: readonly JournalEvent[],
  missing: (capability: CapabilityName) => CapabilityName | null = () => null,
): SettingField[] {
  const changes = lastChanges(events)
  const cycle = lastCycleStart(events)
  const whole = changes.get('*') ?? null
  return (Object.keys(SETTING_SPECS) as ConfigKey[]).map((key) => {
    const raw = valueAt(config, key)
    const value = raw === undefined ? SETTING_SPECS[key].fallback : raw
    const own = changes.get(key) ?? null
    const lastChange = own !== null && (whole === null || own.journalSeq > whole.journalSeq) ? own : whole
    const pending = lastChange !== null && (cycle === null || cycle < lastChange.journalSeq)
    let observed: LimitDistribution | null = null
    if (key === 'limits.attemptSeconds' && typeof value === 'number')
      observed = distribution('try', tryDurations(events), value)
    if (key === 'tick.maxSeconds' && typeof value === 'number')
      observed = distribution('cycle', cycleDurations(events), value)
    const capability = SETTING_SPECS[key].capability
    return {
      key,
      value,
      isDefault: raw === undefined,
      lastChange,
      pending,
      observed,
      missing: capability === undefined ? null : missing(capability),
    }
  })
}

/** The limits shown but not changed here (F27), with what was observed where the journal says. */
/** The run monitor's kill reason (`attempt.kill`) for each of its limits shown here. */
const MONITOR_REASONS: Partial<Record<ReadonlyLimit, string>> = {
  'monitor.stallSeconds': 'stall',
  'monitor.silenceSeconds': 'silence',
}

/**
 * The runs of the full suite this server timed (Ratchet records no length for a baseline or batched run):
 * their durations in seconds and when its timing began; null when it keeps no history of the project.
 */
export interface SuiteTimes {
  seconds: readonly number[]
  since: string
}

export function otherLimits(
  facts: ConfigFacts,
  events: readonly JournalEvent[],
  suite: SuiteTimes | null = null,
): OtherLimit[] {
  const seconds: Record<ReadonlyLimit, number> = {
    'verification.timeoutSec': facts.verification.timeoutSec,
    'project.regression.timeoutSec': facts.project.regression.timeoutSec,
    'monitor.stallSeconds': facts.monitor.stallSeconds,
    'monitor.silenceSeconds': facts.monitor.silenceSeconds,
  }
  return READONLY_LIMITS.map((key) => {
    const reason = MONITOR_REASONS[key]
    const isSuite = key === 'project.regression.timeoutSec'
    let observed: LimitDistribution | null = null
    if (key === 'verification.timeoutSec') observed = distribution('review', reviewDurations(events), seconds[key])
    if (isSuite && suite !== null) observed = distribution('suite', suite.seconds, seconds[key])
    return {
      key,
      seconds: seconds[key],
      observed,
      stopped: reason === undefined ? null : stopsFor(events, reason),
      timedSince: isSuite ? (suite?.since ?? null) : null,
    }
  })
}

/** The tries the run monitor stopped for `reason`, with the newest. */
export function stopsFor(
  events: readonly JournalEvent[],
  reason: string,
): { count: number; last: { taskId: string; attempt: number; at: string } | null } {
  let count = 0
  let last: { taskId: string; attempt: number; at: string } | null = null
  for (const event of events) {
    if (event.type !== 'attempt.kill' || event.reason !== reason) continue
    count += 1
    if (typeof event.taskId === 'string' && typeof event.attempt === 'number')
      last = { taskId: event.taskId, attempt: event.attempt, at: event.ts }
  }
  return { count, last }
}

/**
 * Where the journal this page counts from starts, when it is not the whole journal (Ratchet numbers entries
 * from 1; the live index keeps only the newest ones): the time of the oldest entry held, else null.
 */
export function journalFrom(events: readonly JournalEvent[], firstSeq: number | null): string | null {
  return firstSeq !== null && firstSeq > 1 ? (events[0]?.ts ?? null) : null
}
