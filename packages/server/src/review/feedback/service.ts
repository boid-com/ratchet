/**
 * Feedback of one project (REV-5, REV-6): receive an item with a proposed route, record how it was routed,
 * and show each item with its hops. Routing itself is a command the page issues through the command queue
 * (lane D), like every action; this service checks that the command it is told about is the right one.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  type Command,
  CommandSchema,
  type Feedback,
  type FeedbackCreate,
  type FeedbackRouteUpdate,
  parse,
  routeCommand,
} from '@ratchet-ui/shared'
import type { ProjectContext } from '../../module.ts'
import { redactRecord } from '../../redact.ts'
import type { PreviewIndex } from '../previews/index.ts'
import { feedbackView, type HopFacts, type StoredFeedback } from './hops.ts'
import { anchorWords, feedbackId, messageOf, proposeRoute } from './route.ts'
import type { FeedbackStore } from './store.ts'

export class FeedbackError extends Error {
  readonly code: 'invalid' | 'not_found' | 'conflict'
  constructor(code: 'invalid' | 'not_found' | 'conflict', message: string) {
    super(message)
    this.code = code
  }
}

export interface FeedbackServiceOptions {
  context: ProjectContext
  store: FeedbackStore
  previews: PreviewIndex | null
  /** A command of lane D's queue for this project, or null. */
  command(id: string): Promise<Command | null>
  author: () => string
  now: () => Date
}

export interface FeedbackService {
  create(input: FeedbackCreate): Promise<Feedback>
  list(filter?: { previewId?: string; taskId?: string; commit?: string }): Promise<Feedback[]>
  route(id: string, update: FeedbackRouteUpdate): Promise<Feedback>
}

export function createFeedbackService(options: FeedbackServiceOptions): FeedbackService {
  const { context, store } = options
  const projectId = context.project.id
  const preview = (id: string) => options.previews?.get(id)?.preview ?? null
  const taskStatus = (id: string) => context.index.task(id)?.task.status ?? null

  // A list can contain many messages from the same run. Share one view of
  // the journal per response, without holding onto evidence between requests.
  function evidence() {
    const byType = new Map<string, ReturnType<HopFacts['events']>>()
    const reads = new Map<string, Promise<string | null>>()
    return {
      events(type: string) {
        const known = byType.get(type)
        if (known) return known
        const events = context.index.events(0, 1_000_000, type).events
        byType.set(type, events)
        return events
      },
      readText(path: string) {
        const known = reads.get(path)
        if (known) return known
        // Deduplicate concurrent reads only. A long history should not keep
        // every previous prompt or brief resident for the whole request.
        const pending = context.files.readText(join(context.project.stateDir, path)).finally(() => reads.delete(path))
        reads.set(path, pending)
        return pending
      },
    }
  }

  async function view(item: StoredFeedback, facts = evidence()): Promise<Feedback> {
    const command = item.commandId === null ? null : await options.command(item.commandId)
    return feedbackView(item, { command, ...facts })
  }

  return {
    async create(input) {
      const { anchor } = input
      if (anchor.kind === 'preview' && preview(anchor.previewId) === null)
        throw new FeedbackError('invalid', `there is no preview ${anchor.previewId}`)
      if (anchor.kind === 'task' && taskStatus(anchor.taskId) === null)
        throw new FeedbackError('invalid', `there is no task ${anchor.taskId}`)
      const id = feedbackId(randomUUID)
      const about = anchorWords(anchor, anchor.kind === 'preview' ? preview(anchor.previewId) : null)
      const item: StoredFeedback = {
        id,
        projectId,
        anchor,
        text: input.text,
        message: messageOf(id, input.text, about),
        author: options.author(),
        createdAt: options.now().toISOString(),
        proposedRoute: proposeRoute(anchor, { taskStatus, preview }),
        route: null,
        commandId: null,
      }
      store.add(item)
      return view(item)
    },

    async list(filter = {}) {
      const items = store.list(projectId).filter((item) => {
        const a = item.anchor
        if (filter.previewId && !(a.kind === 'preview' && a.previewId === filter.previewId)) return false
        if (filter.taskId && !(a.kind === 'task' && a.taskId === filter.taskId)) return false
        if (filter.commit && !((a.kind === 'preview' || a.kind === 'commit') && a.commit === filter.commit))
          return false
        return true
      })
      const facts = evidence()
      return Promise.all(items.map((item) => view(item, facts)))
    },

    async route(id, update) {
      const item = store.get(projectId, id)
      if (!item) throw new FeedbackError('not_found', `no feedback ${id}`)
      if (item.commandId !== null) throw new FeedbackError('conflict', `feedback ${id} is already routed`)
      const command = await options.command(update.commandId)
      const expected = routeCommand(update.route, item.message)
      if (!command || command.projectId !== projectId)
        throw new FeedbackError('invalid', `there is no command ${update.commandId} for this project`)
      if (command.action !== expected.action)
        throw new FeedbackError('invalid', `command ${command.id} is ${command.action}, not ${expected.action}`)
      // Matching the action name alone can attribute a different note or
      // target to this item. The command log contains redacted parameters.
      const shown = redactRecord(expected.params)
      if (Object.entries(shown).some(([key, value]) => command.params[key] !== value))
        throw new FeedbackError('invalid', 'The command belongs to a different feedback message or target.')
      if (!store.route(projectId, id, update.route, update.commandId))
        throw new FeedbackError('conflict', `feedback ${id} is already routed`)
      return feedbackView({ ...item, route: update.route, commandId: update.commandId }, { command, ...evidence() })
    },
  }
}

/** Read a command through the server's own REST route (lane D owns the queue). */
export async function commandVia(
  request: ((path: string) => Promise<Response>) | undefined,
  projectId: string,
  id: string,
): Promise<Command | null> {
  if (!request) return null
  const response = await request(`/api/projects/${encodeURIComponent(projectId)}/commands/${encodeURIComponent(id)}`)
  if (!response.ok) return null
  return parse(CommandSchema, await response.json())
}
