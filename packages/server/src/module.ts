/**
 * How server modules plug in (docs/plan/README.md, point 2). A `ServerModule` adds REST routes under `/api`,
 * socket topics and a start/stop hook, without touching `app.ts`. It receives a `ServerContext`, through
 * which it reaches each registered project's `ProjectContext`: the project record and mode, the read-only
 * file reader, the live index, the hub and the database.
 *
 * The interfaces below are the contract. Lane A implements them package by package (A2: files, A3: index
 * and hub, A4: registry, A6: database); until then a module can be built and tested against fakes.
 */
import type { DatabaseSync } from 'node:sqlite'
import type {
  Change,
  DiscoveryPlan,
  ErrorCode,
  JournalEvent,
  Project,
  ProjectMode,
  ProjectView,
  TaskView,
  Topic,
  TopicKind,
} from '@ratchet-ui/shared'
import type { Hono } from 'hono'

/** A file's metadata as the read-only layer reports it. */
export interface FileStat {
  size: number
  mtimeMs: number
  ino: number
  isFile: boolean
  isDirectory: boolean
}

/** What `readTail` returns: the bytes from `from` on, as one open descriptor saw the file. */
export interface TailRead {
  /** The inode of the file read: a different one than last time means the path was replaced (rotation). */
  ino: number
  size: number
  bytes: Buffer
}

/**
 * The only way server code reads a project's files (ARCHITECTURE §1). It has no write operation, refuses
 * paths outside the project's roots, and answers null for a file that does not exist.
 */
export interface ReadonlyFiles {
  /** Absolute directories this reader may read under (state directory, work root, session stores). */
  readonly roots: readonly string[]
  read(path: string): Promise<Buffer | null>
  readText(path: string): Promise<string | null>
  /** Bytes `[start, end)` of a file; fewer when the file is shorter. */
  readRange(path: string, start: number, end: number): Promise<Buffer | null>
  /** Bytes from `from` to the end (at most `maxBytes`), with the inode and size of that same descriptor. */
  readTail(path: string, from: number, maxBytes?: number): Promise<TailRead | null>
  list(dir: string): Promise<string[] | null>
  stat(path: string): Promise<FileStat | null>
}

/** The in-memory model of one project (ARCHITECTURE §4.3): a cache of what is on disk, with revisions. */
export interface LiveIndex {
  /** Increments on every accepted change. */
  readonly rev: number
  view(): ProjectView
  task(id: string): TaskView | null
  /** The changes after `rev`, in order; null when the index no longer holds them (send a snapshot). */
  changesSince(rev: number): Change[] | null
  /** Called after every revision with the changes it made. Returns the unsubscribe function. */
  subscribe(listener: (rev: number, changes: Change[]) => void): () => void
  /** Journal events with `seq > after`, oldest first, at most `limit`, optionally of one type and of one task. */
  events(
    after: number,
    limit: number,
    type?: string,
    taskId?: string,
  ): { events: JournalEvent[]; firstSeq: number | null }
  /** The journal's last sequence number read so far, or null before any event. Absent on fakes. */
  lastSeq?(): number | null
  /** Called with each batch of new journal events. Returns the unsubscribe function. */
  subscribeEvents(listener: (events: JournalEvent[]) => void): () => void
  /** Keep a task's evidence listing current while someone looks at it. Returns the function that stops. */
  followTask(id: string): () => void
  /** Resolves once everything reported so far (a change, a follow) is in the model. Absent on fakes. */
  settled?(): Promise<void>
  /** The product plan as `ratchet discovery show` gives it, read now; null without discovery. Absent on fakes. */
  discoveryPlan?(): Promise<DiscoveryPlan | null>
  /**
   * Read the journal to its end now, not only as far as a file event has reported, and resolve once the
   * model (and every event subscriber) has it. For answers that must count everything written so far, such
   * as "since you last looked" (lane F). Absent on fakes.
   */
  catchUp?(): Promise<void>
}

