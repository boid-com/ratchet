/**
 * Feedback of one project in the browser (REV-5, REV-6): the items about something, a new item, and routing
 * one: the route's command goes through the command queue like every action (lane D), and the server is
 * told which command carried it. Hops are the server's reading of Ratchet's records; `load` asks again.
 */
import {
  type Feedback,
  type FeedbackAnchor,
  FeedbackListSchema,
  type FeedbackRoute,
  FeedbackSchema,
  parse,
  routeCommand,
} from '@ratchet-ui/shared'
import { untrack } from 'svelte'
import { commands } from '../../lib/live/commands.svelte.ts'

export interface FeedbackFilter {
  previewId?: string
  taskId?: string
  commit?: string
}

const HEADERS = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }

export class FeedbackStore {
  readonly project: string
  readonly filter: FeedbackFilter
  readonly #fetch: typeof fetch
  items = $state.raw<Feedback[]>([])
  status = $state<'idle' | 'loading' | 'ready' | 'error'>('idle')
  error = $state<string | null>(null)
  #sequence = 0

  constructor(project: string, filter: FeedbackFilter = {}, fetcher: typeof fetch = (i, init) => fetch(i, init)) {
    this.project = project
    this.filter = filter
    this.#fetch = fetcher
  }

  #path(rest: string): string {
    return `/api/projects/${encodeURIComponent(this.project)}${rest}`
  }

  /**
   * Read the items again; an answer that arrives after a newer request is dropped. Components call it from an
   * effect: it reads its own state untracked, or each answer would run that effect, and so this, again.
   */
  async load(signal?: AbortSignal): Promise<void> {
    const before = untrack(() => this.items)
    const sequence = ++this.#sequence
    if (untrack(() => this.status) === 'idle') this.status = 'loading'
    const query = new URLSearchParams()
    if (this.filter.previewId) query.set('preview', this.filter.previewId)
    if (this.filter.taskId) query.set('task', this.filter.taskId)
    if (this.filter.commit) query.set('commit', this.filter.commit)
    try {
      const response = await this.#fetch(
        this.#path(`/feedback${query.size ? `?${query}` : ''}`),
        signal ? { signal } : {},
      )
      if (!response.ok) throw new Error(`the server answered ${response.status}`)
      const list = parse(FeedbackListSchema, await response.json())
      if (!list) throw new Error('the server’s answer could not be read')
      if (signal?.aborted || sequence !== this.#sequence) return
      // A successful write replaced the array while this older read was in
      // flight. Read again so it cannot hide a draft or undo a send receipt.
      if (this.items !== before) return this.load(signal)
      this.items = list.items
      this.status = 'ready'
      this.error = null
    } catch (error) {
      if (signal?.aborted || sequence !== this.#sequence) return
      this.status = 'error'
      this.error = `Feedback could not be loaded: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Save a new item; the server proposes its route. */
  async create(anchor: FeedbackAnchor, text: string): Promise<Feedback> {
    const response = await this.#fetch(this.#path('/feedback'), {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ anchor, text }),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new Error(messageOf(body) ?? `the server answered ${response.status}`)
    const item = parse(FeedbackSchema, body)
    if (!item) throw new Error('the server’s answer could not be read')
    this.items = [item, ...this.items.filter((i) => i.id !== item.id)]
    return item
  }

  /**
   * Route an item: guidance for a task or the planner goes through the guidance service (its check, and its
   * record names the item, ARCHITECTURE §14); anything else is a command of the queue. Then the server is
   * told which command carried it.
   */
  async route(item: Feedback, route: FeedbackRoute): Promise<Feedback> {
    const commandId = (await this.#viaGuidance(item, route)) ?? (await this.#viaQueue(item, route))
    const response = await this.#fetch(this.#path(`/feedback/${encodeURIComponent(item.id)}`), {
      method: 'PATCH',
      headers: HEADERS,
      body: JSON.stringify({ route, commandId }),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new Error(messageOf(body) ?? `the server answered ${response.status}`)
    const routed = parse(FeedbackSchema, body)
    if (!routed) throw new Error('the server’s answer could not be read')
    this.items = this.items.map((i) => (i.id === routed.id ? routed : i))
    return routed
  }

  /** The command id, or null when this server has no guidance service (then the queue carries it). */
  async #viaGuidance(item: Feedback, route: FeedbackRoute): Promise<string | null> {
    const target =
      route.kind === 'task-guidance'
        ? { kind: 'task', taskId: route.taskId }
        : route.kind === 'planner-guidance'
          ? { kind: 'planner' }
          : null
    if (target === null) return null
    const response = await this.#fetch(this.#path('/guidance'), {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ target, text: item.message, feedbackId: item.id }),
    })
    if (response.status === 404) return null
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new Error(messageOf(body) ?? `the server answered ${response.status}`)
    const commandId = (body as { commandId?: unknown } | null)?.commandId
    if (typeof commandId !== 'string') throw new Error((body as { note?: string } | null)?.note ?? 'it was not sent')
    return commandId
  }

  async #viaQueue(item: Feedback, route: FeedbackRoute): Promise<string> {
    const { action, params } = routeCommand(route, item.message)
    return (await commands.issue(this.project, action, params)).id
  }
}

const messageOf = (body: unknown): string | null => {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message
  return typeof message === 'string' ? message : null
}

/** A version and its previews share a single read. Only sent items awaiting
 * a receipt need a follow-up. Never overlap polls on a slow connection. */
export function followFeedback(current: () => FeedbackStore | null): void {
  $effect(() => {
    const store = current()
    if (!store) return
    const controller = new AbortController()
    void store.load(controller.signal)
    $effect(() => {
      if (!store.items.some((item) => item.commandId && item.state !== 'accepted' && item.state !== 'failed')) return
      let loading = false
      const timer = setInterval(async () => {
        if (loading) return
        loading = true
        try {
          await store.load(controller.signal)
        } finally {
          loading = false
        }
      }, 5000)
      return () => clearInterval(timer)
    })
    return () => controller.abort()
  })
}
