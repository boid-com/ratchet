/**
 * Agent runs and their transcripts: the contract lane C owns (docs/plan/lane-c.md, C1).
 *
 * An `AgentRun` is one invocation of a Ratchet role (a worker try, a reviewer, a coach, a planner run, …)
 * or one operator-console session. An `AgentEvent` is one normalised thing that happened in its
 * conversation, whatever runtime produced it (DSH, Claude Code, Codex). The server builds both from files
 * (ARCHITECTURE §6); nothing here is stored by Ratchet itself.
 *
 * Facts travel as codes; their words live in `words.ts` (ruling 10). Our wire messages are strict: every
 * field below is always present unless it is marked optional, and "not reported" is `null`, never zero.
 */
import * as v from 'valibot'

// ---------------------------------------------------------------------------------------------------------
// Closed vocabularies

/**
 * The role of a run, named by the purpose word of its working directory (research 03 §1.1), which is finer
 * than Ratchet's `RATCHET_ROLE`. `console` is an operator console (this server's, or a DSH session the
 * operator ran in the project repository).
 */
export const RUN_ROLES = [
  'worker',
  'verify',
  'canary',
  'coach',
  'plan',
  'sizing',
  'checkreview',
  'testfix',
  'testfix-review',
  'audit',
  'manager',
  'discovery',
  'probe',
  'console',
] as const
export const RunRoleSchema = v.picklist(RUN_ROLES)
export type RunRole = v.InferOutput<typeof RunRoleSchema>

/** Roles that must never receive guidance: judges keep their independence (GDN-7, research 03 §5.5). */
export const UNSTEERABLE_ROLES: readonly RunRole[] = ['verify', 'canary', 'testfix-review', 'audit']

/** The agent program behind a run. `command` is any other configured command (scripted agents, tools). */
export const RUNTIMES = ['dsh', 'claude', 'codex', 'command'] as const
export const RuntimeSchema = v.picklist(RUNTIMES)
export type Runtime = v.InferOutput<typeof RuntimeSchema>

/**
 * Where events come from.
 *
 * - `dsh-session`: the DSH session log (`session.v4.jsonl.zstd`), complete and timed. The display source
 *   for DSH runs (ruling 15).
 * - `dsh-json`: Ratchet's copy of `dsh --json` (`worker.out`), lossy; announces the session; fallback.
 * - `claude-stream`: Claude Code `--output-format stream-json` captured by Ratchet as `<role>.out`.
 * - `claude-jsonl`: Claude Code's own session file under `~/.claude/projects/`.
 * - `codex-exec-text`: the stderr log of `codex exec` captured as `<role>.err`.
 * - `plain-text`: any other text output (a `text`-format command runner), one block.
 * - `console`: this server's operator console.
 */
export const SOURCE_KINDS = [
  'dsh-session',
  'dsh-json',
  'claude-stream',
  'claude-jsonl',
  'codex-exec-text',
  'plain-text',
  'console',
] as const
export const SourceKindSchema = v.picklist(SOURCE_KINDS)
export type SourceKind = v.InferOutput<typeof SourceKindSchema>

/** What a source lacks, stated in the transcript header (AGT-5). */
export const SOURCE_LIMITS = [
  /** No time on events; times shown are when this server first saw them, or none. */
  'no-timestamps',
  /** Long strings were cut by the runtime (`dsh --json`: 8 KiB per string, 32 KiB per line). */
  'strings-cut',
  /** The brief, harness context and operator messages are not in this source. */
  'no-input-messages',
  /** The runtime does not record reasoning. */
  'no-reasoning',
  /** The runtime keeps reasoning but not its text (Claude stores a signature only). */
  'reasoning-hidden',
  /** Tool calls carry no ids; a result is paired with the call before it. */
  'no-call-ids',
  /** Blocks are recovered from a human-readable log; command output can imitate a block marker. */
  'reconstructed',
  /** Only one token total for the whole run. */
  'total-tokens-only',
  /** No token or cost figures at all. */
  'no-usage',
  /** Only the agent's final message was kept. */
  'final-text-only',
  /** Ratchet capped the captured output (`limits.maxOutputBytes`); the middle is missing. */
  'output-capped',
] as const
export const SourceLimitSchema = v.picklist(SOURCE_LIMITS)
export type SourceLimit = v.InferOutput<typeof SourceLimitSchema>

