/**
 * The wire protocol between the server and the browser (ARCHITECTURE §10–11). This file is the authority:
 * a change to a message shape bumps `PROTOCOL_VERSION`, and a client and server of different versions refuse
 * each other (`protocolMismatch`).
 *
 * Messages are strict: the server rejects a client message with an unknown field, and the client rejects a
 * server message it cannot parse. Entity payloads are typed in `entities/*.ts`.
 */
import * as v from 'valibot'
import {
  ELEMENT_STATES,
  JournalEventSchema,
  ProjectListItemSchema,
  ProjectModeSchema,
  ProjectSchema,
  ProjectViewSchema,
  TaskViewSchema,
} from './entities/core.ts'

/** Bumped on every incompatible change to a message shape. Client and server refuse a mismatch. */
export const PROTOCOL_VERSION = 1

/** The query parameter of `/ws` that carries the client's protocol version. */
export const PROTOCOL_PARAM = 'protocol'

/** WebSocket close codes the server uses (4000–4999 are free for applications). */
export const CLOSE_CODES = {
  protocolMismatch: 4001,
  unauthorized: 4003,
  /** The client could not keep up: it reconnects and receives a fresh snapshot. */
  tooSlow: 4008,
} as const

/** Error codes of REST error bodies and socket `error` frames. */
export const ERROR_CODES = [
  'invalid',
  'unauthorized',
  'forbidden',
  'observe_only',
  'missing_capability',
  'not_found',
  'stale',
  'conflict',
  'protocol_mismatch',
  'unknown_topic',
  'internal',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/** HTTP status of each error code. */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  observe_only: 403,
  missing_capability: 403,
  not_found: 404,
  stale: 409,
  conflict: 409,
  protocol_mismatch: 400,
  unknown_topic: 404,
  internal: 500,
}

export const ErrorBodySchema = v.object({
  error: v.object({ code: v.picklist(ERROR_CODES), message: v.string(), details: v.optional(v.unknown()) }),
})
export type ErrorBody = v.InferOutput<typeof ErrorBodySchema>

/** Build an error body. */
export function errorBody(code: ErrorCode, message: string, details?: unknown): ErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } }
}

// ---------------------------------------------------------------------------------------------------------
// Topics

const ProjectId = v.pipe(v.string(), v.minLength(1), v.maxLength(200))
const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(200))

export const TopicSchema = v.variant('k', [
  v.strictObject({ k: v.literal('projects') }),
  v.strictObject({ k: v.literal('project'), p: ProjectId }),
  v.strictObject({ k: v.literal('task'), p: ProjectId, task: Id }),
  v.strictObject({ k: v.literal('run'), p: ProjectId, run: Id, after: v.optional(v.number()) }),
  v.strictObject({ k: v.literal('journal'), p: ProjectId, after: v.optional(v.number()) }),
  v.strictObject({ k: v.literal('commands'), p: ProjectId }),
  v.strictObject({ k: v.literal('review'), p: ProjectId }),
  v.strictObject({ k: v.literal('console'), p: ProjectId, session: Id }),
])
export type Topic = v.InferOutput<typeof TopicSchema>
export type TopicKind = Topic['k']

/** A canonical string for a topic, the same for equal topics (`after` is a read position, not identity). */
export function topicKey(topic: Topic): string {
  switch (topic.k) {
    case 'projects':
      return 'projects'
    case 'project':
    case 'commands':
    case 'review':
      return `${topic.k}|${topic.p}`
    case 'journal':
      return `journal|${topic.p}`
    case 'task':
      return `task|${topic.p}|${topic.task}`
    case 'run':
      return `run|${topic.p}|${topic.run}`
    case 'console':
      return `console|${topic.p}|${topic.session}`
  }
}

// ---------------------------------------------------------------------------------------------------------
// Socket messages

/** One change to an entity of a topic. A delta's changes, applied in order to revision `from`, give `rev`. */
export const ChangeSchema = v.variant('op', [
  v.object({ op: v.literal('upsert'), entity: v.string(), id: v.string(), value: v.unknown() }),
  v.object({ op: v.literal('delete'), entity: v.string(), id: v.string() }),
])
export type Change = v.InferOutput<typeof ChangeSchema>

const SubId = v.pipe(v.number(), v.integer(), v.minValue(0))

export const ClientMessageSchema = v.variant('t', [
  /** Subscribe; `since` is the last revision seen, so a resuming client receives only what it missed. */
  v.strictObject({ t: v.literal('sub'), id: SubId, topic: TopicSchema, since: v.optional(v.number()) }),
  v.strictObject({ t: v.literal('unsub'), id: SubId }),
  v.strictObject({ t: v.literal('ping') }),
])
export type ClientMessage = v.InferOutput<typeof ClientMessageSchema>

