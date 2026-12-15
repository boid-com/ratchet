/**
 * `sizing.mjs` workBudget, the tool-call half: about how many tool calls a try of a runner can make within
 * the attempt time limit, as `ratchet watch` shows it beside a running try ("N tool calls of about B",
 * PRODUCT NOW-4). Measured from the runner's recent finished tries when there are enough, else the
 * configured `sizing.budget.toolCalls`, else unknown.
 */
import type { JournalEvent } from '@ratchet-ui/shared'
import type { ConfigFacts } from '../../ratchet/read/config.ts'

/** A try shorter than this says little about a runner's pace (`MIN_SAMPLE_MS`). */
const MIN_SAMPLE_MS = 5 * 60 * 1000
const MIN_SAMPLES = 3

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
}

/** `events`: the retained journal's `attempt.end` events (others are ignored), oldest first. */
export function toolCallBudget(events: readonly JournalEvent[], runner: string, facts: ConfigFacts): number | null {
  const samples = events
    .filter(
      (event) =>
        event.type === 'attempt.end' &&
        event.runner === runner &&
        typeof event.ms === 'number' &&
        Number.isFinite(event.ms) &&
        event.ms >= MIN_SAMPLE_MS,
    )
    .slice(-facts.sizing.sample)
  if (samples.length < MIN_SAMPLES) return facts.sizing.budget.toolCalls
  const rate = median(
    samples.map((event) => {
      const calls = typeof event.toolCalls === 'number' && Number.isFinite(event.toolCalls) ? event.toolCalls : 0
      return calls / (event.ms as number)
    }),
  )
  if (rate === null || rate === 0) return facts.sizing.budget.toolCalls
  return Math.max(1, Math.round(rate * facts.limits.attemptSeconds * 1000))
}