/** Whether a run is still going. `unknown`: no end recorded and nothing says it is running. */
export const RUN_STATUSES = ['running', 'finished', 'unknown'] as const
export const RunStatusSchema = v.picklist(RUN_STATUSES)
export type RunStatus = v.InferOutput<typeof RunStatusSchema>

/** How the process ended, in Ratchet's own terms (runner result `ended`, research 03 §1.7). */
export const RUN_ENDINGS = ['normal', 'abnormal', 'killed'] as const
export const RunEndingSchema = v.picklist(RUN_ENDINGS)
export type RunEnding = v.InferOutput<typeof RunEndingSchema>

/**
 * Bulky fixed blocks the viewer collapses with their size (AGT-4): the brief or role prompt, and the
 * harness context every DSH session starts with.
 */
export const FIXED_BLOCKS = [
  'brief',
  'prompt',
  'system-prompt',
  'agent-instructions',
  'skill-catalog',
  'tool-schemas',
  'runtime-context',
] as const
export const FixedBlockSchema = v.picklist(FIXED_BLOCKS)
export type FixedBlock = v.InferOutput<typeof FixedBlockSchema>

/**
 * Who a message comes from, in the terms the viewer needs.
 *
 * - `brief`: the task brief or role prompt Ratchet gave the agent.
 * - `operator`: guidance from a person (this interface, `ratchet task tell`), AGT-6.
 * - `steer`: an automatic in-run message from a plugin (`ratchet-gate`, `tool-call-autocorrect`).
 * - `harness`: context the runtime adds (system prompt, AGENTS.md, skills, time, job notices).
 * - `model`: the agent itself.
 */
export const MESSAGE_ORIGINS = ['brief', 'operator', 'steer', 'harness', 'model'] as const
export const MessageOriginSchema = v.picklist(MESSAGE_ORIGINS)
export type MessageOrigin = v.InferOutput<typeof MessageOriginSchema>

// ---------------------------------------------------------------------------------------------------------
// Runs

/**
 * Token and cost figures. Every number is `null` when the runtime did not report it ("not reported" in the
 * interface), never 0. `inputTokens` is uncached input only, for every runtime (Codex counts cached input
 * inside its input figure; the parser subtracts it).
 */
export const UsageSchema = v.object({
  inputTokens: v.nullable(v.number()),
  cacheReadTokens: v.nullable(v.number()),
  cacheWriteTokens: v.nullable(v.number()),
  outputTokens: v.nullable(v.number()),
  totalTokens: v.nullable(v.number()),
  usd: v.nullable(v.number()),
})
export type Usage = v.InferOutput<typeof UsageSchema>

/** What a whole run used. Tool counts are `null` when the source cannot count them. */
export const RunUsageSchema = v.object({
  ...UsageSchema.entries,
  toolCalls: v.nullable(v.number()),
  toolErrors: v.nullable(v.number()),
  /** `usd` is Ratchet's budget estimate (a `text` runner reports no cost), not the provider's bill. */
  usdEstimated: v.boolean(),
})
export type RunUsage = v.InferOutput<typeof RunUsageSchema>

/** One file a run's transcript can be read from. */
export const RunSourceSchema = v.object({
  kind: SourceKindSchema,
  /** Absolute path on the server's host. */
  path: v.string(),
  bytes: v.number(),
  /** ISO time of the file's last change. */
  modifiedAt: v.string(),
  /** The source the run's events are taken from. Exactly one source of a run is primary. */
  primary: v.boolean(),
  limits: v.array(SourceLimitSchema),
})
export type RunSource = v.InferOutput<typeof RunSourceSchema>