/** First message the server sends on every WebSocket connection. */
export const HelloSchema = v.object({
  t: v.literal('hello'),
  protocol: v.number(),
  serverTime: v.string(),
  /** The signed-in user's name (`owner` by default). */
  user: v.string(),
})
export type Hello = v.InferOutput<typeof HelloSchema>

export const ServerMessageSchema = v.variant('t', [
  HelloSchema,
  /** The full state of a topic at revision `rev`. */
  v.object({ t: v.literal('snap'), id: SubId, rev: v.number(), data: v.unknown() }),
  /**
   * Ordered changes from revision `from` (the revision of the previous frame of this subscription, or the
   * `since` the client subscribed with) to `rev`. A client whose state is not at `from` resubscribes. The
   * server always sends `from`; a frame without it means `rev - 1`.
   */
  v.object({
    t: v.literal('delta'),
    id: SubId,
    from: v.optional(v.number()),
    rev: v.number(),
    changes: v.array(ChangeSchema),
  }),
  /** New items of an append-only topic (journal events, agent events). */
  v.object({ t: v.literal('event'), id: SubId, events: v.array(v.unknown()) }),
  /** The topic ended: project removed, run finished and drained. */
  v.object({ t: v.literal('gone'), id: SubId, reason: v.string() }),
  v.object({ t: v.literal('error'), id: v.optional(SubId), code: v.picklist(ERROR_CODES), message: v.string() }),
  v.object({ t: v.literal('pong') }),
])
export type ServerMessage = v.InferOutput<typeof ServerMessageSchema>

/** A typed refusal between two builds that speak different protocol versions. */
export interface ProtocolMismatch {
  code: 'protocol_mismatch'
  local: number
  remote: number
  message: string
}

/**
 * Compare a peer's protocol version with ours. Both ends call it: the server with the client's
 * `?protocol=` parameter, the client with the server's `hello`. Null when they match.
 */
export function protocolMismatch(local: number, remote: unknown): ProtocolMismatch | null {
  if (remote === local) return null
  const shown = typeof remote === 'number' ? String(remote) : 'none'
  return {
    code: 'protocol_mismatch',
    local,
    remote: typeof remote === 'number' ? remote : -1,
    message: `this side speaks protocol ${local}, the other side ${shown}; reload the page after updating`,
  }
}

/** The client's check of the server's first message: the hello, or a typed refusal. */
export function acceptHello(message: unknown, local = PROTOCOL_VERSION): Hello | ProtocolMismatch {
  const hello = parse(HelloSchema, message)
  if (hello === null) return protocolMismatch(local, undefined) as ProtocolMismatch
  return protocolMismatch(local, hello.protocol) ?? hello
}

// ---------------------------------------------------------------------------------------------------------
// REST (ARCHITECTURE §11; the routes of lanes C, D and E are typed in their own entity files)

/** `GET /api/health`. */
export const HealthSchema = v.object({
  ok: v.literal(true),
  name: v.literal('ratchet-ui'),
  version: v.string(),
  protocol: v.number(),
  startedAt: v.string(),
})
export type Health = v.InferOutput<typeof HealthSchema>

/** `POST /api/login`. */
export const LoginRequestSchema = v.strictObject({ token: v.pipe(v.string(), v.minLength(1), v.maxLength(512)) })
export type LoginRequest = v.InferOutput<typeof LoginRequestSchema>

/**
 * `GET /api/me` (answered without a session too, so a page knows whether to show the login form): who is
 * asking, and whether this server only watches (`observeOnly`: started with `--observe-only`).
 */
export const MeSchema = v.object({
  user: v.string(),
  loginRequired: v.boolean(),
  authenticated: v.boolean(),
  observeOnly: v.boolean(),
})
export type Me = v.InferOutput<typeof MeSchema>

/** `GET /api/projects`. */
export const ProjectsResponseSchema = v.object({ rev: v.number(), projects: v.array(ProjectListItemSchema) })
export type ProjectsResponse = v.InferOutput<typeof ProjectsResponseSchema>

/** `POST /api/projects`: add by path. Without `mode` a project is observe-only (PRJ-3). */
const PathSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(4096))

/**
 * How a project's Ratchet processes are started (operate mode; ARCHITECTURE §7.4). Only the entry point's
 * path is ever sent back to a browser (`Project.ratchet.cli`).
 */
