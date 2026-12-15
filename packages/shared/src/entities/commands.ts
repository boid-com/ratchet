/**
 * Changing a project: commands, the action catalogue, capabilities, guidance and the audit log
 * (ARCHITECTURE §7, §14; PRODUCT NOW-7, NOW-12, WRK-4…8, GDN-1…5, DIR-1, ACT-2/3, SEC-3).
 *
 * Owned by lane D. The server's catalogue (`packages/server/src/commands/catalogue.ts`) maps each action
 * named here to one Ratchet CLI invocation; this file holds what both ends must agree on: the names, the
 * parameter schemas (the client validates a form with the same schema the server enforces), the lock
 * class, the capability an action needs and the states a command goes through. Our own wire shapes are
 * strict (ruling 8).
 */
import * as v from 'valibot'

// ---------------------------------------------------------------------------------------------
// Identifiers and small vocabularies
// ---------------------------------------------------------------------------------------------

/** A Ratchet task id (`ledger.mjs`: `[A-Za-z0-9_-]{1,32}`). */
export const TaskIdSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,32}$/, 'not a task id'))

/** A Ratchet escalation (question) id, for example `E0040`. */
export const QuestionIdSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a question id'))

/** An id in Ratchet's product discovery: a question (`scope`), an element (`level-editor`). */
export const DiscoveryIdSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'not a discovery id'))

/** The hash Ratchet gives a plan revision or a preview: a decision names the exact one the user saw. */
export const DiscoveryHashSchema = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/, 'not a revision hash'))

/** A reviewer-added check id, for example `V3`. */
export const CheckIdSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,32}$/, 'not a check id'))

/** A guidance entry id as Ratchet stores it in the task record (CORE-3). */
export const GuidanceIdSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a guidance id'))

/**
 * Who acted (ruling 24): `ui:<name>` for this interface, anything else for other operators as Ratchet
 * recorded them. Ratchet's own rule for `--by` (CORE-1): 1–64 characters of `[A-Za-z0-9 ._@:-]`.
 */
export const ActorSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9 ._@:-]{1,64}$/, 'not an actor name'))

/**
 * How a command relates to the supervisor lock (research 02 §1.2).
 * - `lock`: waits behind a running cycle; run one at a time per project, in order.
 * - `no-lock`: one sealed write that takes effect at once, even while a cycle runs.
 */
export const LOCK_CLASSES = ['lock', 'no-lock'] as const
export type LockClass = (typeof LOCK_CLASSES)[number]

/**
 * Life of a command (ARCHITECTURE §5.2, §7.1).
 * - `queued`: stored, not started (lock-taking commands wait their turn here).
 * - `waiting-lock`: its turn has come and the supervisor lock is busy; retried when the lock frees.
 * - `running`: a Ratchet process for it is running now.
 * - `done`: Ratchet ran it; see `result.outcome` (`ok`, or `no` when the command ran and the answer is no).
 * - `failed`: not done: refused by Ratchet, stale, interrupted or an internal error; see `result`.
 * - `cancelled`: removed by the user before it started.
 */
export const COMMAND_STATES = ['queued', 'waiting-lock', 'running', 'done', 'failed', 'cancelled'] as const
export type CommandState = (typeof COMMAND_STATES)[number]

/** States in which a command is still to run (it can be cancelled or edited in `queued` and `waiting-lock`). */
export const PENDING_COMMAND_STATES: readonly CommandState[] = ['queued', 'waiting-lock', 'running']