export const AgentRunSchema = v.object({
  /** Stable, URL-safe id; see `taskRunId`, `recordRunId`, `sessionRunId`. */
  id: v.string(),
  project: v.string(),
  role: RunRoleSchema,
  /** The purpose word of the working directory as Ratchet wrote it. */
  purpose: v.string(),
  taskId: v.nullable(v.string()),
  /** The try (Ratchet's attempt); 0 for per-task side runs (sizing, check review, test fix). */
  attempt: v.nullable(v.number()),
  /** The record number: `plans/<n>`, `manager/<n>`, `audits/<n>`, `canary/<n>`, `testfix-<n>`, `checkreview-<n>`. */
  record: v.nullable(v.number()),
  /** Canary half (`defect`, `correct`); otherwise null. */
  variant: v.nullable(v.string()),
  runtime: v.nullable(RuntimeSchema),
  /** `config.runners` key. */
  runner: v.nullable(v.string()),
  model: v.nullable(v.string()),
  /** The runtime's session id: DSH `session-<uuid>`, Claude session uuid, Codex session id (may dangle). */
  sessionId: v.nullable(v.string()),
  /** The agent's working directory, and its basename `<task>.a<n>.<purpose>.<hex>` (the join key). */
  cwd: v.nullable(v.string()),
  startedAt: v.nullable(v.string()),
  endedAt: v.nullable(v.string()),
  /** The role's time limit, for "elapsed against limit". */
  limitSeconds: v.nullable(v.number()),
  status: RunStatusSchema,
  ended: v.nullable(RunEndingSchema),
  killReason: v.nullable(v.string()),
  /**
   * What the run decided or what became of it, as Ratchet's code: an attempt outcome for a worker
   * (`accepted`, `verify-fail`, …), a decision for a reviewer (`verified`, …), a result for a planner,
   * manager, auditor or coach. `null` while running or when nothing recorded it.
   */
  outcome: v.nullable(v.string()),
  usage: RunUsageSchema,
  /** Guidance reached this run while it ran (GDN-5). */
  steered: v.boolean(),
  sources: v.array(RunSourceSchema),
})
export type AgentRun = v.InferOutput<typeof AgentRunSchema>

// ---------------------------------------------------------------------------------------------------------
// Events

/**
 * Fields every event has.
 *
 * - `id` is stable across re-reads: `<source>:<run>:<seq>`, with `.<part>` when one source record yields
 *   several events.
 * - `seq` is the position of the source record the event came from (line index of a line source, with the
 *   DSH session header at 0; block index of a Codex log). Strictly increasing over records; all parts of one
 *   record share it. Pages are cut between records: `after=<seq>` returns events with a greater `seq`.
 * - `ts` is the source's own time; `tsObserved` is when this server first saw the event live, for sources
 *   without time. Both may be null (the viewer says so).
 */
const eventBase = {
  id: v.string(),
  run: v.string(),
  source: SourceKindSchema,
  seq: v.number(),
  part: v.number(),
  ts: v.nullable(v.string()),
  tsObserved: v.nullable(v.string()),
  turn: v.nullable(v.number()),
  step: v.nullable(v.number()),
  /** Set for events of a sub-agent / side chain: the tool call that started it. */
  parentCallId: v.nullable(v.string()),
  /** The runtime cut this event's content (`dsh --json` caps). */
  truncated: v.boolean(),
  /** Characters this server left out of a long text (the full text stays in the source file). */
  cut: v.number(),
}

export const RunStartEventSchema = v.object({
  ...eventBase,
  kind: v.literal('run.start'),
  model: v.nullable(v.string()),
  provider: v.nullable(v.string()),
  effort: v.nullable(v.string()),
  sandbox: v.nullable(v.string()),
  approval: v.nullable(v.string()),
  cwd: v.nullable(v.string()),
  sessionId: v.nullable(v.string()),
  /** Version of the runtime program when it says (`codex` v0.164.0, Claude Code 2.1.316). */
  version: v.nullable(v.string()),
})

export const MessageEventSchema = v.object({
  ...eventBase,
  kind: v.literal('message'),
  role: v.picklist(['system', 'developer', 'user', 'assistant']),
  origin: MessageOriginSchema,
  /** The runtime's own name for the message's source (DSH `source.kind`: `operator-guidance`, …). */
  sourceKind: v.nullable(v.string()),
  /** A bulky fixed block the viewer collapses, with `chars` as its size. */
  fixed: v.nullable(FixedBlockSchema),
  text: v.string(),
  /** Length of the whole text, including any part left out (`cut`). */
  chars: v.number(),
})

export const ReasoningEventSchema = v.object({
  ...eventBase,
  kind: v.literal('reasoning'),
  /** `null` with `hidden` when the runtime kept no readable text. */
  text: v.nullable(v.string()),
  hidden: v.boolean(),
})

export const ToolCallEventSchema = v.object({
  ...eventBase,
  kind: v.literal('tool.call'),
  callId: v.nullable(v.string()),
  name: v.string(),
  /** Parsed arguments when they were JSON, otherwise the raw text. */
  input: v.unknown(),
  /** One line for the collapsed row: the command, path, pattern or query (`→ bash  npm test`). */
  summary: v.string(),
})