export const RatchetSettingsSchema = v.strictObject({
  /** The Ratchet entry point (`…/bin/ratchet.mjs`) commands run with; null or absent: the server's own copy. */
  entry: v.optional(v.nullable(PathSchema)),
  /** `XDG_CACHE_HOME` for every Ratchet process of this project; null or absent: the user's own cache. */
  cacheHome: v.optional(v.nullable(PathSchema)),
  /** Extra environment for those processes. */
  env: v.optional(
    v.pipe(
      v.record(
        v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/), v.maxLength(200)),
        v.pipe(v.string(), v.maxLength(8192)),
      ),
      v.check((env) => Object.keys(env).length <= 64, 'at most 64 variables'),
    ),
  ),
})
export type RatchetSettings = v.InferOutput<typeof RatchetSettingsSchema>

export const AddProjectRequestSchema = v.strictObject({
  repo: PathSchema,
  /** An explicit state directory (default `<repo>/.ratchet`). */
  stateDir: v.optional(PathSchema),
  mode: v.optional(ProjectModeSchema),
  /** Explicit agent session stores (RULINGS 11), e.g. a fixture's `dsh-sessions/`. */
  sessionsRoots: v.optional(v.pipe(v.array(PathSchema), v.maxLength(16))),
  ratchet: v.optional(RatchetSettingsSchema),
})
export type AddProjectRequest = v.InferOutput<typeof AddProjectRequestSchema>

/** `POST /api/projects` and `PATCH /api/projects/:p` answer with the project as stored. */
export const ProjectRecordResponseSchema = v.object({ project: ProjectSchema })
export type ProjectRecordResponse = v.InferOutput<typeof ProjectRecordResponseSchema>

/** `PATCH /api/projects/:p`. */
export const PatchProjectRequestSchema = v.strictObject({
  mode: v.optional(ProjectModeSchema),
  name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  /** Replaces the fields it names; the others keep their stored value. */
  ratchet: v.optional(RatchetSettingsSchema),
})
export type PatchProjectRequest = v.InferOutput<typeof PatchProjectRequestSchema>

/** `GET /api/projects/candidates` (PRJ-2): what the server found on the host, and how. */
export const CandidateSchema = v.object({
  repo: v.string(),
  stateDir: v.string(),
  /** How it was found: `timer-unit`, `work-root`, `search`, with the evidence (unit name, directory). */
  found: v.array(v.object({ how: v.picklist(['timer-unit', 'work-root', 'search']), evidence: v.string() })),
  /** The id it has or would have (RULINGS 7), and whether it is registered already. */
  id: v.string(),
  registered: v.boolean(),
})
export const CandidatesResponseSchema = v.object({ candidates: v.array(CandidateSchema) })
export type Candidate = v.InferOutput<typeof CandidateSchema>
export type CandidatesResponse = v.InferOutput<typeof CandidatesResponseSchema>

/** `GET`/`PUT /api/prefs`: the user's preferences (NOW-11: technical issues raise alerts only when asked). */
export const PrefsSchema = v.strictObject({ technicalAlerts: v.boolean() })
export type Prefs = v.InferOutput<typeof PrefsSchema>

/** Present on any read answered for an earlier moment (`?at=`, REV-8). */
export const HistoryMarkSchema = v.object({
  /** The moment asked for. */
  at: v.string(),
  /** Where this server's history of the project starts. */
  startsAt: v.string(),
})
export type HistoryMark = v.InferOutput<typeof HistoryMarkSchema>

/** `GET /api/projects/:p`: the same document the `project` topic snapshots. */
export const ProjectResponseSchema = v.object({
  rev: v.number(),
  view: ProjectViewSchema,
  history: v.nullable(HistoryMarkSchema),
})
export type ProjectResponse = v.InferOutput<typeof ProjectResponseSchema>

/**
 * `GET /api/projects/:p/status`: what a reader without the page needs (ratchet-view, stage 1b), small at any project
 * size. `text` and `progress` are `statusText` and `progressText`; `seq` is the journal's last sequence number, so a
 * follower of `/journal?after=` starts from now; `forYou` is `questionsForYou`, so a follower sees a new one. `run` is
 * what ratchet-view's guard fits its remedies to: the repository, the stop, the sealed tip of the integration
 * branch, and the capabilities of the release that runs the cycles, read from its source (null: unknown).
 */
