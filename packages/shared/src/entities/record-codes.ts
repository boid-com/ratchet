/** Stable vocabulary read from supervisor records. */
import type { UNKNOWN } from './lenient.ts'

// ---------------------------------------------------------------------------------------------------------
// Closed lists mirrored from Ratchet (vendor/dsh-plugins/ratchet/src, release da327fb)

/** `ledger.mjs` TASK_STATUSES. */
export const TASK_STATUSES = [
  'proposed',
  'rejected',
  'ready',
  'running',
  'gated',
  'accepted',
  'merged',
  'blocked',
  'failed',
  'satisfied',
  'superseded',
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number] | typeof UNKNOWN

/** `ledger.mjs` OUTCOMES: how a try ended. */
export const OUTCOMES = [
  'accepted',
  'satisfied',
  'contract-conflict',
  'no-change',
  'gate-fail',
  'tamper-reject',
  'scope-violation',
  'too-large',
  'not-improved',
  'verify-fail',
  'verify-held',
  'integration-conflict',
  'blocked-report',
  'infra',
  'aborted',
  'crashed',
  'trespass',
  'check-missing',
] as const

export type Outcome = (typeof OUTCOMES)[number] | typeof UNKNOWN

/** `ledger.mjs` KILL_REASONS: why a run monitor stopped a runner. */
export const KILL_REASONS = ['loop', 'error-loop', 'stall', 'silence', 'timeout', 'halt', 'trespass', 'cancel'] as const

export type KillReason = (typeof KILL_REASONS)[number] | typeof UNKNOWN

/** `ledger.mjs` INFRA_CAUSES: the cause of an `infra` outcome. */
export const INFRA_CAUSES = ['runner', 'setup', 'gate', 'git'] as const

/** `ledger.mjs` TASK_FLAGS and FLOW_TASK_FLAGS. */
export const TASK_FLAGS = [
  'tamper',
  'objection',
  'unverified',
  'anomalous-end',
  'self-graded',
  'flaky',
  'trespass',
  'strays',
  'deferred',
  'not-looked-at',
  'accepted-after-rerun',
] as const

/** `ledger.mjs` TASK_KINDS and TASK_ORIGINS, CHECK_ORIGINS. */
export const TASK_KINDS = ['change', 'improve'] as const

export const TASK_ORIGINS = ['human', 'planner', 'auditor', 'steward', 'verifier'] as const

export const CHECK_ORIGINS = ['human', 'planner', 'auditor', 'verifier'] as const

/** `ledger.mjs` TEST_FIX_STATUSES. */
export const TEST_FIX_STATUSES = ['due', 'awaiting-approval', 'applied', 'failed', 'declined'] as const

/** `escalations.mjs` ESCALATION_KINDS and FLOW_ESCALATION_KINDS: the kinds of question. */
export const QUESTION_KINDS = [
  'task-failed',
  'task-blocked',
  'verify-disputed',
  'infra',
  'audit',
  'plan',
  'canary',
  'integrity',
  'crash-loop',
  'no-progress',
  'contract-conflict',
  'sync',
  'task-too-large',
  'test-fix',
  'flaky',
  'ambiguity',
  'goal-claim',
  'check-missing',
  'plan-refused',
  'foreign-set-aside',
] as const

/**
 * Ratchet's own user decisions (`progress.mjs` clientDecisions): discovery questions the client must answer,
 * a plan revision to approve, an element preview to review. They are the questions of the *for you* lane
 * (RULINGS 14); every escalation is a technical issue.
 */
export const DECISION_KINDS = ['client-question', 'plan-review', 'element-review'] as const

export type QuestionKind = (typeof QUESTION_KINDS)[number] | (typeof DECISION_KINDS)[number] | typeof UNKNOWN

/** `activity.mjs` ACTIVITY_KINDS. */
export const ACTIVITY_KINDS = [
  'worker',
  'setup',
  'check',
  'regression',
  'verify',
  'integrate',
  'baseline',
  'audit',
  'plan',
  'split',
  'sizing',
  'canary',
  'goal-check',
  'coach',
  'manager',
] as const

export type ActivityKind = (typeof ACTIVITY_KINDS)[number] | typeof UNKNOWN

/** `holds.mjs` HOLD_KINDS and NOTICE_KINDS. */
export const HOLD_KINDS = [
  'review-queue',
  'escalations',
  'no-progress',
  'audit',
  'goal-met',
  'verification',
  'baseline',
  'infra',
  'integration-checked-out',
] as const

export type HoldKind = (typeof HOLD_KINDS)[number] | typeof UNKNOWN

export const NOTICE_KINDS = [
  'review-queue',
  'escalations',
  'no-progress',
  'goal-edited',
  'paused-long',
  'dispatch-skipped',
  'planning',
  'frontier-budget',
] as const

export type NoticeKind = (typeof NOTICE_KINDS)[number] | typeof UNKNOWN

/** `discovery.mjs` discoveryView: the state of a reviewed element. */
export const ELEMENT_STATES = [
  'accepted',
  'specification-review',
  'waiting-for-dependencies',
  'changes-requested',
  'preview-changed',
  'client-review',
  'technical-failed',
  'ready-to-build',
] as const

export type ElementState = (typeof ELEMENT_STATES)[number] | typeof UNKNOWN

/** Requirement dispositions (`discovery.mjs`, `mission.mjs`). */
export const DISPOSITIONS = ['required', 'optional', 'excluded'] as const

/** Lock modes (`lock.mjs`). */
export const LOCK_MODES = ['tick', 'cli'] as const