export const ToolResultEventSchema = v.object({
  ...eventBase,
  kind: v.literal('tool.result'),
  callId: v.nullable(v.string()),
  /** Tool name of the matching call when known. */
  name: v.nullable(v.string()),
  isError: v.boolean(),
  text: v.string(),
  error: v.nullable(
    v.object({ name: v.nullable(v.string()), code: v.nullable(v.string()), reason: v.nullable(v.string()) }),
  ),
  exitCode: v.nullable(v.number()),
  durationMs: v.nullable(v.number()),
  /** The source lost the result; this event only closes the call (the run moved on or ended). */
  lost: v.boolean(),
  /**
   * When the source does not say which call this is the result of (`callId` null): the calls that were
   * running then, one of which it is (a Codex text log with commands in parallel). Empty otherwise.
   */
  candidates: v.array(v.string()),
})

export const UsageEventSchema = v.object({
  ...eventBase,
  kind: v.literal('usage'),
  scope: v.picklist(['step', 'turn', 'run']),
  ...UsageSchema.entries,
  model: v.nullable(v.string()),
})

export const PhaseEventSchema = v.object({
  ...eventBase,
  kind: v.literal('phase'),
  name: v.picklist(['turn.start', 'step.start', 'step.end', 'turn.end']),
  /** For `turn.end`: `completed`, `max-tokens`, `aborted`, `error`, `blocked`, … */
  reason: v.nullable(v.string()),
})

export const RunEndEventSchema = v.object({
  ...eventBase,
  kind: v.literal('run.end'),
  /** The runtime's statement of how the run ended (`completed`, `error`, `max-tokens`, …). */
  reason: v.nullable(v.string()),
  finalText: v.nullable(v.string()),
  exitCode: v.nullable(v.number()),
})

/** The agent's own task list (DSH `todo/write`). */
export const TodoEventSchema = v.object({
  ...eventBase,
  kind: v.literal('todo'),
  items: v.array(v.object({ text: v.string(), status: v.string() })),
})

/**
 * The runtime shortened its context. `prune` hides earlier tool results from the model (the transcript
 * keeps them); `summary` carries the summary text that replaced older turns.
 */
export const CompactionEventSchema = v.object({
  ...eventBase,
  kind: v.literal('compaction'),
  phase: v.picklist(['start', 'summary', 'end', 'prune']),
  text: v.nullable(v.string()),
  /** For `prune`: the `seq` of the events whose content the model no longer sees. */
  prunedSeqs: v.array(v.number()),
  prunedTokens: v.nullable(v.number()),
})

/** A permission question inside the runtime and its answer. */
export const ApprovalEventSchema = v.object({
  ...eventBase,
  kind: v.literal('approval'),
  phase: v.picklist(['asked', 'decided']),
  callId: v.nullable(v.string()),
  toolName: v.nullable(v.string()),
  detail: v.nullable(v.string()),
})

/** Something in the source that is worth a line but has no richer shape (a title, a job notice). */
export const MetaEventSchema = v.object({
  ...eventBase,
  kind: v.literal('meta'),
  name: v.string(),
  detail: v.string(),
})

/**
 * Something went wrong: a span of the source that could not be parsed (`raw` is that span, masked and cut;
 * parsing went on), or an error the runtime itself reported (`raw` null).
 */
export const ErrorEventSchema = v.object({
  ...eventBase,
  kind: v.literal('error'),
  message: v.string(),
  raw: v.nullable(v.string()),
})

export const AgentEventSchema = v.variant('kind', [
  RunStartEventSchema,
  MessageEventSchema,
  ReasoningEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  UsageEventSchema,
  PhaseEventSchema,
  RunEndEventSchema,
  TodoEventSchema,
  CompactionEventSchema,
  ApprovalEventSchema,
  MetaEventSchema,
  ErrorEventSchema,
])
export type AgentEvent = v.InferOutput<typeof AgentEventSchema>
export type AgentEventKind = AgentEvent['kind']
/** The event of one kind: `EventOf<'tool.call'>`. */
export type EventOf<K extends AgentEventKind> = Extract<AgentEvent, { kind: K }>

/** Longest text one event carries; the rest stays in the source file and `cut` says how much. */
export const EVENT_TEXT_LIMIT = 256 * 1024

// ---------------------------------------------------------------------------------------------------------
// Pages and queries

/** `GET /api/projects/:p/runs/:run/events?after=&before=&limit=` and the `run` topic's snapshot. */
export const RunEventsPageSchema = v.object({
  run: AgentRunSchema,
  events: v.array(AgentEventSchema),
  /** More events exist before the first / after the last event of this page. */
  more: v.object({ before: v.boolean(), after: v.boolean() }),
})
export type RunEventsPage = v.InferOutput<typeof RunEventsPageSchema>