/**
 * What came of running a command, from Ratchet's exit code and `--json` document (research 02 §1.1).
 * - `ok` (exit 0)
 * - `no` (exit 4): the command ran and the answer is no; it may have changed state (`task add` stores
 *   a task the contract gate rejected)
 * - `refused` (exit 3): nothing changed (bad arguments, unknown id, illegal transition, precondition)
 * - `lock-busy` (exit 3, `E_LOCK_BUSY`): the lock was not free in time; the queue retries
 * - `stopped` (exit 2): the supervisor is halted or paused, or this command found the state changed
 *   outside Ratchet and halted it (`E_HALTED_INTEGRITY`)
 * - `interrupted` (exit 5): stopped by a signal; Ratchet prints no document
 * - `internal` (exit 1, or anything unexpected)
 * - `stale`: not run, because its target changed after the user saw it (NOW-3)
 * - `blocked`: not run, because this server may not run it (observe-only project, missing capability)
 */
export const COMMAND_OUTCOMES = [
  'ok',
  'no',
  'refused',
  'lock-busy',
  'stopped',
  'interrupted',
  'internal',
  'stale',
  'blocked',
] as const
export type CommandOutcome = (typeof COMMAND_OUTCOMES)[number]

export const CommandResultSchema = v.strictObject({
  outcome: v.picklist(COMMAND_OUTCOMES),
  /** The process's exit code; null when no process ran. */
  exitCode: v.nullable(v.number()),
  /** Ratchet's error code (`E_TRANSITION`, …) or our own (`stale`, `observe-only`); null on success. */
  code: v.nullable(v.string()),
  /** Ratchet's message, kept verbatim (redacted), or ours. */
  message: v.nullable(v.string()),
  /** The `--json` document Ratchet printed, redacted; null when there was none. */
  document: v.nullable(v.unknown()),
  /** The last lines Ratchet wrote on stderr, redacted. */
  stderrTail: v.string(),
  /** Wall time of the process in milliseconds; null when no process ran. */
  ms: v.nullable(v.number()),
})
export type CommandResult = v.InferOutput<typeof CommandResultSchema>

/** An entity a command concerns: used for ordering (ruling 23), staleness (NOW-3) and pending state in views. */
export const CommandTargetSchema = v.strictObject({
  kind: v.picklist(['project', 'task', 'question', 'directives', 'config', 'goal', 'planner', 'manager']),
  id: v.nullable(v.string()),
})
export type CommandTarget = v.InferOutput<typeof CommandTargetSchema>

/** What a waiting command waits for (NOW-7). */
export const WaitingForSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('lock'),
    holderPid: v.nullable(v.number()),
    holderMode: v.nullable(v.picklist(['tick', 'cli'])),
    since: v.nullable(v.string()),
  }),
  v.strictObject({ kind: v.literal('command'), commandId: v.string() }),
  /**
   * Ratchet's own inbox holds it (FL-1, capability `commands.inbox`): the running cycle applies it at its next
   * safe point, or, `deferred`, once the try of its task has ended. Its request id is the command's own id.
   */
  v.strictObject({
    kind: v.literal('inbox'),
    request: v.string(),
    deferred: v.boolean(),
    since: v.nullable(v.string()),
  }),
])
export type WaitingFor = v.InferOutput<typeof WaitingForSchema>

// ---------------------------------------------------------------------------------------------
// Action parameters (one schema per action; the client and the server use the same one)
// ---------------------------------------------------------------------------------------------

/** The most a goal may be as sent: Ratchet reads a goal file up to 64 KiB, and checks its own limit itself. */
const GOAL_MAX_BYTES = 64 * 1024
const text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1, 'must not be empty'), v.maxLength(max))
const globList = v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))), v.maxLength(64))
const taskIdList = v.pipe(v.array(TaskIdSchema), v.minLength(1), v.maxLength(200))
/**
 * A list `task edit` replaces. Ratchet's `task edit` has no way to empty one (only the dependencies, with
 * `--no-deps`), so an empty list is refused here rather than silently left unchanged.
 */
const replacedList = <TItem extends v.GenericSchema>(item: TItem, what: string) =>
  v.pipe(
    v.array(item),
    v.minLength(1, `${what} cannot be emptied by an edit (Ratchet has no option for it); leave it out to keep it`),
    v.maxLength(64),
  )

