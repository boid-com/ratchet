/** Plain language for worker activity and attempt outcomes. */
import type { ActivityKind, KillReason, Outcome } from './entities/core.ts'

/** What an activity is, in plain words (`serve.mjs` ACTIVITY_WORDS). */
export const ACTIVITY_WORDS: Readonly<Record<ActivityKind, string>> = {
  worker: 'writing code',
  setup: 'preparing a fresh copy of the project',
  check: "running the task's own check",
  regression: 'running the full test suite',
  verify: 'being reviewed independently',
  integrate: 'adding the change to the branch with finished work',
  baseline: 'checking that the current version passes its tests',
  audit: 'reviewing the whole project',
  plan: 'planning the next tasks',
  split: 'splitting a task that was too big',
  sizing: 'estimating how big a task is',
  canary: 'testing that the reviewer catches a planted mistake',
  'goal-check': 'checking whether the goal is met',
  manager: 'checking requirements and resolving coordination blockers',
  coach: 'working out why the last try failed and what to do next',
  unknown: 'busy',
}

/** Which role an activity belongs to, in the interface's words (PRODUCT §4). */
export const ACTIVITY_ROLE_WORDS: Readonly<Record<ActivityKind, string>> = {
  worker: 'worker',
  setup: 'setup',
  check: 'check',
  regression: 'full test suite',
  verify: 'reviewer',
  integrate: 'finishing',
  baseline: 'test suite',
  audit: 'auditor',
  plan: 'planner',
  split: 'planner',
  sizing: 'planner',
  canary: 'reviewer self-test',
  'goal-check': 'goal check',
  manager: 'manager',
  coach: 'coach',
  unknown: 'step',
}

/** How a try ended, by outcome (`progress.mjs` OUTCOME_WORDS and `plainReason`). */
export const OUTCOME_WORDS: Readonly<Record<Outcome, string>> = {
  accepted: 'done: it passed every check and was kept',
  satisfied: "already done: the task's check passed before any change",
  'contract-conflict': 'could not start: its test files clash with the current version',
  'no-change': 'the worker made no change',
  'gate-fail': "the change did not pass the task's test, or it broke an existing test",
  'tamper-reject': 'thrown away: it changed the tests it is judged by',
  'scope-violation': 'the change touched files the task was not allowed to change',
  'too-large': 'the change was far larger than the task allows',
  'not-improved': 'no measurable improvement',
  'verify-fail': 'an independent review found a case the change gets wrong',
  'verify-held': 'passed its check; waiting for the independent review',
  'integration-conflict': 'passed, but clashed with work finished in the meantime',
  'blocked-report': 'the worker reported it cannot proceed and asked a question',
  infra: 'a problem in the test setup or the machine, not in the change',
  aborted: 'interrupted (paused, stopped or cancelled)',
  crashed: 'interrupted by a crash',
  trespass: "stopped: it went looking at ratchet's own records",
  'check-missing': 'could not start: the test files its check needs are not in the finished work yet',
  unknown: 'ended in a way this interface does not know',
}

/** Why a run monitor stopped a runner (`progress.mjs` outcomeWords, plainReason). */
export const KILL_REASON_WORDS: Readonly<Record<KillReason, string>> = {
  loop: 'the worker got stuck repeating the same step',
  'error-loop': 'the worker got stuck repeating the same step',
  stall: 'the worker ran out of time before finishing',
  timeout: 'the worker ran out of time before finishing',
  silence: 'the worker went silent and was stopped',
  halt: 'stopped when all work was stopped',
  trespass: "stopped: it went looking at ratchet's own records",
  cancel: 'stopped by hand, this try only; not counted as a failure',
  unknown: 'stopped by a run monitor',
}

/**
 * How one try ended, in plain words, with Ratchet's precedence (`progress.mjs` outcomeWords): a success
 * first, then the kill reason, then the outcome.
 */
export function tryWords(attempt: { outcome: Outcome | null; killReason: KillReason | null } | null): string {
  if (attempt === null) return 'not tried yet'
  const { outcome, killReason } = attempt
  if (outcome === null) return 'running now'
  if (outcome === 'accepted' || outcome === 'satisfied' || outcome === 'verify-held') return OUTCOME_WORDS[outcome]
  if (killReason !== null) return KILL_REASON_WORDS[killReason]
  return OUTCOME_WORDS[outcome]
}
