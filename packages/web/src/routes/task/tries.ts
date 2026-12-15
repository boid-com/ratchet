/** Words for a task's tries (TSK-2, UX §5.4: "Try 3 · local · 9 min · 41 tool calls · …"). Pure. */
import {
  ACTIVITY_WORDS,
  type ActivityKind,
  type AgentRun,
  type Attempt,
  FAILURE_CLASS_WORDS,
  KILL_REASON_WORDS,
  type KillReason,
  OUTCOME_WORDS,
  type Outcome,
} from '@ratchet-ui/shared'
import { formatDuration } from '../../lib/format/time.ts'
import { capital, count } from '../../lib/transcript/format.ts'
import type { Tone } from '../../lib/ui/tone.ts'

export interface TryWords {
  title: string
  /** Runner, duration, tool calls: whatever is known. */
  facts: string[]
  outcome: string
  tone: Tone
  failureClass: string | null
}

/**
 * Ratchet lists the try as running but no live supervisor runs its worker: it is not working (the
 * supervisor stopped answering). The try is live only while its worker runs, or before it has started.
 */
export function tryStalled(attempt: Attempt, worker: AgentRun | null): boolean {
  // `unknown`: no live supervisor runs the worker or names the try (a finished worker of a try being
  // checked or reviewed is `finished`).
  return attempt.running && worker?.status === 'unknown'
}

export function tryLive(attempt: Attempt, worker: AgentRun | null): boolean {
  return attempt.running && !tryStalled(attempt, worker)
}

export function tryWords(attempt: Attempt, worker: AgentRun | null, now: number): TryWords {
  const facts: string[] = []
  const runner = attempt.runner ?? worker?.runner ?? null
  if (runner !== null) facts.push(runner)
  if (tryStalled(attempt, worker)) {
    // How long a try nobody runs any more took is not known: say when it started (lane Q, round 6).
    const started = attempt.startedAt ?? worker?.startedAt ?? null
    const ago = started === null ? null : spanMs(started, null, now)
    if (ago !== null) facts.push(`started ${formatDuration(ago)} ago`)
  } else {
    const ms =
      attempt.ms ??
      (attempt.running || attempt.endedAt !== null
        ? spanMs(attempt.startedAt, attempt.running ? null : attempt.endedAt, now)
        : null)
    if (ms !== null) facts.push(formatDuration(ms, { seconds: ms < 10 * 60_000 }))
  }
  const calls = attempt.toolCalls ?? worker?.usage.toolCalls ?? null
  if (calls !== null) facts.push(`${count(calls)} tool ${calls === 1 ? 'call' : 'calls'}`)
  if (tryStalled(attempt, worker)) {
    return {
      title: `Try ${attempt.n}`,
      facts,
      outcome: 'Not running: the supervisor stopped answering',
      tone: 'warn',
      failureClass: null,
    }
  }
  if (attempt.running) {
    const step = attempt.step === null ? 'working' : ACTIVITY_WORDS[attempt.step as ActivityKind]
    return { title: `Try ${attempt.n}`, facts, outcome: capital(step ?? 'working'), tone: 'run', failureClass: null }
  }
  const outcome =
    attempt.outcome === null ? 'Ended' : capital(OUTCOME_WORDS[attempt.outcome as Outcome] ?? attempt.outcome)
  const killed =
    attempt.killReason !== null && attempt.killReason !== 'unknown'
      ? ` — ${KILL_REASON_WORDS[attempt.killReason as KillReason] ?? attempt.killReason}`
      : ''
  return {
    title: `Try ${attempt.n}`,
    facts,
    outcome: `${outcome}${killed}`,
    tone:
      attempt.outcome === 'accepted' || attempt.outcome === 'satisfied'
        ? 'ok'
        : attempt.outcome === 'verify-held'
          ? 'wait'
          : 'bad',
    failureClass: attempt.failureClass === null ? null : FAILURE_CLASS_WORDS[attempt.failureClass],
  }
}

function spanMs(from: string | null, to: string | null, now: number): number | null {
  if (from === null) return null
  const start = Date.parse(from)
  const end = to === null ? now : Date.parse(to)
  return Number.isNaN(start) || Number.isNaN(end) ? null : Math.max(0, end - start)
}

/** The try a page opens on: the one asked for, else the running one, else the newest. */
export function selectedTry(attempts: readonly Attempt[], asked: number | null): Attempt | null {
  if (asked !== null) {
    const match = attempts.find((attempt) => attempt.n === asked)
    if (match !== undefined) return match
  }
  return attempts.find((attempt) => attempt.running) ?? attempts.at(-1) ?? null
}