/** The shortest and longest time between scheduled cycles this interface sets (Ratchet's default is 60 s). */
export const SCHEDULE_MIN_SEC = 60
export const SCHEDULE_MAX_SEC = 86_400

/** Longest guidance message Ratchet stores (CORE-3). */
export const GUIDANCE_MAX_CHARS = 2000
/** Longest note Ratchet accepts (`notes.mjs`). */
export const NOTE_MAX_CHARS = 4000
/** Longest `LESSONS.md` Ratchet accepts (`lessons.mjs`). */
export const LESSONS_MAX_CHARS = 20000

/**
 * Configuration keys the interface may change (SET-1). Deliberately an allow-list: keys that would weaken
 * a gate (`verification.*`, `monitor.trespass`, `limits.onTamper`, `roles.verifier`, protected paths) are
 * not offered (SEC-3). `roles.auditor` may be set to none: the audit judges the whole project and advises
 * (`auditor.mjs`, DESIGN §7.6); no task waits for it, so it is not a gate.
 */
export const CONFIG_KEYS = [
  'tick.maxSeconds',
  'tick.maxAttempts',
  'limits.attemptSeconds',
  'parallel.max',
  'parallel.inFlight',
  'plan.auto',
  'plan.readyTarget',
  'plan.maxPending',
  'manager.intervalMinutes',
  'budget.frontier.maxCallsPerDay',
  'budget.frontier.maxUsdPerDay',
  'roles.worker',
  'roles.planner',
  'roles.manager',
  'roles.coach',
  'roles.auditor',
  // RS-3 (round RS): options of FL-12 to FL-17 Settings shows and edits where the project's Ratchet has them.
  'plan.maxRefusedPlans',
  'goalClaims.mode',
  'requirementLinks.mode',
  'limits.onOutsideEdit',
  'limits.onCrashLoop',
  'project.regression.onForeign',
  'agentCommands.contain',
  'notify.haltRepeatMinutes',
  'notify.stallMinutes',
] as const
export type ConfigKey = (typeof CONFIG_KEYS)[number]

