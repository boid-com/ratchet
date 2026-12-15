/** Lenient schemas for recorded tasks, attempts and decisions. */

import * as v from 'valibot'
import { code, codeOrNull, items, opt, req } from './lenient.ts'
import {
  CHECK_ORIGINS,
  DECISION_KINDS,
  INFRA_CAUSES,
  KILL_REASONS,
  OUTCOMES,
  QUESTION_KINDS,
  TASK_KINDS,
  TASK_ORIGINS,
  TASK_STATUSES,
  TEST_FIX_STATUSES,
} from './record-codes.ts'
import { RUN_ENDINGS } from './runs.ts'
import { FAILURE_CLASSES, QUESTION_LANES } from './view-codes.ts'

// ---------------------------------------------------------------------------------------------------------
// Small shared pieces
export const strings = (name: string) => opt(name, v.array(v.string()), [])

export const text = (name: string) => opt(name, v.nullable(v.string()), null)

export const count = (name: string) => opt(name, v.nullable(v.number()), null)

/** The note `parseRecord` sets on an odd record; any other value in that place is ignored. */
export const problem = { problem: v.fallback(v.optional(v.string()), undefined) }

// ---------------------------------------------------------------------------------------------------------
// Ratchet records (lenient)

/** One finished try as stored in the task record, or the running try synthesised by the server. */
export const AttemptSummarySchema = v.object({
  n: req('n', v.number(), 0),
  tier: opt('tier', v.number(), 0),
  runner: text('runner'),
  base: text('base'),
  contractBase: text('contractBase'),
  startedAt: text('startedAt'),
  endedAt: text('endedAt'),
  ended: codeOrNull('ended', RUN_ENDINGS),
  killReason: codeOrNull('killReason', KILL_REASONS),
  claimedDone: opt('claimedDone', v.nullable(v.boolean()), null),
  /** null while the try is running. */
  outcome: codeOrNull('outcome', OUTCOMES),
  cause: codeOrNull('cause', INFRA_CAUSES),
  commit: text('commit'),
  tree: text('tree'),
  /** The text the next try's brief contains about this one (Ratchet wrote it; code, not a model). */
  feedback: text('feedback'),
  evidence: text('evidence'),
  coaching: opt('coaching', v.nullable(v.object({ startFrom: opt('startFrom', v.nullable(v.string()), null) })), null),
  reverted: opt(
    'reverted',
    v.nullable(v.object({ batch: count('batch'), revert: text('revert'), at: text('at') })),
    null,
  ),
  /** Ratchet's record: guidance reached the worker during this try (`collectGuidance`; GDN-5). */
  steered: opt('steered', v.boolean(), false),
  /** Server-derived (not in Ratchet's record): the try is running now. */
  running: opt('running', v.boolean(), false),
  /** Server-derived: the failure class of a finished, failed try (A5). */
  failureClass: opt('failureClass', v.nullable(v.picklist(FAILURE_CLASSES)), null),
  /** Server-derived from the journal's `attempt.end`: run time, tool calls and output tokens of the worker. */
  ms: count('ms'),
  toolCalls: count('toolCalls'),
  outputTokens: count('outputTokens'),
  ...problem,
})

export type AttemptSummary = v.InferOutput<typeof AttemptSummarySchema>

const CommandSchema = v.object({ cmd: req('cmd', v.string(), ''), timeoutSec: count('timeoutSec') })

/** A reviewer-, planner- or human-added extra check of a task. */
export const ExtraCheckSchema = v.object({
  id: req('id', v.string(), ''),
  acceptance: opt('acceptance', v.nullable(v.number()), null),
  cmd: req('cmd', v.string(), ''),
  timeoutSec: count('timeoutSec'),
  origin: code('origin', CHECK_ORIGINS),
})

export type ExtraCheck = v.InferOutput<typeof ExtraCheckSchema>

