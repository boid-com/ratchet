/**
 * Usage figures in words (lane F, C8): a sum, "not reported" when no run reported it, and how many runs a
 * sum covers when only some did. Pure.
 */
import type { UsageFigure, UsageTotals } from '@ratchet-ui/shared'
import { formatCost } from '../format/time.ts'

const number = new Intl.NumberFormat('en-US')

export interface FigureWords {
  text: string
  /** Shown beside a sum that covers only some of the runs: "3 of 5 runs". */
  coverage: string | null
  reported: boolean
}

export function figureWords(totals: UsageTotals, figure: UsageFigure): FigureWords {
  const sum = totals.sums[figure]
  if (sum === null) return { text: 'not reported', coverage: null, reported: false }
  const text =
    figure === 'usd'
      ? `${sum < 10 ? formatCost(sum) : `$${sum.toFixed(0)}`}${totals.usdEstimated ? ' (estimated)' : ''}`
      : number.format(Math.round(sum))
  const by = totals.reportedBy[figure]
  return { text, coverage: by < totals.runs ? `${by} of ${totals.runs} runs` : null, reported: true }
}

/** The viewer's own day of a moment (`2026-11-19`), for grouping runs by day. */
export function localDay(iso: string): string {
  const at = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

/** A day key in words: "Wed 19 Nov"; any other key as it is. */
export function dayWords(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (match === null) return day
  const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return at.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
}