/** Every action and its parameters. Keys are the action names. */
export const ACTION_PARAMS = {
  // Questions (NOW-2). `follow`: what happens to the task besides recording the ruling.
  'question.answer': v.strictObject({
    questionId: QuestionIdSchema,
    answer: text(8000),
    follow: v.picklist(['none', 'retry', 'withdraw', 'apply-fix']),
  }),
  // Ratchet's own decisions for the user (ruling 14): product discovery questions, the plan, a preview.
  'discovery.answer': v.strictObject({ questionId: DiscoveryIdSchema, answer: text(8000) }),
  'discovery.approve': v.strictObject({ revision: DiscoveryHashSchema, confirmation: text(2000) }),
  // `criteria`: the numbers of the element's review criteria the user confirmed; Ratchet wants every one.
  'discovery.accept': v.strictObject({
    elementId: DiscoveryIdSchema,
    presentation: DiscoveryHashSchema,
    criteria: v.pipe(v.array(v.pipe(v.number(), v.integer(), v.minValue(1))), v.minLength(1), v.maxLength(100)),
    feedback: text(8000),
  }),
  'discovery.feedback': v.strictObject({
    elementId: DiscoveryIdSchema,
    presentation: DiscoveryHashSchema,
    feedback: text(8000),
  }),
  // Run controls (NOW-12).
  'run.pause': v.strictObject({}),
  'run.resume': v.strictObject({}),
  'run.stop': v.strictObject({ reason: text(500) }),
  'run.restart': v.strictObject({}),
  // Notes, directives, configuration (DIR-1, DIR-4, SET-1).
  'note.add': v.strictObject({ text: text(NOTE_MAX_CHARS) }),
  'lessons.add': v.strictObject({ text: text(NOTE_MAX_CHARS) }),
  'lessons.set': v.strictObject({ text: v.pipe(v.string(), v.maxLength(LESSONS_MAX_CHARS)) }),
  // Sent as typed: Ratchet keeps a leading blank line and only normalises the end (lessons.mjs setDecisions).
  'decisions.set': v.strictObject({
    text: v.pipe(
      v.string(),
      v.check((text) => text.trim() !== '', 'the standing decisions cannot be empty'),
      v.maxLength(LESSONS_MAX_CHARS),
    ),
  }),
  'config.set': v.strictObject({ key: v.picklist(CONFIG_KEYS), value: v.unknown() }),
  // The schedule (SET-4): Ratchet's own timer; seconds between cycles, Ratchet's default when absent.
  'schedule.start': v.strictObject({
    intervalSec: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(SCHEDULE_MIN_SEC), v.maxValue(SCHEDULE_MAX_SEC)),
    ),
  }),
  'schedule.stop': v.strictObject({}),
  // Tasks that exist today (WRK-6, WRK-8).
  'task.add': v.strictObject({
    id: v.optional(TaskIdSchema),
    title: text(200),
    goal: text(8000),
    check: text(2000),
    accept: v.optional(v.pipe(v.array(text(2000)), v.maxLength(50))),
    scope: v.optional(globList),
    protect: v.optional(globList),
    deps: v.optional(v.pipe(v.array(TaskIdSchema), v.maxLength(50))),
    /** Requirements and the product element it serves (`--requirement`, `--element`; lane E, WRK-8). */
    requirements: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/))), v.maxLength(50))),
    element: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/))),
    priority: v.optional(v.pipe(v.number(), v.integer())),
    timeoutSec: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    contractRef: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9._/@{}^~-]{1,200}$/, 'not a git ref'))),
  }),
  // `{ all: true }` is resolved by the server to the explicit ids when the command is queued (ruling 23).
  'task.approve': v.union([v.strictObject({ taskIds: taskIdList }), v.strictObject({ all: v.literal(true) })]),
  'task.withdraw': v.strictObject({ taskId: TaskIdSchema }),
  'task.retry': v.strictObject({ taskId: TaskIdSchema }),
  'task.replace': v.strictObject({ taskId: TaskIdSchema, replacementId: TaskIdSchema }),
  'task.drop-check': v.strictObject({ taskId: TaskIdSchema, checkId: CheckIdSchema }),
  'review.acknowledge': v.union([v.strictObject({ taskIds: taskIdList }), v.strictObject({ all: v.literal(true) })]),
  'plan.run': v.strictObject({}),
  'sync.run': v.strictObject({}),
  // Core additions (CORE-2…CORE-6); offered only where the project's Ratchet has the capability.
  'task.priority': v.strictObject({ taskId: TaskIdSchema, priority: v.pipe(v.number(), v.integer()) }),
  'task.edit': v.strictObject({
    taskId: TaskIdSchema,
    title: v.optional(text(200)),
    goal: v.optional(text(8000)),
    accept: v.optional(replacedList(text(2000), 'The acceptance statements')),
    scope: v.optional(replacedList(v.pipe(v.string(), v.minLength(1), v.maxLength(512)), 'The scope')),
    protect: v.optional(replacedList(v.pipe(v.string(), v.minLength(1), v.maxLength(512)), 'The protected paths')),
    // An empty list is `--no-deps`.
    deps: v.optional(v.pipe(v.array(TaskIdSchema), v.maxLength(50))),
    requirements: v.optional(replacedList(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/)), 'The requirements')),
    priority: v.optional(v.pipe(v.number(), v.integer())),
  }),
  'task.hold': v.strictObject({ taskId: TaskIdSchema, reason: text(500) }),
  'task.release': v.strictObject({ taskId: TaskIdSchema }),
  'task.tell': v.strictObject({ taskId: TaskIdSchema, text: text(GUIDANCE_MAX_CHARS) }),
  'task.tell.clear': v.strictObject({ taskId: TaskIdSchema, guidanceId: v.optional(GuidanceIdSchema) }),
  // The try the user saw running: Ratchet refuses the cancel if another one runs by then (CORE-6 `--attempt`).
  'task.cancel': v.strictObject({
    taskId: TaskIdSchema,
    attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
    reason: text(500),
    hold: v.optional(v.boolean()),
  }),
  'plan.guidance': v.strictObject({ text: text(GUIDANCE_MAX_CHARS) }),
  'manager.now': v.strictObject({ note: v.optional(text(GUIDANCE_MAX_CHARS)) }),
  // Always approved too (`goal set --approve`): the goal editor replaces the goal in force. Sent as typed, so
  // the goal written is the one whose difference the user read; Ratchet refuses more than `brief.goalMaxChars`.
  'goal.set': v.strictObject({
    text: v.pipe(
      v.string(),
      v.check((text) => text.trim() !== '', 'the goal cannot be empty'),
      v.maxLength(GOAL_MAX_BYTES),
    ),
  }),
} as const satisfies Record<string, v.GenericSchema>

