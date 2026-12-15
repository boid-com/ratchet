/** Words and numbers for the transcript viewer and run lists (UX §5.5). Pure. */
import {
  type AgentEvent,
  type AgentRun,
  KILL_REASON_WORDS,
  type KillReason,
  OUTCOME_WORDS,
  type Outcome,
  RUN_OUTCOME_WORDS,
  RUN_ROLE_WORDS,
  RUNTIME_WORDS,
  SOURCE_KIND_WORDS,
  SOURCE_LIMIT_WORDS,
  type Usage,
} from '@ratchet-ui/shared'
import { formatCost } from '../format/time.ts'
import type { Tone } from '../ui/tone.ts'

const number = new Intl.NumberFormat('en-US')

export function count(value: number): string {
  return number.format(value)
}

/** "84 KB", "1.2 MB": the size of a collapsed block, from its character count. */
export function size(chars: number): string {
  if (chars < 1000) return `${chars} characters`
  if (chars < 1_000_000) return `${(chars / 1000).toFixed(chars < 10_000 ? 1 : 0)} KB`
  return `${(chars / 1_000_000).toFixed(1)} MB`
}

/** "Worker · T0073 try 1", "Manager 24", "Reviewer self-test 2 (defect)". */
export function runTitle(run: AgentRun): string {
  const name = capital(RUN_ROLE_WORDS[run.role])
  if (run.role === 'canary') return `${name} ${run.record ?? ''}${run.variant ? ` (${run.variant})` : ''}`.trim()
  if (run.taskId !== null && run.attempt !== null && run.attempt > 0)
    return `${name} · ${run.taskId} try ${run.attempt}`
  if (run.taskId !== null) return `${name} · ${run.taskId}${run.record !== null ? ` #${run.record}` : ''}`
  return run.record === null ? name : `${name} ${run.record}`
}

/** The outcome of a run in words, with its tone. */
export function outcomeWords(run: AgentRun): { label: string; tone: Tone } {
  if (run.status === 'running') return { label: 'Running', tone: 'run' }
  if (run.killReason !== null) {
    return {
      label: capital(KILL_REASON_WORDS[run.killReason as KillReason] ?? `stopped: ${run.killReason}`),
      tone: 'bad',
    }
  }
  if (run.outcome === null) {
    // No live supervisor runs it and Ratchet recorded no end: it stopped when the supervisor did.
    if (run.status === 'unknown') return { label: 'Not running: stopped without a result', tone: 'warn' }
    return { label: 'Finished', tone: 'mute' }
  }
  if (run.role === 'worker') {
    const words = OUTCOME_WORDS[run.outcome as Outcome] ?? run.outcome
    return { label: capital(words), tone: workerTone(run.outcome) }
  }
  const words = RUN_OUTCOME_WORDS[run.outcome] ?? run.outcome
  const doubtful = ['verify-fail', 'fail', 'failed', 'rejected', 'objection', 'too-large', 'undetermined'].includes(
    run.outcome,
  )
  return { label: capital(words), tone: doubtful ? 'warn' : 'ok' }
}

/**
 * A worker's try, as the Activity page tones it: kept or already done; not a failure of the change (held for
 * the review, stopped from outside, waiting for its test files); or failed.
 */
function workerTone(outcome: string): Tone {
  if (outcome === 'accepted' || outcome === 'satisfied') return 'ok'
  if (outcome === 'verify-held' || outcome === 'aborted' || outcome === 'check-missing') return 'warn'
  return 'bad'
}

/** "DSH · example-local-model" */
export function runtimeWords(run: AgentRun): string {
  return [run.runtime === null ? null : RUNTIME_WORDS[run.runtime], run.model]
    .filter((part) => part !== null)
    .join(' · ')
}

/** AGT-5: where the transcript comes from and what it lacks. */
export function sourceNote(run: AgentRun): string {
  const primary = run.sources.find((source) => source.primary)
  if (primary === undefined) return 'No transcript was kept for this run.'
  const limits = primary.limits.map((limit) => SOURCE_LIMIT_WORDS[limit])
  return `${SOURCE_KIND_WORDS[primary.kind]}${limits.length > 0 ? `: ${limits.join(', ')}` : ''}`
}

/** "2 in · 12,944 cached · 194 out tokens", or null when nothing was reported. */
export function usageLine(usage: Usage): string | null {
  const parts: string[] = []
  if (usage.inputTokens !== null) parts.push(`${count(usage.inputTokens)} in`)
  if (usage.cacheReadTokens !== null) parts.push(`${count(usage.cacheReadTokens)} cached`)
  if (usage.cacheWriteTokens !== null) parts.push(`${count(usage.cacheWriteTokens)} written to cache`)
  if (usage.outputTokens !== null) parts.push(`${count(usage.outputTokens)} out`)
  if (parts.length === 0 && usage.totalTokens !== null) parts.push(`${count(usage.totalTokens)} in total`)
  if (parts.length === 0) return null
  return `${parts.join(' · ')} tokens${usage.usd !== null ? ` · ${formatCost(usage.usd)}` : ''}`
}

/** The total tokens of a run's usage, or null when not reported. */
export function totalTokens(usage: Usage): number | null {
  if (usage.totalTokens !== null) return usage.totalTokens
  const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens]
  return parts.every((part) => part === null) ? null : parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
}

/** When an event happened (its own time, else when this server first saw it), or null. */
export function eventTime(event: AgentEvent): string | null {
  return event.ts ?? event.tsObserved
}

export function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
