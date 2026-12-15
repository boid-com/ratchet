/** Activity and transcript descriptions. */
import type {
  AlertKind,
  ElementState,
  FailureClass,
  IdleReason,
  Outcome,
  ProjectMode,
  RECORD_REF_KINDS,
  TASK_FLAGS,
  WaitKind,
} from './entities/core.ts'
import type { MessageOrigin, RunRole, RunStatus, Runtime, SourceKind, SourceLimit } from './entities/runs.ts'
import type { ErrorCode } from './protocol.ts'
import { OUTCOME_WORDS } from './words-attempts.ts'

/** RS-2: what a record behind a standing is (the records one tap away). */
export const RECORD_KIND_WORDS: Readonly<Record<(typeof RECORD_REF_KINDS)[number], string>> = {
  event: 'Event',
  file: 'File',
  ref: 'Branch',
  commit: 'Commit',
  question: 'Question',
  task: 'Task',
  request: 'Command',
  plan: 'Plan',
  audit: 'Requirement audit',
}

/** Why no worker is running (NOW-5). */
export const IDLE_REASON_WORDS: Readonly<Record<IdleReason, string>> = {
  'nothing-eligible': 'nothing can start: every waiting task waits for something',
  'between-cycles': 'work is in line and starts at the next cycle',
  'planner-running': 'the planner is refilling the queue',
  'manager-running': 'the manager is reviewing the run',
  'reviewer-running': 'finished work is being reviewed independently',
  'suite-running': 'the full test suite is running',
  'baseline-running': 'checking that the current version passes its tests',
  'cycle-busy': 'the supervisor is between the steps of a cycle',
  'command-holds-lock': 'a command is running, and nothing else can start until it ends',
  paused: 'paused: no new work starts until you resume',
  stopped: 'stopped: all work was stopped',
  held: 'new work is held',
  'budget-spent': "today's budget for cloud models is spent",
  'not-scheduled': 'the schedule is not running, so no cycle starts',
  stuck: 'the supervisor looks stuck: it keeps the lock but shows no sign of life',
}

/**
 * Why no worker is running, in two or three words, for the run-state pill in the top bar (UX §2: state and
 * reason in at most five words). Added by lane B; the full sentence is `IDLE_REASON_WORDS`.
 */
export const IDLE_REASON_SHORT_WORDS: Readonly<Record<IdleReason, string>> = {
  'nothing-eligible': 'nothing can start',
  'between-cycles': 'next cycle',
  'planner-running': 'planning',
  'manager-running': 'manager review',
  'reviewer-running': 'review running',
  'suite-running': 'tests running',
  'baseline-running': 'checking tests',
  'cycle-busy': 'between steps',
  'command-holds-lock': 'command running',
  paused: 'paused',
  stopped: 'stopped',
  held: 'held',
  'budget-spent': 'budget spent',
  'not-scheduled': 'no schedule',
  stuck: 'looks stuck',
}

/**
 * What a refusal from this server means, in words, for error states (UX §7: what failed, what to do). The
 * server's own message is technical detail, shown only under "Technical details". Added by lane B.
 */
export const ERROR_CODE_WORDS: Readonly<Record<ErrorCode, string>> = {
  invalid: 'The request was not one this server accepts.',
  unauthorized: 'You need to sign in again.',
  forbidden: 'This is not allowed here.',
  observe_only: 'This project is observe-only: this interface only reads it.',
  missing_capability: "This project's Ratchet cannot do that.",
  not_found: 'This server does not have it.',
  stale: 'It changed after you looked; look again.',
  conflict: 'Something else changed it at the same time.',
  protocol_mismatch: 'The server was updated; reload the page.',
  unknown_topic: 'This server cannot show this live yet.',
  internal: 'The server ran into a problem of its own.',
}

/** The class of a failed try (NOW-9). */
export const FAILURE_CLASS_WORDS: Readonly<Record<FailureClass, string>> = {
  product: 'the change was wrong',
  check: 'a problem with the check itself',
  'scope-size': 'the change went out of bounds or was too large',
  environment: 'a problem in the setup or on the machine',
  operator: 'interrupted by an operator',
}

/** What a waiting task waits for (WRK-3, NOW-5). */
export const WAIT_KIND_WORDS: Readonly<Record<WaitKind, string>> = {
  dependencies: 'waits for other tasks to finish',
  'entry-check': 'waits for its entry condition to pass',
  discovery: 'waits for a product review',
  question: 'waits for an answer',
  'shared-file': 'waits for another task that changes the same file',
  budget: "waits for today's cloud budget",
}

/** Alerts (NOW-11). */
export const ALERT_WORDS: Readonly<Record<AlertKind, string>> = {
  'question-for-you': 'A question for you',
  'question-technical': 'A technical issue was raised',
  stopped: 'All work was stopped',
  held: 'New work is held',
  'idle-with-work': 'Idle for more than 10 minutes while work is waiting',
  'suite-failing': 'The full test suite is failing',
  'work-taken-back': 'Finished work was taken back out',
  'budget-high': "Cloud spend reached 80 % of today's cap",
  unreadable: 'Part of this project cannot be read, so what is shown may be out of date',
}