export type ActionName = keyof typeof ACTION_PARAMS
export const ACTION_NAMES = Object.keys(ACTION_PARAMS) as ActionName[]
export type ActionParams<A extends ActionName> = v.InferOutput<(typeof ACTION_PARAMS)[A]>

export const ActionNameSchema = v.picklist(ACTION_NAMES)

/** Validate an action's parameters. Returns the parsed value or the list of problems. */
export function parseActionParams(
  action: ActionName,
  params: unknown,
): { ok: true; params: Record<string, unknown> } | { ok: false; issues: string[] } {
  const result = v.safeParse(ACTION_PARAMS[action], params)
  if (result.success) return { ok: true, params: result.output as Record<string, unknown> }
  return {
    ok: false,
    issues: result.issues.map((issue) => {
      const path = issue.path?.map((item) => String(item.key)).join('.') ?? ''
      return path === '' ? issue.message : `${path}: ${issue.message}`
    }),
  }
}

// ---------------------------------------------------------------------------------------------
// Capabilities (ARCHITECTURE §7.3, CORE-CHANGES)
// ---------------------------------------------------------------------------------------------

/** Every capability name a Ratchet release may report through `version --json` (CORE-0). */
export const CAPABILITY_NAMES = [
  'capabilities',
  'actor',
  'task.priority',
  'task.edit',
  'task.hold',
  'task.tell',
  'tell.live.dsh',
  'tell.live.claude',
  'plan.guidance',
  'manager.now',
  'goal.set',
  'task.cancel',
  'json.v2',
  'lock.calloff',
  'commands.inbox',
  // FL-12 to FL-17 (vendored Ratchet, FLOW.md): what the options Settings shows need (RS-3).
  'plan.refusals',
  'plan.claims',
  'requirements.links',
  'records.restore',
  'crash.hold-task',
  'batch.set-aside',
  'agents.contained',
] as const
export type CapabilityName = (typeof CAPABILITY_NAMES)[number]

/** What release `da327fb` can do beyond its existing commands: none of the additions. */
export const BASELINE_CAPABILITIES: readonly CapabilityName[] = []

/**
 * Why an action cannot run here: the project is observe-only; the project's one Ratchet (ruling 41: the release that
 * runs its cycles) lacks the capability, which a newer release of it has; or `sandbox`, the schedule of a sandbox
 * project (CLAUDE.md rule 3: its cycles are run by its test or demo, never by a timer).
 */
export const UNAVAILABLE_REASONS = ['observe-only', 'missing-capability', 'sandbox'] as const
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number]

export const RatchetVersionSchema = v.strictObject({
  version: v.nullable(v.string()),
  commit: v.nullable(v.string()),
  /** Names the release reported; unknown names are kept so a newer Ratchet does not break the UI. */
  capabilities: v.array(v.string()),
  /** True when the release did not answer `version --json` with capabilities and the baseline is assumed. */
  baseline: v.boolean(),
})
export type RatchetVersion = v.InferOutput<typeof RatchetVersionSchema>

