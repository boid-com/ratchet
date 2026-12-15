/**
 * The core module (ARCHITECTURE §10–11): REST reads of projects, a project, a task and journal pages, and
 * the `projects`, `project`, `task` and `journal` topics. Thin over the live index and the hub helpers.
 */
import {
  type Alert,
  type Change,
  type DiscoveryResponse,
  errorBody,
  type JournalEvent,
  type JournalPage,
  PROJECT_ENTITY_KINDS,
  type ProjectListItem,
  type ProjectResponse,
  type ProjectsResponse,
  progressText,
  questionsForYou,
  SINGLETON_ID,
  type StatusResponse,
  statusCounts,
  statusText,
  type TaskResponse,
  type TaskView,
} from '@ratchet-ui/shared'
import type { Context } from 'hono'
import { type RevisionSource, serveRevisions } from '../hub/revisioned.ts'
import { BACKLOG_LIMIT } from '../hub/socket.ts'
import { waitingForYouOf } from '../live/derive/standing.ts'
import { diffEntities, type EntityMap, entityMap } from '../live/diff.ts'
import type {
  AnyTopicProvider,
  ProjectContext,
  ServerContext,
  ServerModule,
  TopicSink,
  TopicSubscription,
} from '../module.ts'
import { releaseCapabilities } from '../ratchet/capabilities.ts'
import { ratchetLineOf, ratchetOf } from '../ratchet/command-line.ts'
import { stateLayout, TASK_ID } from '../ratchet/paths.ts'
import { readSealedIntegration } from '../ratchet/read/sealed.ts'
import { FIRST_REVISION } from '../revisions.ts'

const PROJECT_KINDS = new Set<string>(PROJECT_ENTITY_KINDS)
const NOOP: TopicSubscription = { close: () => {} }

/** What the project list says when part of a project cannot be read (the `unreadable` alert's facts). */
function unreadableProblem(alerts: readonly Alert[]): string | null {
  const alert = alerts.find((entry) => entry.kind === 'unreadable')
  return alert === undefined ? null : `Part of this project cannot be read: ${alert.detail}`
}

/** One row of the project list, from a project's live view (PRODUCT PRJ-1). */
export function listItemOf(context: ProjectContext): ProjectListItem {
  try {
    const view = context.index.view()
    const accepted = view.tasks.map((task) => task.accepted?.at ?? null).filter((at): at is string => at !== null)
    return {
      project: context.project,
      runState: view.runState,
      questionsForYou: view.questions.filter((question) => question.lane === 'you' && question.status === 'open')
        .length,
      technicalIssues: view.questions.filter((question) => question.lane === 'operator' && question.active).length,
      lastAcceptedAt: accepted.sort().at(-1) ?? null,
      problem: unreadableProblem(view.alerts),
      waitingForYou: waitingForYouOf(view),
    }
  } catch (error) {
    return {
      project: context.project,
      runState: null,
      questionsForYou: 0,
      technicalIssues: 0,
      lastAcceptedAt: null,
      problem: error instanceof Error ? error.message : String(error),
      waitingForYou: { heldTasks: 0, setAside: 0 },
    }
  }
}

/**
 * The project list as a source of revisions: rebuilt when any project's index moves or the set of projects
 * changes. Holds no history; a resuming client that is behind gets a snapshot.
 */
class ProjectsFeed implements RevisionSource {
  rev = FIRST_REVISION
  #entities: EntityMap = new Map()
  #listeners = new Set<(rev: number, changes: Change[]) => void>()
  #watched = new Map<string, () => void>()
  readonly #server: ServerContext
  readonly #unsubscribe: () => void

  constructor(server: ServerContext) {
    this.#server = server
    this.#unsubscribe = server.onProjectsChanged?.(() => this.refresh()) ?? (() => {})
    this.refresh()
  }