/**
 * What happens next, or where to look, under an alert (NOW-11): the owner should not have to ask whether
 * Ratchet is handling it. From the vendored Ratchet: a failing batched suite is bisected and the breaking
 * change taken back out (`batch.mjs`), its task returned to the queue with the failing tests named; the daily
 * budget stops cloud-model work only.
 */
export const ALERT_NEXT_WORDS: Readonly<Partial<Record<AlertKind, string>>> = {
  stopped: 'Nothing runs until someone restarts the run. The Supervisor panel says why it stopped.',
  held: 'Work already started goes on. The Supervisor panel says why new work waits and what lets it go on.',
  'idle-with-work': 'Right now says why nothing starts.',
  'suite-failing':
    'Ratchet finds the change that broke it and takes it back out by itself. If it cannot, new work waits and a technical issue is opened.',
  'work-taken-back': 'The task goes back in the queue, with the tests it broke named for its next try.',
  'budget-high': 'At the cap, work on cloud models waits for the next day; local workers carry on.',
}

/** Project modes (PRJ-3). */
export const PROJECT_MODE_WORDS: Readonly<Record<ProjectMode, string>> = {
  observe: 'Observe-only',
  operate: 'Operate',
}

/** States of a reviewed element (`page.mjs` labels). */
export const ELEMENT_STATE_WORDS: Readonly<Record<ElementState, string>> = {
  accepted: 'Accepted by client',
  'specification-review': 'Specification needs approval',
  'waiting-for-dependencies': 'Waiting for an earlier review',
  'changes-requested': 'Changes requested',
  'client-review': 'Ready for your review',
  'ready-to-build': 'Ready to build in isolation',
  'technical-failed': 'Technical checks need fixing',
  'preview-changed': 'A fresh preview is needed',
  unknown: 'In a state this interface does not know',
}

/** Task flags (TSK-1). */
export const TASK_FLAG_WORDS: Readonly<Record<(typeof TASK_FLAGS)[number], string>> = {
  tamper: 'a try changed the tests it is judged by',
  objection: 'the reviewer objected',
  unverified: 'not reviewed independently',
  'anomalous-end': 'a run ended abnormally',
  'self-graded': 'its check is not protected from the worker',
  flaky: 'its check gave different results on the same code',
  trespass: "a run went looking at ratchet's own records",
  strays: 'a try left files outside its scope',
  deferred: 'kept with a case the reviewer found left to a follow-up task',
  'not-looked-at': 'nobody looked at the running result, though the task asks for it',
  'accepted-after-rerun': 'kept after its check failed once and passed when run again',
}

/** Where an activity runs (`serve.mjs` PLACE_WORDS); any other `where` value is shown as written. */
export function placeWords(where: string | null): string | null {
  if (where === null) return null
  if (where === 'frontier') return 'a cloud model'
  // Ratchet writes `this Mac` for a runner with no `where` setting, whatever the host (activity.mjs).
  if (where === 'this Mac') return "the supervisor's machine"
  return where
}

/**
 * The technical term behind a word, for secondary text and tooltips (PRODUCT §4). Keys are the codes'
 * domains; the client shows `TECHNICAL_TERMS.try` as "attempt", and so on.
 */
export const TECHNICAL_TERMS = {
  try: 'attempt',
  question: 'escalation',
  cycle: 'tick',
  stopped: 'halt',
  held: 'hold',
  reviewer: 'verifier',
  finishedBranch: 'ratchet/integration',
  fullSuite: 'regression',
} as const

// ---------------------------------------------------------------------------------------------------------
// Agent runs and transcripts (lane C)

/** What an agent run is, by its role (PRODUCT §4: worker, reviewer, coach, planner, manager, auditor). */
export const RUN_ROLE_WORDS: Readonly<Record<RunRole, string>> = {
  worker: 'worker',
  verify: 'reviewer',
  canary: 'reviewer self-test',
  coach: 'coach',
  plan: 'planner',
  sizing: 'size check',
  checkreview: 'check review',
  testfix: 'test fix',
  'testfix-review': 'test-fix review',
  audit: 'auditor',
  manager: 'manager',
  discovery: 'discovery draft',
  probe: 'start-up probe',
  console: 'operator console',
}

export const RUNTIME_WORDS: Readonly<Record<Runtime, string>> = {
  dsh: 'DSH',
  claude: 'Claude Code',
  codex: 'Codex',
  command: 'command',
}

export const RUN_STATUS_WORDS: Readonly<Record<RunStatus, string>> = {
  running: 'running',
  finished: 'finished',
  unknown: 'state unknown',
}