// ---------------------------------------------------------------------------------------------
// The catalogue as the browser sees it (GET /api/projects/:p/actions)
// ---------------------------------------------------------------------------------------------

export const ActionSpecSchema = v.strictObject({
  name: ActionNameSchema,
  /** Button label, in words ("Answer and retry"). */
  label: v.string(),
  lock: v.picklist(LOCK_CLASSES),
  /** The capability the project's Ratchet must report; null for commands every release has. */
  capability: v.nullable(v.picklist(CAPABILITY_NAMES)),
  /** What happens, said before it runs ("Running agents are killed at once"). */
  consequence: v.string(),
  /** Whether the interface asks for confirmation before issuing it. */
  confirm: v.boolean(),
  /** Whether this project can run it now, and if not why. */
  available: v.boolean(),
  unavailableReason: v.nullable(v.picklist(UNAVAILABLE_REASONS)),
})
export type ActionSpec = v.InferOutput<typeof ActionSpecSchema>

// ---------------------------------------------------------------------------------------------
// Commands (the server's durable queue; topic `commands`)
// ---------------------------------------------------------------------------------------------

export const CommandSchema = v.strictObject({
  /** Also sent to Ratchet as `--request`, so the outcome can be found in the journal after a restart. */
  id: v.string(),
  projectId: v.string(),
  action: ActionNameSchema,
  /** Parameters as issued, redacted for display (configuration values). */
  params: v.record(v.string(), v.unknown()),
  targets: v.array(CommandTargetSchema),
  lock: v.picklist(LOCK_CLASSES),
  actor: ActorSchema,
  /** `console` when the operator console proposed it and the user confirmed it (ruling 24). */
  via: v.picklist(['ui', 'console']),
  state: v.picklist(COMMAND_STATES),
  /** 1-based place among this project's lock-taking commands still to run; null when not waiting. */
  position: v.nullable(v.number()),
  waitingFor: v.nullable(WaitingForSchema),
  /** The CLI arguments after `ratchet`, redacted, for the audit view. */
  argv: v.array(v.string()),
  createdAt: v.string(),
  startedAt: v.nullable(v.string()),
  finishedAt: v.nullable(v.string()),
  /** How many times the CLI was started for it (lock-busy retries count). */
  tries: v.number(),
  result: v.nullable(CommandResultSchema),
})
export type Command = v.InferOutput<typeof CommandSchema>

/** `POST /api/projects/:p/commands`. `seen`: revisions of the target entities as the user saw them (NOW-3). */
export const IssueCommandRequestSchema = v.strictObject({
  action: ActionNameSchema,
  params: v.record(v.string(), v.unknown()),
  seen: v.optional(v.record(v.string(), v.union([v.string(), v.number()]))),
  via: v.optional(v.picklist(['ui', 'console'])),
})
export type IssueCommandRequest = v.InferOutput<typeof IssueCommandRequestSchema>

/** `PATCH /api/projects/:p/commands/:id`: new parameters for a command that has not started. */
export const EditCommandRequestSchema = v.strictObject({ params: v.record(v.string(), v.unknown()) })
export type EditCommandRequest = v.InferOutput<typeof EditCommandRequestSchema>

/** One line of the audit log (ACT-2): every command this interface issued, with its result. */
export const AuditEntrySchema = v.strictObject({
  commandId: v.string(),
  projectId: v.string(),
  at: v.string(),
  actor: ActorSchema,
  via: v.picklist(['ui', 'console']),
  action: ActionNameSchema,
  params: v.record(v.string(), v.unknown()),
  state: v.picklist(COMMAND_STATES),
  outcome: v.nullable(v.picklist(COMMAND_OUTCOMES)),
  message: v.nullable(v.string()),
})
export type AuditEntry = v.InferOutput<typeof AuditEntrySchema>