  items(): ProjectListItem[] {
    return [...this.#entities.values()].map((entry) => entry.value as ProjectListItem)
  }

  /** Re-read the list and the subscriptions to each project's index. */
  refresh(): void {
    const contexts = this.#server.projects()
    const ids = new Set(contexts.map((context) => context.project.id))
    for (const [id, unsubscribe] of this.#watched) {
      if (!ids.has(id)) {
        unsubscribe()
        this.#watched.delete(id)
      }
    }
    for (const context of contexts) {
      if (!this.#watched.has(context.project.id))
        this.#watched.set(
          context.project.id,
          context.index.subscribe(() => this.refresh()),
        )
    }
    const next = entityMap(
      contexts.map((context) => ({ entity: 'project', id: context.project.id, value: listItemOf(context) })),
    )
    const changes = diffEntities(this.#entities, next)
    this.#entities = next
    if (changes.length === 0 && this.rev > FIRST_REVISION) return
    this.rev += 1
    for (const listener of this.#listeners) listener(this.rev, changes)
  }

  changesSince(rev: number): Change[] | null {
    return rev === this.rev ? [] : null
  }

  subscribe(listener: (rev: number, changes: Change[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  close(): void {
    this.#unsubscribe()
    for (const unsubscribe of this.#watched.values()) unsubscribe()
    this.#watched.clear()
    this.#listeners.clear()
  }
}

/** The entities of one task's page: the task, its tries by number, its questions. */
function taskEntities(view: TaskView): EntityMap {
  return entityMap([
    { entity: 'task', id: SINGLETON_ID, value: view.task },
    ...view.attempts.map((attempt) => ({ entity: 'attempt', id: String(attempt.n), value: attempt })),
    ...view.questions.map((question) => ({ entity: 'question', id: question.id, value: question })),
  ])
}

/** A task's page as a source of revisions over the project's index. */
function taskSource(context: ProjectContext, taskId: string): RevisionSource & { current(): TaskView | null } {
  const index = context.index
  let entities: EntityMap = new Map()
  const current = () => {
    const view = index.task(taskId)
    entities = view === null ? new Map() : taskEntities(view)
    return view
  }
  current()
  return {
    get rev() {
      return index.rev
    },
    current,
    changesSince: (rev) => (rev === index.rev ? [] : null),
    subscribe(listener) {
      return index.subscribe((rev) => {
        const before = entities
        current()
        const changes = diffEntities(before, entities)
        if (changes.length > 0) listener(rev, changes)
      })
    },
  }
}

function notFound(sink: TopicSink, what: string): TopicSubscription {
  sink.error('not_found', `no ${what}`)
  return NOOP
}

const PAGE_LIMIT = 1000
const SNAPSHOT_EVENTS = 200

export function coreModule(): ServerModule {
  let feed: ProjectsFeed | null = null
  let server: ServerContext | null = null
  const projects = (): ProjectsFeed => {
    if (server === null) throw new Error('the core module is not started')
    feed ??= new ProjectsFeed(server)
    return feed
  }

  const topics: AnyTopicProvider[] = [
    {
      kind: 'projects',
      open: (_topic, { since }, sink) => {
        const source = projects()
        return serveRevisions(source, since, sink, { snapshot: () => ({ projects: source.items() }) })
      },
    },
    {
      kind: 'project',
      open: (topic, { since }, sink) => {
        const context = server?.project(topic.p) ?? null
        if (context === null) return notFound(sink, `project ${topic.p}`)
        return serveRevisions(context.index, since, sink, {
          snapshot: () => context.index.view(),
          filter: (change) => PROJECT_KINDS.has(change.entity),
        })
      },
    },
    {
      kind: 'task',
      open: (topic, { since }, sink) => {
        const context = server?.project(topic.p) ?? null
        if (context === null) return notFound(sink, `project ${topic.p}`)
        if (context.index.task(topic.task) === null) return notFound(sink, `task ${topic.task}`)
        const unfollow = context.index.followTask(topic.task)
        const source = taskSource(context, topic.task)
        const served = serveRevisions(source, since, sink, { snapshot: () => source.current() })
        const gone = context.index.subscribe(() => {
          if (context.index.task(topic.task) === null) sink.gone(`task ${topic.task} no longer exists`)
        })
        return {
          close() {
            gone()
            served.close()
            unfollow()
          },
        }
      },
    },
    {
      kind: 'journal',
      open: (topic, _options, sink) => {
        const context = server?.project(topic.p) ?? null
        if (context === null) return notFound(sink, `project ${topic.p}`)
        const index = context.index
        const after =
          topic.after ??
          Math.max(0, (index.events(0, Number.MAX_SAFE_INTEGER).events.at(-1)?.seq ?? 0) - SNAPSHOT_EVENTS)
        const page = index.events(after, PAGE_LIMIT)
        let last = page.events.at(-1)?.seq ?? after
        sink.snapshot(last, { events: page.events, next: null, firstSeq: page.firstSeq })
        /** Send events in order; a client that does not read is dropped, as for deltas (ARCHITECTURE §10). */
        const send = (events: JournalEvent[]): boolean => {
          if (sink.backlog() > BACKLOG_LIMIT) {
            sink.tooSlow()
            return false
          }
          last = events.at(-1)?.seq ?? last
          sink.events(events)
          return true
        }
        // What the snapshot could not hold follows at once, page by page, before anything new.
        for (
          let more = index.events(last, PAGE_LIMIT).events;
          more.length > 0;
          more = index.events(last, PAGE_LIMIT).events
        ) {
          if (!send(more)) return NOOP
        }
        return {
          close: index.subscribeEvents((events) => {
            // The index never repeats an event: one at or below what was sent means the journal started over.
            if ((events[0]?.seq ?? Number.POSITIVE_INFINITY) <= last) {
              const fresh = index.events(Math.max(0, (events.at(-1)?.seq ?? 0) - SNAPSHOT_EVENTS), PAGE_LIMIT)
              last = fresh.events.at(-1)?.seq ?? 0
              sink.snapshot(last, { events: fresh.events, next: null, firstSeq: fresh.firstSeq })
              return
            }
            const fresh = events.filter((event) => event.seq > last)
            if (fresh.length > 0) send(fresh)
          }),
        }
      },
    },
  ]

  const project = (c: Context): ProjectContext | null => server?.project(c.req.param('p') ?? '') ?? null

  return {
    name: 'core',
    topics,
    start(context) {
      server = context
    },
    stop() {
      feed?.close()
      feed = null
    },
    routes(api) {
      api.get('/projects', (c) => {
        const source = projects()
        source.refresh()
        const body: ProjectsResponse = { rev: source.rev, projects: source.items() }
        return c.json(body)
      })

      api.get('/projects/:p', (c) => {
        const context = project(c)
        if (context === null) return c.json(errorBody('not_found', 'no such project'), 404)
        if (c.req.query('at') !== undefined)
          return c.json(errorBody('invalid', 'this server keeps no history yet'), 400)
        const body: ProjectResponse = { rev: context.index.rev, view: context.index.view(), history: null }
        return c.json(body)
      })

      // What a reader without the page needs, small at any project size (ratchet-view, stage 1b).
      api.get('/projects/:p/status', async (c) => {
        const context = project(c)
        if (context === null) return c.json(errorBody('not_found', 'no such project'), 404)
        const sealedIntegration = await readSealedIntegration(context.files, stateLayout(context.project.stateDir))
        const view = context.index.view()
        const now = server?.now().getTime() ?? Date.now()
        // Ruling 41: the project's one Ratchet, the same the page describes and the buttons run.
        const release = ratchetOf({ ...context.project, mode: context.mode })
        const body: StatusResponse = {
          rev: context.index.rev,
          seq: context.index.lastSeq?.() ?? null,
          project: { id: view.project.id, name: view.project.name },
          counts: statusCounts(view),
          forYou: questionsForYou(view),
          run: {
            repo: context.project.repo,
            halted: view.supervisor.halted,
            integration: view.supervisor.integration,
            sealedIntegration,
            capabilities: releaseCapabilities(release.entry),
            ratchet: ratchetLineOf(context.project, release.entry),
          },
          text: statusText(view, now),
          progress: progressText(view, now),
        }
        return c.json(body)
      })

      api.get('/projects/:p/discovery', async (c) => {
        const context = project(c)
        if (context === null) return c.json(errorBody('not_found', 'no such project'), 404)
        const body: DiscoveryResponse = { plan: (await context.index.discoveryPlan?.()) ?? null }
        return c.json(body)
      })

      api.get('/projects/:p/tasks/:task', async (c) => {
        const context = project(c)
        if (context === null) return c.json(errorBody('not_found', 'no such project'), 404)
        if (c.req.query('at') !== undefined)
          return c.json(errorBody('invalid', 'this server keeps no history yet'), 400)
        const id = c.req.param('task')
        if (context.index.task(id) === null) return c.json(errorBody('not_found', 'no such task'), 404)
        // Evidence file names are listed only for followed tasks: follow this one for the time of the answer.
        const unfollow = context.index.followTask(id)
        let view: TaskView | null
        try {
          await context.index.settled?.()
          view = context.index.task(id)
        } finally {
          unfollow()
        }
        if (view === null) return c.json(errorBody('not_found', 'no such task'), 404)
        const body: TaskResponse = { rev: context.index.rev, view, history: null }
        return c.json(body)
      })

      api.get('/projects/:p/journal', (c) => {
        const context = project(c)
        if (context === null) return c.json(errorBody('not_found', 'no such project'), 404)
        const after = Number(c.req.query('after') ?? '0')
        const limit = Number(c.req.query('limit') ?? '200')
        if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT) {
          return c.json(errorBody('invalid', `after must be a seq and limit between 1 and ${PAGE_LIMIT}`), 400)
        }
        const type = c.req.query('type')
        // One task's events (its timeline), however many other tasks the project has.
        const task = c.req.query('task')
        if (task !== undefined && !TASK_ID.test(task))
          return c.json(errorBody('invalid', 'task must be a task id'), 400)
        const page = context.index.events(after, limit, type, task)
        const body: JournalPage = {
          events: page.events,
          next: page.events.length === limit ? (page.events.at(-1)?.seq ?? null) : null,
          firstSeq: page.firstSeq,
        }
        return c.json(body)
      })
    },
  }
}
