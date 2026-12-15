/** Shared task status, transition and field definitions for version 1 of the ledger. */

/** Every task status of section 5.2. */
export const TASK_STATUSES = Object.freeze([
  'proposed', 'rejected', 'ready', 'running', 'gated', 'accepted', 'merged', 'blocked', 'failed', 'satisfied', 'superseded',
])

/** Allowed status transitions (section 5.2). Anything else throws `E_TRANSITION`. */
export const TRANSITIONS = Object.freeze({
  proposed: Object.freeze(['ready', 'rejected', 'superseded']),
  ready: Object.freeze(['running', 'blocked', 'superseded']),
  running: Object.freeze(['ready', 'gated', 'accepted', 'satisfied', 'blocked', 'failed']),
  gated: Object.freeze(['accepted', 'ready', 'blocked', 'failed']),
  accepted: Object.freeze(['merged']),
  blocked: Object.freeze(['ready', 'superseded']),
  failed: Object.freeze(['ready', 'superseded']),
  rejected: Object.freeze([]),
  merged: Object.freeze([]),
  satisfied: Object.freeze([]),
  superseded: Object.freeze([]),
})

/** Statuses only a human action may leave (section 5.2: "blocked | failed -> ready | superseded (human only)"). */
export const HUMAN_ONLY_FROM = Object.freeze(['blocked', 'failed'])

/** Statuses of a dependency that release its dependents (section 6.2). */
export const DEPENDENCY_DONE = Object.freeze(['accepted', 'merged', 'satisfied'])

/** Statuses of a dependency that can never release its dependents (section 6.2). */
export const DEPENDENCY_DEAD = Object.freeze(['rejected', 'superseded'])

/** Task kinds. */
export const TASK_KINDS = Object.freeze(['change', 'improve'])

/**
 * Task origins. `steward`: the supervisor made the task from a finding (QUALITY.md Q2). `verifier`: the
 * supervisor made the task from a reviewer's reproduced counterexample that was deferred (QUALITY.md Q10).
 */
export const TASK_ORIGINS = Object.freeze(['human', 'planner', 'auditor', 'steward', 'verifier'])

/** Origins of an extra check. */
export const CHECK_ORIGINS = Object.freeze(['human', 'planner', 'auditor', 'verifier'])

/**
 * The task flags of section 5.1; `trespass`: a worker run of the task was killed by the trespass monitor
 * (9.4); `deferred`: the task was accepted while a reviewer's late findings became follow-up tasks
 * (QUALITY.md Q10).
 */
export const TASK_FLAGS = Object.freeze(['tamper', 'objection', 'unverified', 'anomalous-end', 'self-graded', 'flaky', 'trespass', 'strays', 'deferred'])

/**
 * The task flags of the flow packages (FLOW.md), kept apart from section 6's as their journal events are:
 * `not-looked-at`, a try's look its reviewer could not be shown (F6.4); `accepted-after-rerun`, a try whose
 * check, already in the flaky ledger, failed and then passed on the rerun (F8.2).
 */
export const FLOW_TASK_FLAGS = Object.freeze(['not-looked-at', 'accepted-after-rerun'])

/**
 * Every attempt outcome of section 6.3. `trespass`: the worker's run was killed by the trespass monitor
 * (section 9.4); no done gate decides it. `check-missing` (FLOW.md F15.3): re-admission found that the check
 * names a protected file that exists nowhere; no worker ran.
 */
export const OUTCOMES = Object.freeze([
  'accepted', 'satisfied', 'contract-conflict', 'no-change', 'gate-fail', 'tamper-reject', 'scope-violation', 'too-large',
  'not-improved', 'verify-fail', 'verify-held', 'integration-conflict', 'blocked-report', 'infra', 'aborted', 'crashed', 'trespass',
  'check-missing',
])

/** Outcomes that are always a failed attempt (an `integration-conflict` is one only when retries ran out). */
export const FAILED_OUTCOMES = Object.freeze(['no-change', 'gate-fail', 'tamper-reject', 'scope-violation', 'too-large', 'not-improved', 'trespass'])

/** Causes of an `infra` outcome. */
/** `provider`: FLOW.md F21.3, the runner's provider stopped the run (out of credits, a limit, overloaded). */
export const INFRA_CAUSES = Object.freeze(['runner', 'setup', 'gate', 'git', 'provider'])

/** Reasons a run monitor kills a runner (section 9.4). */
export const KILL_REASONS = Object.freeze(['loop', 'error-loop', 'stall', 'silence', 'timeout', 'halt', 'trespass', 'cancel'])

/** Ways a runner ends. */
export const RUN_ENDINGS = Object.freeze(['normal', 'abnormal', 'killed'])

/** The largest `metric.maxPairs`: the exact permutation test enumerates sign patterns. */
export const MAX_METRIC_PAIRS = 40

/** Keys a human, an import file or a planner may set. */
export const INPUT_KEYS = Object.freeze(['id', 'title', 'goal', 'element', 'area', 'requirements', 'kind', 'profile', 'finding', 'rewrites', 'preserve', 'priority', 'acceptance', 'check', 'extraChecks', 'metric', 'protected', 'scope', 'deps', 'entry', 'contract', 'origin', 'look'])

/** Keys of `INPUT_KEYS` a record may lack: fields later versions added. */
export const OPTIONAL_KEYS = Object.freeze(['id', 'requirements', 'element', 'area', 'profile', 'finding', 'rewrites', 'preserve', 'look'])

/** FLOW.md F6.4: how long a task's look may run when it does not say. */
export const DEFAULT_LOOK_TIMEOUT = 120

/** The most planted bugs a task may be bound to keep caught (QUALITY.md Q11). */
export const MAX_PRESERVED = 40

/** The statuses of a test fix (section 7.9). */
export const TEST_FIX_STATUSES = Object.freeze(['due', 'awaiting-approval', 'applied', 'failed', 'declined'])

/** The states of a guidance entry (section 11.5). */
export const GUIDANCE_STATES = Object.freeze(['pending', 'delivered', 'briefed', 'cleared'])

/** Most guidance entries a task may have waiting (section 11.5). */
export const GUIDANCE_MAX_PENDING = 5

/** Longest guidance text, in characters (section 11.5). */
export const GUIDANCE_MAX_CHARS = 2000

/**
 * Statuses in which a task takes no guidance, and whose entry clears the guidance still waiting (section
 * 11.5): no worker will run the task again, so a message would wait for nobody.
 */
export const GUIDANCE_CLOSED = Object.freeze(['accepted', 'merged', 'satisfied', 'superseded', 'rejected'])

export const GUIDANCE_CLEARED_BY = GUIDANCE_CLOSED

/** FLOW.md F5.3: the report fields that say what is not done or not run. */
export const REPORT_GAP_FIELDS = Object.freeze(['open', 'notVerified'])

/** FLOW.md F5.3: at most this many items of each gap field are kept, each cut to `GAP_ITEM_MAX_CHARS`. */
export const GAP_ITEMS_MAX = 20

export const GAP_ITEM_MAX_CHARS = 500
