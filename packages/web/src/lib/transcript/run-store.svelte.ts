/**
 * The client side of the `run` topic (WP C4): a run's metadata and its events, a snapshot page first,
 * then each new event as the server follows the run. Earlier pages are fetched over REST on demand.
 */
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentRun,
  AgentRunSchema,
  type Change,
  parse,
  RunEventsPageSchema,
} from '@ratchet-ui/shared'
import { api, errorWords } from '../live/api.ts'
import { type FrameTarget, type LiveClient, live } from '../live/client.svelte.ts'

/** Events fetched per earlier page. */
const EARLIER_PAGE = 500
/** How long to wait before asking again for a run the server does not know yet but that is expected. */
export const START_RETRY_MS = 2000

export class RunStore implements FrameTarget {
  /** Always asks for a fresh snapshot on (re)subscribe: the snapshot replaces what the store holds. */
  rev = -1
  readonly project: string
  readonly runId: string
  run = $state.raw<AgentRun | null>(null)
  events = $state.raw<AgentEvent[]>([])
  /** Earlier events exist on the server. */
  hasEarlier = $state(false)
  loadingEarlier = $state(false)
  /** Why the topic ended (`finished`, `no such run`), or null while it is live. */
  ended = $state<string | null>(null)
  error = $state<string | null>(null)

  constructor(project: string, runId: string) {
    this.project = project
    this.runId = runId
  }

  get loaded(): boolean {
    return this.run !== null
  }

  applySnapshot(_rev: number, data: unknown): boolean {
    const page = parse(RunEventsPageSchema, data)
    if (page === null) {
      this.error = 'The server sent a transcript this page cannot read.'
      return false
    }
    this.run = page.run
    this.events = page.events
    this.hasEarlier = page.more.before
    this.ended = null
    this.error = null
    return true
  }

  applyDelta(_rev: number, _changes: Change[]): 'invalid' {
    return 'invalid'
  }

  applyEvents(raw: unknown[]): void {
    const last = this.events.at(-1)
    const fresh: AgentEvent[] = []
    for (const item of raw) {
      const event = parse(AgentEventSchema, item)
      if (event === null) continue
      const tail = fresh.at(-1) ?? last
      if (tail !== undefined && !after(event, tail)) continue
      fresh.push(event)
    }
    if (fresh.length === 0) return
    this.events = [...this.events, ...fresh]
    // The header's count follows the stream. The snapshot counted every call up to it over the whole
    // transcript (none yet is null there), so the followed calls add to it.
    const calls = fresh.filter((event) => event.kind === 'tool.call').length
    const run = this.run
    if (calls > 0 && run !== null) {
      this.run = { ...run, usage: { ...run.usage, toolCalls: (run.usage.toolCalls ?? 0) + calls } }
    }
  }

  end(reason: string): void {
    this.ended = reason
    if (reason === 'finished') void this.refreshRun()
  }

  fail(message: string): void {
    this.error = message
  }

  /** Fetch the page before the first event held. */
  async loadEarlier(): Promise<void> {
    const first = this.events[0]
    if (first === undefined || !this.hasEarlier || this.loadingEarlier) return
    this.loadingEarlier = true
    try {
      const page = await api.get(`${this.base()}/events?before=${first.seq}&limit=${EARLIER_PAGE}`, RunEventsPageSchema)
      const head = this.events[0]
      const older = head === undefined ? page.events : page.events.filter((event) => after(head, event))
      this.events = [...older, ...this.events]
      this.hasEarlier = page.more.before
    } catch (error) {
      this.error = errorWords(error)
    } finally {
      this.loadingEarlier = false
    }
  }

  /** The run's final facts (outcome, usage) once it has ended. */
  private async refreshRun(): Promise<void> {
    try {
      this.run = await api.get(this.base(), AgentRunSchema)
    } catch {
      // The facts of the snapshot stay; the transcript itself is complete.
    }
  }

  private base(): string {
    return `/api/projects/${encodeURIComponent(this.project)}/runs/${encodeURIComponent(this.runId)}`
  }
}

/**
 * Hold the `run` topic of a run while the calling component lives; follows changing ids.
 *
 * ```ts
 * const run = useRun(() => params.project, () => params.run)
 * // run.current is the RunStore (null while either id is null); pass `expected` to keep asking for a run
 * // that is about to start
 * ```
 */
export function useRun(
  project: () => string | null,
  runId: () => string | null,
  client: () => LiveClient = () => live,
  expected: () => boolean = () => false,
): { readonly current: RunStore | null } {
  let store = $state.raw<RunStore | null>(null)
  /** Bumped to ask again for a run that is expected but not known yet. */
  let attempt = $state(0)
  $effect.pre(() => {
    void attempt
    const p = project()
    const r = runId()
    if (p === null || r === null) {
      store = null
      return
    }
    const handle = client().topic({ k: 'run', p, run: r }, () => new RunStore(p, r))
    store = handle.store
    return () => handle.release()
  })
  // A try's worker run exists only once the worker has written its first line, which can come a minute
  // after the try starts (the coach goes first): while the try runs, ask again. Likewise when the server ended
  // the topic as finished but the run, asked once more, says it still runs (a status read as the try started).
  $effect(() => {
    if (store === null || !expected()) return
    const again = store.ended === 'no such run' || (store.ended === 'finished' && store.run?.status === 'running')
    if (!again) return
    const timer = setTimeout(() => attempt++, START_RETRY_MS)
    return () => clearTimeout(timer)
  })
  return {
    get current() {
      return store
    },
  }
}

/** Whether `a` comes after `b` in a run's order (`seq`, then `part`). */
function after(a: AgentEvent, b: AgentEvent): boolean {
  return a.seq > b.seq || (a.seq === b.seq && a.part > b.part)
}
