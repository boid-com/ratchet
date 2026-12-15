/** Lenient schemas for supervisor state, journal entries and discovery. */
import * as v from 'valibot'
import { code, opt, req } from './lenient.ts'
import { ACTIVITY_KINDS, DISPOSITIONS, HOLD_KINDS, LOCK_MODES, NOTICE_KINDS } from './record-codes.ts'
import { count, problem, strings, text } from './task-records.ts'

/** One entry of `activity.json`, plus the server's limit for it. */
export const ActivitySchema = v.object({
  id: req('id', v.string(), ''),
  kind: code('kind', ACTIVITY_KINDS),
  taskId: text('taskId'),
  attempt: count('attempt'),
  runner: text('runner'),
  where: text('where'),
  startedAt: text('startedAt'),
  detail: text('detail'),
  /** Server-derived: whether the runner is a frontier runner. */
  runnerKind: opt('runnerKind', v.nullable(v.picklist(['local', 'frontier'])), null),
  /** Server-derived: the time limit of this kind of step, for "elapsed against limit" (NOW-4). */
  limitSeconds: count('limitSeconds'),
  /**
   * Server-derived, workers only: about how many tool calls a try of this runner can make within the time
   * limit (`sizing.mjs` workBudget, as `ratchet watch` shows it); null when unknown (NOW-4).
   */
  toolCallBudget: count('toolCallBudget'),
  ...problem,
})

export type Activity = v.InferOutput<typeof ActivitySchema>

/** `activity.json` itself. */
export const ActivityFileSchema = v.object({
  pid: req('pid', v.number(), 0),
  tick: count('tick'),
  updatedAt: text('updatedAt'),
  activities: opt('activities', v.array(ActivitySchema), []),
  ...problem,
})

export type ActivityFile = v.InferOutput<typeof ActivityFileSchema>

/** `waiting/<pid>.json`: a Ratchet command from anyone, waiting for the supervisor lock. */
export const WaitingCommandSchema = v.object({
  pid: req('pid', v.number(), 0),
  pidStartedAt: text('pidStartedAt'),
  command: text('command'),
  since: text('since'),
  ...problem,
})

export type WaitingCommand = v.InferOutput<typeof WaitingCommandSchema>

/** FLOW.md F1.2: the states of a queued command; the first three are not applied yet. */
export const REQUEST_STATES = ['queued', 'deferred', 'applying', 'applied', 'refused', 'interrupted'] as const

export const PENDING_REQUEST_STATES = ['queued', 'deferred', 'applying'] as const

/** `requests/<id>.json` (FLOW.md F1.2): a command from anyone, queued for the cycle to apply. */
export const RequestFileSchema = v.object({
  id: req('id', v.string(), ''),
  command: text('command'),
  args: strings('args'),
  options: opt('options', v.record(v.string(), v.unknown()), {}),
  by: text('by'),
  queuedAt: text('queuedAt'),
  state: code('state', REQUEST_STATES),
  reason: text('reason'),
  ...problem,
})

export type RequestFile = v.InferOutput<typeof RequestFileSchema>

/** `lock`, without its token. */
export const LockRecordSchema = v.object({
  pid: req('pid', v.number(), 0),
  pidStartedAt: text('pidStartedAt'),
  pidNamespace: text('pidNamespace'),
  host: text('host'),
  mode: code('mode', LOCK_MODES),
  startedAt: text('startedAt'),
  heartbeatAt: text('heartbeatAt'),
  children: opt('children', v.array(v.number()), []),
  ...problem,
})

export type LockRecord = v.InferOutput<typeof LockRecordSchema>

const ConditionSchema = <const TList extends readonly string[]>(list: TList) =>
  v.object({ kind: code('kind', list), reason: text('reason'), since: text('since') })