/** The full task: `tasks/<id>.json` without its lease token and bulky internals (ARCHITECTURE §5.1). */
export const TaskSchema = v.object({
  id: req('id', v.string(), ''),
  title: req('title', v.string(), ''),
  goal: req('goal', v.string(), ''),
  kind: code('kind', TASK_KINDS),
  priority: req('priority', v.number(), 100),
  acceptance: strings('acceptance'),
  element: text('element'),
  /** The element specification the task was planned under (`discovery.mjs` elementRevision). */
  elementRevision: text('elementRevision'),
  requirements: strings('requirements'),
  check: opt('check', v.nullable(CommandSchema), null),
  extraChecks: opt('extraChecks', v.array(ExtraCheckSchema), []),
  protected: strings('protected'),
  scope: strings('scope'),
  deps: strings('deps'),
  entry: opt('entry', v.nullable(CommandSchema), null),
  contract: opt('contract', v.nullable(v.object({ commit: text('commit'), files: strings('files') })), null),
  /** FLOW.md F15.3: a check naming files that exist nowhere; the task is held `check-missing`. */
  checkMissing: v.fallback(v.optional(v.nullable(v.object({ paths: strings('paths'), at: text('at') }))), undefined),
  origin: code('origin', TASK_ORIGINS),
  status: code('status', TASK_STATUSES),
  statusReason: opt('statusReason', v.string(), ''),
  tier: opt('tier', v.number(), 0),
  failedInTier: opt('failedInTier', v.number(), 0),
  verifyRounds: opt('verifyRounds', v.number(), 0),
  rebaseRetries: opt('rebaseRetries', v.number(), 0),
  attempts: items('attempts', AttemptSummarySchema),
  flags: strings('flags'),
  accepted: opt(
    'accepted',
    v.nullable(
      v.object({
        commit: req('commit', v.string(), ''),
        tree: text('tree'),
        base: text('base'),
        at: text('at'),
        receipt: text('receipt'),
      }),
    ),
    null,
  ),
  review: opt('review', v.nullable(v.object({ ackedAt: text('ackedAt') })), null),
  /** Present while the task is running; Ratchet's `lockToken` is deliberately not part of the schema. */
  lease: opt(
    'lease',
    v.nullable(v.object({ attempt: req('attempt', v.number(), 0), startedAt: text('startedAt') })),
    null,
  ),
  replacementTaskId: text('replacementTaskId'),
  /** The manager's last action on this task, as Ratchet stored it (shown as the manager's words). */
  managerAdvice: opt(
    'managerAdvice',
    v.nullable(
      v.object({
        kind: req('kind', v.string(), ''),
        reason: text('reason'),
        observation: text('observation'),
        approach: text('approach'),
        priority: count('priority'),
      }),
    ),
    null,
  ),
  testFixes: opt('testFixes', v.array(v.object({ n: count('n'), status: code('status', TEST_FIX_STATUSES) })), []),
  createdAt: text('createdAt'),
  updatedAt: text('updatedAt'),
  ...problem,
})

export type Task = v.InferOutput<typeof TaskSchema>

/** A question for a person: `escalations/<id>.json` plus the server's lane and summary. */
/**
 * What answering one of Ratchet's own decisions needs (lane D's `discovery.*` actions): the plan's draft
 * revision to approve, or an element's preserved presentation and how many numbered review criteria it has
 * (`ratchet discovery accept <element> <presentation> --criteria 1..n`).
 */
export const ClientDecisionSchema = v.variant('kind', [
  v.object({ kind: v.literal('plan'), revision: v.string() }),
  v.object({
    kind: v.literal('element'),
    element: v.string(),
    presentation: v.string(),
    /** The commit the preview was made on (Review opens that version); null when Ratchet recorded none. */
    commit: v.optional(v.nullable(v.string())),
    /** How many numbered review criteria the element has (`--criteria 1..n`). */
    criteria: v.number(),
    /** The criteria themselves, in order: what accepting confirms, one by one (`discovery accept`). */
    reviewCriteria: v.optional(v.array(v.string())),
    /** How the client can check them (`discovery show`, "How the client can check"). */
    reviewSteps: v.optional(v.array(v.string())),
  }),
])

export type ClientDecision = v.InferOutput<typeof ClientDecisionSchema>

/**
 * RS-3: the facts behind a question of the flow packages' kinds, read from the question's own record
 * (`context`), so that its card can say what it is about and what ends it without the record being opened.
 * Each shape is what the vendored Ratchet writes (`plan-refusals.mjs`, `batch.mjs` setAside, `goal-claim.mjs`,
 * `verifier.mjs` askAmbiguities).
 */