// ---------------------------------------------------------------------------------------------
// Guidance (ARCHITECTURE §14, PRODUCT GDN-1…5)
// ---------------------------------------------------------------------------------------------

/**
 * Life of a guidance message (GDN-3).
 * - `queued`: our command has not run yet.
 * - `pending`: stored in the task record; waits for a running worker's next step or the next brief.
 * - `delivered`: a running worker read it at a step (`deliveredAt`, `attempt`).
 * - `briefed`: placed in the brief of try `attempt`.
 * - `cleared`: withdrawn before it reached an agent, or left over when the task was accepted.
 * - `refused`: the lint or Ratchet refused it; nothing was stored.
 * - `sent`: for the planner and the manager, the command ran; the role's next record shows it.
 */
export const GUIDANCE_STATES = ['queued', 'pending', 'delivered', 'briefed', 'cleared', 'refused', 'sent'] as const
export type GuidanceState = (typeof GUIDANCE_STATES)[number]

export const GuidanceTargetSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('task'), taskId: TaskIdSchema }),
  v.strictObject({ kind: v.literal('planner') }),
  v.strictObject({ kind: v.literal('manager') }),
])
export type GuidanceTarget = v.InferOutput<typeof GuidanceTargetSchema>

/** One place in a guidance text that the check points at: characters `[start, end)` of the text. */
export const GuidanceSpanSchema = v.strictObject({
  start: v.number(),
  end: v.number(),
  level: v.picklist(['refused', 'warning']),
  reason: v.string(),
})
export type GuidanceSpan = v.InferOutput<typeof GuidanceSpanSchema>

/** The server-side check of guidance text (ARCHITECTURE §9.5). */
export const GuidanceLintSchema = v.strictObject({
  /** Reasons the text cannot be sent (a trespass pattern, a held-out file name). */
  refused: v.array(v.string()),
  /** Reasons to look again (it seems to quote a reviewer's output). */
  warnings: v.array(v.string()),
  /** Where in the text each reason applies, in text order. */
  spans: v.array(GuidanceSpanSchema),
})
export type GuidanceLint = v.InferOutput<typeof GuidanceLintSchema>

export const GuidanceSchema = v.strictObject({
  id: v.string(),
  projectId: v.string(),
  target: GuidanceTargetSchema,
  text: v.string(),
  author: ActorSchema,
  createdAt: v.string(),
  state: v.picklist(GUIDANCE_STATES),
  /** The command that carried it to Ratchet. */
  commandId: v.nullable(v.string()),
  /** The entry's id in the task record once Ratchet stored it. */
  ratchetId: v.nullable(GuidanceIdSchema),
  /** Whether Ratchet said a running worker can receive it now (`task.told.live`). */
  live: v.nullable(v.boolean()),
  /** The try that read it or whose brief holds it. */
  attempt: v.nullable(v.number()),
  deliveredAt: v.nullable(v.string()),
  /** The feedback item it came from, if any (lane E). */
  feedbackId: v.nullable(v.string()),
  lint: GuidanceLintSchema,
  /** The plan or the manager review that ran with it (planner and manager targets, GDN-4). */
  roleRun: v.nullable(v.number()),
  /** Why it was refused or could not be sent, in Ratchet's or the check's words. */
  note: v.nullable(v.string()),
})
export type Guidance = v.InferOutput<typeof GuidanceSchema>

/**
 * `POST /projects/:p/guidance`. With `check: true` nothing is stored or sent: the answer is what sending
 * would do (the check's result, and whether a running worker could read it now).
 */
export const IssueGuidanceRequestSchema = v.strictObject({
  target: GuidanceTargetSchema,
  text: v.pipe(v.string(), v.maxLength(20_000)),
  check: v.optional(v.literal(true)),
  feedbackId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
})
export type IssueGuidanceRequest = v.InferOutput<typeof IssueGuidanceRequestSchema>
