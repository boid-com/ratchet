/**
 * The records a try's Result tab reads (TSK-4), read leniently from their JSON: the worker's report, the
 * gate receipt, the reviewer's verdict and the coach's advice; and, where no report was filed, the worker's
 * last message. Pure; unknown shapes give nulls.
 */
import type { AgentEvent } from '@ratchet-ui/shared'
import { num, str, strings } from '../../lib/format/journal-fields.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export interface Report {
  status: string | null
  summary: string | null
  verification: string[]
  blocker: string | null
  request: string | null
}

export function readReport(raw: unknown): Report | null {
  if (!isRecord(raw)) return null
  return {
    status: str(raw.status),
    summary: str(raw.summary),
    verification: strings(raw.verification),
    blocker: str(raw.blocker),
    request: str(raw.request),
  }
}

export interface CheckRun {
  id: string
  state: string | null
  exitCode: number | null
  ms: number | null
  cmd: string | null
  origin: string | null
}

export interface Gate {
  result: string | null
  check: CheckRun | null
  extraChecks: CheckRun[]
  changed: { files: number | null; lines: number | null } | null
  tamper: string[]
  strays: string[]
  /** Why it did not pass, in Ratchet's own words ("…1606 added plus deleted lines (limit 1600)."). */
  detail: string | null
}

function checkRun(raw: unknown, id: string): CheckRun | null {
  if (!isRecord(raw)) return null
  return {
    id: str(raw.id) ?? id,
    state: str(raw.state),
    exitCode: num(raw.exitCode),
    ms: num(raw.ms),
    cmd: str(raw.cmd),
    origin: str(raw.origin),
  }
}

export function readGate(raw: unknown): Gate | null {
  if (!isRecord(raw)) return null
  const changed = isRecord(raw.changed) ? { files: num(raw.changed.files), lines: num(raw.changed.lines) } : null
  return {
    result: str(raw.result),
    check: checkRun(raw.check, 'check'),
    extraChecks: (Array.isArray(raw.extraChecks) ? raw.extraChecks : [])
      .map((entry, index) => checkRun(entry, `extra-${index + 1}`))
      .filter((entry): entry is CheckRun => entry !== null),
    changed,
    tamper: strings(raw.tamper),
    strays: strings(raw.strays),
    detail: detailOf(str(raw.detail), str(raw.result)),
  }
}

/** Ratchet's sentence without the result code it starts with ("too-large: the change touches …"). */
function detailOf(detail: string | null, result: string | null): string | null {
  if (detail === null) return null
  const text = result !== null && detail.startsWith(`${result}: `) ? detail.slice(result.length + 2) : detail
  return text === '' ? null : `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

export interface Counterexample {
  title: string | null
  /** The 0-based index of the acceptance statement it violates, or null. */
  acceptance: number | null
  classification: string | null
  violations: string[]
  /** The evidence file with the supervisor's own re-run output. */
  output: string | null
  checkId: string | null
}

export interface Verdict {
  decision: string | null
  counterexamples: Counterexample[]
  ambiguities: string[]
  /** Checks this review added to the task (`V1`, …). */
  extraChecks: string[]
}

export function readVerdict(raw: unknown): Verdict | null {
  if (!isRecord(raw)) return null
  const counterexamples = (Array.isArray(raw.counterexamples) ? raw.counterexamples : [])
    .filter(isRecord)
    .map((entry) => ({
      title: str(entry.title),
      acceptance: num(entry.acceptance),
      classification: str(entry.classification),
      violations: strings(entry.violations),
      output: str(entry.output),
      checkId: str(entry.checkId),
    }))
  return {
    decision: str(raw.decision) ?? str(raw.verdict),
    counterexamples,
    ambiguities: strings(raw.ambiguities),
    extraChecks: strings(raw.extraChecks),
  }
}

export interface Coaching {
  diagnosis: string | null
  approach: string | null
  files: string[]
  startFrom: string | null
}

export function readCoaching(raw: unknown): Coaching | null {
  if (!isRecord(raw)) return null
  return {
    diagnosis: str(raw.diagnosis),
    approach: str(raw.approach),
    files: strings(raw.files),
    startFrom: str(raw.startFrom),
  }
}

/**
 * The worker's last message in its transcript: the final text its runtime reported, else the last message
 * it wrote. A worker that files no report (one that declines guidance, say) gives its reason there.
 */
export function lastMessage(events: readonly AgentEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as AgentEvent
    if (event.kind === 'run.end' && str(event.finalText?.trim()) !== null) return (event.finalText as string).trim()
    if (event.kind === 'message' && event.role === 'assistant' && str(event.text.trim()) !== null)
      return event.text.trim()
  }
  return null
}