export const QuestionFactsSchema = v.variant('kind', [
  v.object({
    kind: v.literal('plan-refused'),
    /** Refused plans in a row when it was asked. */
    count: v.number(),
    /** The refused plans, oldest first: each task refused for its own reason (Ratchet's words), and how many fell with them. */
    plans: v.array(
      v.object({
        n: v.number(),
        roots: v.array(v.object({ taskId: v.string(), title: v.string(), detail: v.string() })),
        dependents: v.number(),
      }),
    ),
  }),
  v.object({
    kind: v.literal('foreign-set-aside'),
    /** Each commit taken out, and the branch it is kept on. */
    setAside: v.array(v.object({ commit: v.string(), author: v.string(), subject: v.string(), branch: v.string() })),
  }),
  v.object({
    kind: v.literal('goal-claim'),
    /** The plan that proposed no task. */
    plan: v.nullable(v.number()),
    /** The requirement audit that checked the claim; null when it could not run. */
    audit: v.nullable(v.number()),
    /** The requirements not working yet. */
    gaps: v.array(v.string()),
    /** How often they were shown to the planner before the owner was asked. */
    handbacks: v.number(),
  }),
  v.object({
    kind: v.literal('ambiguity'),
    /** The try whose reviewer could not decide. */
    attempt: v.nullable(v.number()),
  }),
  v.object({
    /**
     * Lane R's RS38-L1: a question of any kind (a baseline hold's is `infra`) whose record names work no task
     * made as where the full suite first fails (`batch.mjs`, reason `no-task` or `foreign`, with `foreign`).
     */
    kind: v.literal('suite-foreign'),
    foreign: v.array(v.object({ commit: v.string(), author: v.string(), subject: v.string() })),
  }),
])

export type QuestionFacts = v.InferOutput<typeof QuestionFactsSchema>

/** The kinds whose cards carry their own explanation, facts and remedy (RS-3). */
export const EXPLAINED_QUESTION_KINDS = ['plan-refused', 'foreign-set-aside', 'goal-claim', 'ambiguity'] as const

export type ExplainedQuestionKind = (typeof EXPLAINED_QUESTION_KINDS)[number]

export const QuestionSchema = v.object({
  id: req('id', v.string(), ''),
  kind: code('kind', [...QUESTION_KINDS, ...DECISION_KINDS]),
  taskId: text('taskId'),
  question: req('question', v.string(), ''),
  recommendation: text('recommendation'),
  status: code('status', ['open', 'resolved']),
  answer: text('answer'),
  createdAt: text('createdAt'),
  resolvedAt: text('resolvedAt'),
  /** Server-derived: whose question it is (RULINGS 14). */
  lane: opt('lane', v.picklist(QUESTION_LANES), 'operator'),
  /** Server-derived: a rule-based summary of at most two sentences (ARCHITECTURE §5.4). */
  summary: opt('summary', v.string(), ''),
  /** Server-derived: Ratchet counts it as open work (`activeEscalations`). */
  active: opt('active', v.boolean(), false),
  /** Server-derived: who resolved it, from the journal (`ui:owner`, `human`, `supervisor`), or null. */
  resolvedBy: text('resolvedBy'),
  /** Server-derived, on Ratchet's own plan and element decisions only: what answering it needs. */
  clientDecision: v.optional(v.fallback(v.nullable(ClientDecisionSchema), null)),
  /**
   * Server-derived (RS-1, ruling 39): the stop that opened this question is over while the question is still open
   * (an integrity or crash-loop question after `unhalt` on a release that leaves it open): show it as past, never
   * as waiting for the owner. Null while its cause stands, and for every other question.
   */
  causeEnded: v.optional(v.fallback(v.nullable(v.object({ at: v.string(), by: v.picklist(['unhalt']) })), null)),
  /** Server-derived, on the kinds of `EXPLAINED_QUESTION_KINDS`: the facts behind it (RS-3); null when unreadable. */
  facts: v.optional(v.fallback(v.nullable(QuestionFactsSchema), null)),
  ...problem,
})

export type Question = v.InferOutput<typeof QuestionSchema>

/** A question with its free-form context (served by REST and the `task` topic only; redacted). */
export const QuestionDetailSchema = v.object({
  ...QuestionSchema.entries,
  context: opt('context', v.unknown(), null),
})

export type QuestionDetail = v.InferOutput<typeof QuestionDetailSchema>