/** `state.json`: the supervisor's counters (Ratchet DESIGN §5.3; bulky `baselines` are not kept). */
export const StateRecordSchema = v.object({
  version: opt('version', v.number(), 1),
  tick: opt('tick', v.number(), 0),
  integration: text('integration'),
  integrating: opt('integrating', v.nullable(v.object({ taskId: text('taskId'), attempt: count('attempt') })), null),
  halted: opt('halted', v.nullable(v.object({ reason: text('reason'), at: text('at') })), null),
  holds: opt('holds', v.array(ConditionSchema(HOLD_KINDS)), []),
  notices: opt('notices', v.array(ConditionSchema(NOTICE_KINDS)), []),
  consecutiveCrashes: opt('consecutiveCrashes', v.number(), 0),
  consecutiveInfra: opt('consecutiveInfra', v.number(), 0),
  failedAttemptsSinceProgress: opt('failedAttemptsSinceProgress', v.number(), 0),
  failedTasksSinceProgress: strings('failedTasksSinceProgress'),
  lastAcceptTick: opt('lastAcceptTick', v.number(), 0),
  canary: opt(
    'canary',
    v.nullable(
      v.object({ at: text('at'), passed: opt('passed', v.nullable(v.boolean()), null), detail: text('detail') }),
    ),
    null,
  ),
  budget: opt(
    'budget',
    v.object({
      day: text('day'),
      frontierCalls: opt('frontierCalls', v.number(), 0),
      frontierUsd: opt('frontierUsd', v.number(), 0),
    }),
    { day: null, frontierCalls: 0, frontierUsd: 0 },
  ),
  openCharges: opt(
    'openCharges',
    v.array(v.object({ role: text('role'), runner: text('runner'), usd: count('usd'), startedAt: text('startedAt') })),
    [],
  ),
  goalMet: opt('goalMet', v.nullable(v.object({ at: text('at'), commit: text('commit') })), null),
  missionStartedAt: text('missionStartedAt'),
  manager: opt(
    'manager',
    v.nullable(
      v.object({
        lastAt: text('lastAt'),
        reviews: opt('reviews', v.number(), 0),
        /** The receipt of the last review, or the string `running` while one is in flight. */
        result: opt('result', v.unknown(), null),
      }),
    ),
    null,
  ),
  batch: opt(
    'batch',
    v.nullable(
      v.object({
        green: text('green'),
        at: text('at'),
        acceptedSince: opt('acceptedSince', v.number(), 0),
        failing: opt(
          'failing',
          v.nullable(v.object({ tip: text('tip'), at: text('at'), held: opt('held', v.boolean(), false) })),
          null,
        ),
        runs: opt('runs', v.number(), 0),
      }),
    ),
    null,
  ),
  ...problem,
})

export type StateRecord = v.InferOutput<typeof StateRecordSchema>

/** One journal line. Passed through with its own fields (redacted by the server); event types are open. */
export const JournalEventSchema = v.looseObject({
  ts: req('ts', v.string(), ''),
  seq: req('seq', v.number(), -1),
  type: req('type', v.string(), 'unknown'),
  ...problem,
})

export type JournalEvent = v.InferOutput<typeof JournalEventSchema>

/** `result.json` of `plans/<n>`, `manager/<n>`, `audits/<n>`, `canary/<n>`, or a batch `receipt.json`. */
export const NumberedRecordSchema = v.object({
  n: count('n'),
  batch: count('batch'),
  at: text('at'),
  runner: text('runner'),
  /** `result` for plans and audits, `state` for manager reviews, `detail` for canaries. */
  result: text('result'),
  state: text('state'),
  detail: text('detail'),
  verdict: text('verdict'),
  summary: text('summary'),
  passed: opt('passed', v.nullable(v.boolean()), null),
  admitted: count('admitted'),
  rejected: count('rejected'),
  culprit: text('culprit'),
  reverted: strings('reverted'),
  ...problem,
})

export type NumberedRecord = v.InferOutput<typeof NumberedRecordSchema>

const RequirementRecordSchema = v.object({
  id: req('id', v.string(), ''),
  source: text('source'),
  disposition: code('disposition', DISPOSITIONS),
  acceptance: strings('acceptance'),
})

const ElementRecordSchema = v.object({
  id: req('id', v.string(), ''),
  title: text('title'),
  outcome: text('outcome'),
  requirements: strings('requirements'),
  dependsOn: strings('dependsOn'),
  criteria: strings('criteria'),
  reviewBy: text('reviewBy'),
  required: opt('required', v.boolean(), true),
})

/** `discovery.json`: the parts the interface shows (questions, approved plan, reviews by element). */
export const DiscoveryRecordSchema = v.object({
  questions: opt(
    'questions',
    v.array(
      v.object({
        id: req('id', v.string(), ''),
        prompt: text('prompt'),
        required: opt('required', v.boolean(), false),
        answer: text('answer'),
      }),
    ),
    [],
  ),
  /** A plan revision waiting for approval (`discovery propose` / `import`). */
  draft: opt('draft', v.nullable(v.object({ revision: text('revision') })), null),
  approved: opt(
    'approved',
    v.nullable(
      v.object({
        summary: text('summary'),
        finalReview: text('finalReview'),
        revision: text('revision'),
        at: text('at'),
        requirements: opt('requirements', v.array(RequirementRecordSchema), []),
        elements: opt('elements', v.array(ElementRecordSchema), []),
      }),
    ),
    null,
  ),
  reviews: opt('reviews', v.record(v.string(), v.unknown()), {}),
  ...problem,
})

export type DiscoveryRecord = v.InferOutput<typeof DiscoveryRecordSchema>