export const StatusResponseSchema = v.object({
  rev: v.number(),
  seq: v.nullable(v.number()),
  project: v.object({ id: v.string(), name: v.string() }),
  counts: v.object({ tasks: v.number(), done: v.number(), running: v.number(), questionsForYou: v.number() }),
  forYou: v.array(v.object({ id: v.string(), kind: v.string(), summary: v.string() })),
  run: v.object({
    repo: v.string(),
    halted: v.nullable(v.object({ reason: v.string(), at: v.nullable(v.string()) })),
    integration: v.nullable(v.string()),
    /**
     * The integration tip in Ratchet's sealed copy of state.json, which `ratchet restore` puts the branch back to;
     * it differs from `integration` exactly when state.json was edited by hand. Null when the release keeps no
     * sealed copy (da327fb). Absent from a server before it.
     */
    sealedIntegration: v.optional(v.nullable(v.string())),
    capabilities: v.nullable(v.array(v.string())),
    /**
     * RS-CMD: the project's own Ratchet line, which every command given to copy starts with (the same one the
     * standing's remedies use): `argv` the program and leading arguments, `line` the same quoted for a shell; null
     * when the registry names no entry. Absent from a server before RS-CMD.
     */
    ratchet: v.optional(v.nullable(v.object({ argv: v.array(v.string()), line: v.string() }))),
  }),
  text: v.string(),
  progress: v.string(),
})
export type StatusResponse = v.InferOutput<typeof StatusResponseSchema>

/** `GET /api/projects/:p/tasks/:task`. */
export const TaskResponseSchema = v.object({
  rev: v.number(),
  view: TaskViewSchema,
  history: v.nullable(HistoryMarkSchema),
})
export type TaskResponse = v.InferOutput<typeof TaskResponseSchema>

/** `GET /api/projects/:p/journal?after=&limit=&type=`: events with `seq > after`, oldest first. */
export const JournalPageSchema = v.object({
  events: v.array(JournalEventSchema),
  /** Pass as `after` for the next page; null at the end. */
  next: v.nullable(v.number()),
  /** The lowest `seq` still available (older events were rotated away before this server saw them). */
  firstSeq: v.nullable(v.number()),
})
export type JournalPage = v.InferOutput<typeof JournalPageSchema>

/** `discovery.mjs` discoveryView's phase: what the product plan waits for. */
export const DISCOVERY_PHASES = ['interview', 'plan-review', 'revision-review', 'building'] as const
export type DiscoveryPhase = (typeof DISCOVERY_PHASES)[number]

/**
 * The product plan as `ratchet discovery show` gives it (`discoveryView`): the draft while one waits for the
 * client, else the approved plan, with every element's review state. What the client reads before approving a
 * plan revision or accepting an element's preview (PRODUCT NOW-2).
 */
export const DiscoveryPlanSchema = v.object({
  phase: v.picklist(DISCOVERY_PHASES),
  /** The client's original brief. */
  brief: v.string(),
  /** The proposed product (the plan's summary; the brief while there is no plan). */
  summary: v.string(),
  /** The draft revision: approving the plan approves exactly this one. Null without a draft. */
  revision: v.nullable(v.string()),
  questions: v.array(
    v.object({ id: v.string(), prompt: v.string(), required: v.boolean(), answer: v.nullable(v.string()) }),
  ),
  requirements: v.array(
    v.object({ id: v.string(), disposition: v.string(), source: v.string(), acceptance: v.array(v.string()) }),
  ),
  elements: v.array(
    v.object({
      id: v.string(),
      title: v.string(),
      state: v.picklist(ELEMENT_STATES),
      outcome: v.string(),
      /** Who decides the review: the client, or the declared technical checks. */
      reviewBy: v.picklist(['client', 'checks']),
      isolation: v.string(),
      constraints: v.array(v.string()),
      dependsOn: v.array(v.string()),
      /** The dependencies not accepted yet. */
      blockedBy: v.array(v.string()),
      /** The numbered review criteria, in order: accepting the preview confirms each one. */
      criteria: v.array(v.string()),
      /** How the client can check them. */
      reviewSteps: v.array(v.string()),
      /** The preserved presentation to review, when there is one. */
      presentation: v.nullable(v.string()),
      technicalPassed: v.nullable(v.boolean()),
      /** How many technical checks the element declares (0: the client's judgment only). */
      checkCount: v.number(),
      /** The client's feedback when changes were requested. */
      feedback: v.nullable(v.string()),
    }),
  ),
})
export type DiscoveryPlan = v.InferOutput<typeof DiscoveryPlanSchema>

/** `GET /api/projects/:p/discovery`: null when the project has no product discovery. */
export const DiscoveryResponseSchema = v.object({ plan: v.nullable(DiscoveryPlanSchema) })
export type DiscoveryResponse = v.InferOutput<typeof DiscoveryResponseSchema>

/** Parse an unknown value against a schema; returns null instead of throwing. */
export function parse<TSchema extends v.GenericSchema>(schema: TSchema, value: unknown): v.InferOutput<TSchema> | null {
  const result = v.safeParse(schema, value)
  return result.success ? result.output : null
}