/** Where a transcript comes from (AGT-5). */
export const SOURCE_KIND_WORDS: Readonly<Record<SourceKind, string>> = {
  'dsh-session': 'DSH session log',
  'dsh-json': 'DSH stream copy',
  'claude-stream': 'Claude Code stream',
  'claude-jsonl': 'Claude Code session file',
  'codex-exec-text': 'Codex text log',
  'plain-text': 'text output',
  console: 'console conversation',
}

/** What a transcript source lacks, as the transcript header says it (AGT-5). */
export const SOURCE_LIMIT_WORDS: Readonly<Record<SourceLimit, string>> = {
  'no-timestamps': 'no timestamps',
  'strings-cut': 'long strings were cut at 8 KB',
  'no-input-messages': 'no brief, context or operator messages',
  'no-reasoning': 'no reasoning',
  'reasoning-hidden': 'reasoning not kept',
  'no-call-ids': 'outputs paired with commands only where one ran at a time',
  reconstructed: 'read back from a text log',
  'total-tokens-only': 'one token total only',
  'no-usage': 'no token figures',
  'final-text-only': 'final message only',
  'output-capped': 'the middle of the output was cut',
}

/** Who wrote a message in a transcript. */
export const MESSAGE_ORIGIN_WORDS: Readonly<Record<MessageOrigin, string>> = {
  brief: 'Brief',
  operator: 'Operator',
  steer: 'Automatic reminder',
  harness: 'Context',
  model: 'Agent',
}

/**
 * Words for the outcome codes of runs other than workers (a worker's outcome is in `OUTCOME_WORDS`):
 * reviewer decisions, planner, manager, auditor, coach and size-check results. Open-ended in Ratchet;
 * an unlisted code is shown as it is.
 */
export const RUN_OUTCOME_WORDS: Readonly<Record<string, string>> = {
  verified: 'found no problem',
  'verify-fail': 'found a case the change gets wrong',
  objection: 'objected',
  undetermined: 'could not decide',
  unsampled: 'not sampled',
  pass: 'passed',
  fail: 'failed',
  passed: 'passed',
  failed: 'failed',
  admitted: 'tasks admitted',
  rejected: 'tasks rejected',
  ok: 'done',
  continue: 'no new work',
  replan: 'asked for a new plan',
  escalate: 'asked a person',
  'none-admitted': 'no task admitted',
  waiting: 'work in progress can go on first',
  fits: 'fits one try',
  'too-large': 'too large for one try',
  'missing-prerequisites': 'needs other work first',
  'broken-check': 'its check is broken',
  'check-ok': 'its check is sound',
  weakened: 'the test was weakened',
}

/**
 * Why a task is in its state (`statusReason`, the `reason` of `task.status`), in words. A reason that is a try's
 * outcome uses `OUTCOME_WORDS`; an unlisted reason has no words (show it only as secondary text).
 */
const STATUS_REASON_WORDS: Readonly<Record<string, string>> = {
  attempt: 'a try is under way',
  admitted: 'its test was accepted; it waits its turn',
  accepted: 'its change was kept',
  'reachable-from-main': 'its change is on the main branch',
  'human-ack': 'you looked at the finished work',
  'human-retry': 'you asked for another try',
  'human-reject': 'you rejected it',
  'human-supersede': 'you replaced it',
  'operator-replaced': 'replaced by the operator',
  'verify-disputed': 'the review is disputed and needs a decision',
  'verify-held': 'waiting for the independent review',
  'attempts-exhausted': 'it used all its tries',
  'regression-batch': 'the full test suite failed on a batch of finished work',
  'contract-preflight-failed': 'its test could not be run before work started',
  'needs-split': 'too large for one try; it needs splitting',
  split: 'split into smaller tasks',
  'dependency-superseded': 'a task it depends on was replaced',
  'manager-parked': 'the manager set it aside',
  'infra-gate': 'the test setup failed',
  'check-broken': 'its check is broken',
  'test-fixed': 'its test was fixed',
  'check-missing': 'its check needs test files that are not there yet',
  'crash-loop': 'Ratchet crashed while working on it, again and again; it waits for a person',
}

/** How the supervisor's own re-run classified a reviewer's counterexample (`verifier.mjs`). */
export const COUNTEREXAMPLE_WORDS: Readonly<Record<string, string>> = {
  reproduced: 'the supervisor re-ran it and saw the failure',
  'not-reproduced': 'the supervisor re-ran it and the check passed',
  invalid: 'the supervisor could not run it as written',
  undetermined: 'the supervisor could not tell',
}

/** "2nd", "3rd", "11th", "21st". */
export function ordinal(n: number): string {
  const tens = n % 100
  if (tens >= 11 && tens <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

export function statusReasonWords(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined || reason === '') return null
  const words = STATUS_REASON_WORDS[reason]
  if (words !== undefined) return words
  const outcome = OUTCOME_WORDS[reason as Outcome]
  return outcome === undefined || reason === 'unknown' ? null : `after: ${outcome}`
}