/**
 * `GET /api/projects/:p/runs/:run/guidance-words` (follow-up item 4, lane G): for each operator's message
 * delivered in the run, the worker's own sentences after it that name it (by its id, its try code, or as the
 * operator's guidance), quoted as written with the event they come from. A quote, never a verdict.
 */
export const GuidanceWordsSchema = v.object({
  run: v.string(),
  words: v.array(
    v.object({
      guidanceId: v.string(),
      /** At most three: the first and the last ones (where a worker reports what it did with it). */
      quotes: v.array(v.object({ eventId: v.string(), text: v.string() })),
      /** Further sentences that name it, not quoted. */
      more: v.number(),
    }),
  ),
})
export type GuidanceWords = v.InferOutput<typeof GuidanceWordsSchema>

/** `GET /api/projects/:p/runs` filters (AGT-7). Every filter is optional; values combine with AND. */
export const RunQuerySchema = v.object({
  role: v.optional(v.array(RunRoleSchema)),
  task: v.optional(v.string()),
  runtime: v.optional(v.array(RuntimeSchema)),
  status: v.optional(v.array(RunStatusSchema)),
  outcome: v.optional(v.array(v.string())),
  /** ISO times; a run matches when it overlaps the window. */
  from: v.optional(v.string()),
  to: v.optional(v.string()),
})
export type RunQuery = v.InferOutput<typeof RunQuerySchema>

/** A finished try with no worker run on disk (aborted or failed before its agent started). */
export const TryWithoutRunSchema = v.object({
  taskId: v.string(),
  attempt: v.number(),
  outcome: v.nullable(v.string()),
})
export type TryWithoutRun = v.InferOutput<typeof TryWithoutRunSchema>

/** `GET /api/projects/:p/runs`: running runs first, then newest first. */
export const RunListSchema = v.object({ runs: v.array(AgentRunSchema), triesWithoutRun: v.array(TryWithoutRunSchema) })
export type RunList = v.InferOutput<typeof RunListSchema>

/**
 * `GET /api/projects/:p/tasks/:task/attempts/:n/files/:name?from=`: one evidence file of a try as text,
 * masked, from byte `from` to `to` (at most 512 KB per request; `to < bytes` means there is more).
 */
export const EvidenceFileSchema = v.object({
  name: v.string(),
  bytes: v.number(),
  from: v.number(),
  to: v.number(),
  text: v.string(),
  modifiedAt: v.string(),
})
export type EvidenceFile = v.InferOutput<typeof EvidenceFileSchema>

/**
 * `GET /api/projects/:p/tasks/:task/attempts/:n/files`: the plain names in the try's evidence directory, or
 * null when the directory is not there (never written, or cleared by Ratchet).
 */
export const EvidenceListSchema = v.object({ names: v.nullable(v.array(v.string())) })
export type EvidenceList = v.InferOutput<typeof EvidenceListSchema>

// ---------------------------------------------------------------------------------------------------------
// Run ids. Task ids cannot contain a dot (research 01 §1.2), so dots separate the fields unambiguously.

/**
 * The id of a task-scoped run: `T0073.a1.worker`, `T0072.a2.coach`, `T0016.a0.sizing`, `T0016.a0.testfix.1`.
 * A repeated reviewer of the same try has the same id: Ratchet overwrites its capture (ruling 16).
 */
export function taskRunId(taskId: string, attempt: number, purpose: string, record: number | null = null): string {
  return record === null ? `${taskId}.a${attempt}.${purpose}` : `${taskId}.a${attempt}.${purpose}.${record}`
}

/** The id of a project-level run: `plan.94`, `manager.24`, `audit.8`, `canary.2.defect`. */
export function recordRunId(purpose: string, record: number, variant: string | null = null): string {
  return variant === null ? `${purpose}.${record}` : `${purpose}.${record}.${variant}`
}

/** The id of a run known only by its session: an operator console, a discovery draft. */
export function sessionRunId(role: 'console' | 'discovery', sessionId: string): string {
  return `${role}.${sessionId}`
}

/** The worker run of a try, the run most screens link to. */
export function workerRunId(taskId: string, attempt: number): string {
  return taskRunId(taskId, attempt, 'worker')
}

/** The id of one event (`<source>:<run>:<seq>[.<part>]`). */
export function eventId(source: SourceKind, run: string, seq: number, part = 0): string {
  return part === 0 ? `${source}:${run}:${seq}` : `${source}:${run}:${seq}.${part}`
}
