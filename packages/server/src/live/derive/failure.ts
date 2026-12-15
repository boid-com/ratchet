/**
 * The failure class of a finished try (ARCHITECTURE §5.3, PRODUCT NOW-9): what kind of thing went wrong, for
 * a person deciding what to do. From the outcome first, refined by the kill reason (an operator's stop or a
 * look at Ratchet's records says more than the outcome it led to).
 */
import type { AttemptSummary, FailureClass, KillReason, Outcome } from '@ratchet-ui/shared'

const BY_OUTCOME: Readonly<Partial<Record<Outcome, FailureClass>>> = {
  // The change was wrong: it failed its check, the review, or changed nothing useful.
  'gate-fail': 'product',
  'verify-fail': 'product',
  'no-change': 'product',
  'not-improved': 'product',
  // The task's check or its definition is the problem.
  'contract-conflict': 'check',
  'blocked-report': 'check',
  // Its check needs test files that are not in the finished work yet (FLOW.md F15).
  'check-missing': 'check',
  // The change went out of bounds.
  'scope-violation': 'scope-size',
  'too-large': 'scope-size',
  trespass: 'scope-size',
  // It changed the protected files it is judged by.
  'tamper-reject': 'scope-size',
  // Something around the change failed.
  infra: 'environment',
  crashed: 'environment',
  'integration-conflict': 'environment',
  // A person paused or stopped it.
  aborted: 'operator',
}

/** A try the supervisor killed is classed by why it killed it, whatever outcome that led to. */
const BY_KILL: Readonly<Partial<Record<KillReason, FailureClass>>> = {
  // The agent's run stopped working: it repeated itself, went quiet or stopped making progress.
  loop: 'environment',
  'error-loop': 'environment',
  stall: 'environment',
  silence: 'environment',
  // The work did not fit in the time a try has.
  timeout: 'scope-size',
  trespass: 'scope-size',
  // Work was stopped by a person (the supervisor's own halts are told apart by the caller).
  halt: 'operator',
}

/**
 * The class of a finished try that did not succeed; null for a success, a running try or an unknown outcome.
 * `supervisorHalt`: the try was stopped by a halt the supervisor gave itself (a crash loop, an integrity
 * problem), which is about the machine, not a person's choice.
 */
export function failureClass(
  attempt: Pick<AttemptSummary, 'outcome' | 'killReason'>,
  supervisorHalt = false,
): FailureClass | null {
  if (attempt.outcome === null) return null
  if (attempt.killReason === 'halt' && supervisorHalt) return 'environment'
  const killed = attempt.killReason === null ? undefined : BY_KILL[attempt.killReason]
  return killed ?? BY_OUTCOME[attempt.outcome] ?? null
}
