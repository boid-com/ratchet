/**
 * "Last 24 hours" on Now (UX §5.2): the tries that ended in each hour, by how they ended, from the
 * server's history (`GET /api/projects/:p/series`, lane F). Pure.
 */
import type { Series } from '@ratchet-ui/shared'

const HOUR = 3_600_000

/** Tries Ratchet kept; tries that ended because something outside the change stopped them; the rest. */
const KEPT = new Set(['accepted', 'satisfied'])
const STOPPED = new Set(['aborted', 'infra', 'crashed'])

export interface HourBar {
  /** Start of the hour, epoch ms. */
  readonly at: number
  readonly kept: number
  readonly notKept: number
  readonly stopped: number
  /** False for an hour before the server's history starts: nothing is known about it (not "no tries"). */
  readonly known: boolean
}

/**
 * The 24 hours ending with the current one, oldest first; an hour the series does not list is empty, and an
 * hour that ended before the history starts (`coveredFrom`) is unknown.
 */
export function hourBars(series: Pick<Series, 'hours' | 'coveredFrom'>, now: number): HourBar[] {
  const covered = series.coveredFrom === null ? Number.POSITIVE_INFINITY : Date.parse(series.coveredFrom)
  const byHour = new Map<number, Record<string, number>>()
  for (const hour of series.hours) byHour.set(Math.floor(Date.parse(hour.hour) / HOUR) * HOUR, hour.tries)
  const current = Math.floor(now / HOUR) * HOUR
  return Array.from({ length: 24 }, (_, i) => {
    const at = current - (23 - i) * HOUR
    let kept = 0
    let notKept = 0
    let stopped = 0
    for (const [outcome, count] of Object.entries(byHour.get(at) ?? {})) {
      if (KEPT.has(outcome)) kept += count
      else if (STOPPED.has(outcome)) stopped += count
      else notKept += count
    }
    return { at, kept, notKept, stopped, known: at + HOUR > covered }
  })
}

/** The day in one sentence, for the chart's accessible name and its caption. */
export function daySummary(bars: readonly HourBar[]): string {
  const unknown = bars.filter((bar) => !bar.known).length
  const watched = 24 - unknown
  const window =
    unknown === 0
      ? 'in the last 24 hours'
      : watched === 1
        ? 'in the one hour this server has watched'
        : `in the ${watched} hours this server has watched`
  const kept = bars.reduce((sum, bar) => sum + bar.kept, 0)
  const notKept = bars.reduce((sum, bar) => sum + bar.notKept, 0)
  const stopped = bars.reduce((sum, bar) => sum + bar.stopped, 0)
  const total = kept + notKept + stopped
  if (unknown === 24) return 'This server has not watched this project in the last 24 hours.'
  if (total === 0) return `No try ended ${window}.`
  const parts = [`${kept} kept`, `${notKept} not kept`, ...(stopped > 0 ? [`${stopped} interrupted`] : [])]
  return `${total} ${total === 1 ? 'try' : 'tries'} ended ${window}: ${parts.join(', ')}.`
}