/** Where a topic subscription sends its frames. The hub turns these into socket messages. */
export interface TopicSink {
  snapshot(rev: number, data: unknown): void
  /** Changes since the last frame sent on this subscription, bringing the client to `rev`. */
  delta(rev: number, changes: Change[]): void
  events(events: unknown[]): void
  /** The topic ended; the subscription is closed after this. */
  gone(reason: string): void
  error(code: ErrorCode, message: string): void
  /** Bytes queued for this client and not yet sent: a provider holds deltas back while it is high. */
  backlog(): number
  /** The client cannot keep up: the connection is closed and the client resumes with a snapshot. */
  tooSlow(): void
}

/** An open subscription; the hub closes it on `unsub` and when the socket closes. */
export interface TopicSubscription {
  close(): void
}

/** Serves one kind of topic. `since` is the last revision the client saw, when it resumes. */
export interface TopicProvider<TKind extends TopicKind = TopicKind> {
  kind: TKind
  open(
    topic: Extract<Topic, { k: TKind }>,
    options: { since: number | null },
    sink: TopicSink,
  ): TopicSubscription | Promise<TopicSubscription>
}

/** A provider of any one topic kind. */
export type AnyTopicProvider = { [TKind in TopicKind]: TopicProvider<TKind> }[TopicKind]

/** Publishes to topics from outside a subscription (for example, a command finishing). */
export interface Hub {
  /** The number of open subscriptions to a topic (by `topicKey`). */
  subscribers(topicKey: string): number
}

/** Everything a module may use about one project. */
export interface ProjectContext {
  readonly project: Project
  readonly mode: ProjectMode
  readonly files: ReadonlyFiles
  readonly index: LiveIndex
  /**
   * How this project's Ratchet processes are started (STEERING 00:10). Server-side only: of these, only the
   * entry point's path reaches a browser, as `project.ratchet.cli`. Absent on a context that is not the
   * registry's (a test's fake): treat that as all defaults.
   */
  readonly ratchet?: ProcessSettings
}

/** The registry's process settings of one project. */
export interface ProcessSettings {
  /** The Ratchet entry point commands run with; null: the server's vendored copy. */
  readonly entry: string | null
  /** `XDG_CACHE_HOME` for every Ratchet process of the project; null: the user's own cache. */
  readonly cacheHome: string | null
  /** Extra environment for those processes. */
  readonly env: Readonly<Record<string, string>>
}

/** Everything a module may use about the server. */
export interface ServerContext {
  /** A registered project, or null. */
  project(id: string): ProjectContext | null
  projects(): ProjectContext[]
  /** Called when a project is added, removed or changed. Returns the unsubscribe function. */
  onProjectsChanged?(listener: () => void): () => void
  readonly hub: Hub
  /** The server's own database (ARCHITECTURE §8); null until the store is configured. */
  readonly db: DatabaseSync | null
  /** The signed-in user's name, used as the actor of actions (RULINGS 24). */
  readonly user: string
  /**
   * GET one of this server's own REST routes in-process, as the signed-in user, without the login check
   * (the operator console's `read` tool, lane G). Set once the routes are mounted.
   */
  request?(path: string): Promise<Response>
  now(): Date
  log(level: 'info' | 'warn' | 'error', message: string): void
}

/** A piece of the server: routes, topics and a lifecycle. */
export interface ServerModule {
  /** Unique; used in logs and to refuse a second module of the same name. */
  name: string
  /** Register REST routes. `api` is mounted at `/api`, so `api.get('/thing')` serves `GET /api/thing`. */
  routes?(api: Hono, server: ServerContext): void
  /** The topic kinds this module serves. Two modules may not serve the same kind. */
  topics?: AnyTopicProvider[]
  start?(server: ServerContext): void | Promise<void>
  stop?(): void | Promise<void>
}
