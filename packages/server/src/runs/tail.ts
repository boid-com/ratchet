/**
 * Follow a running agent's transcript (WP C3, ARCHITECTURE §4.2, §6): one follower per run, alive only
 * while someone subscribes. It polls the size of the run's primary source (250 ms), parses what was
 * added (whole lines, whole frames: the parsers' cursors), and hands each subscriber the events after the
 * last one it got, so backfill and follow never overlap. It checks the run's status (1 s); when the run
 * has ended it delivers the last events and says `gone`. A running Claude worker's inbox is watched as well:
 * the operator's message is placed in the run's events when its runner gives it to the agent, sometimes
 * among events a subscriber already has (after the tool call it came with), and that subscriber is then
 * sent the page again.
 */
import type { AgentEvent, AgentRun, RunEventsPage } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../module.ts'
import type { RunIndex } from './index.ts'
import { MAX_PAGE, page, primarySource, type TranscriptStore, withEventUsage } from './transcript.ts'

/** What a follower tells one subscriber. */
export interface FollowSink {
  /** The whole state again: the first page, or a new one when the run's source was replaced. */
  snapshot(page: RunEventsPage): void
  events(events: AgentEvent[]): void
  gone(reason: string): void
}

export interface FollowOptions {
  pollMs?: number
  statusMs?: number
}

/** How long a subscription to a run that does not exist yet waits for it to appear. */
const APPEAR_WAIT_MS = 5000

interface Subscriber {
  sink: FollowSink
  /** The last event the subscriber has, as `[seq, part]`; null before its first event. */
  last: [number, number] | null
  /** Where the events after `last` started in the run's events when it was last sent some. */
  held: number
}

export class RunFollower {
  private readonly files: ReadonlyFiles
  private readonly index: RunIndex
  private readonly store: TranscriptStore
  private readonly runId: string
  private readonly pollMs: number
  private readonly statusMs: number
  private readonly onIdle: () => void
  private readonly subscribers = new Set<Subscriber>()
  private run: AgentRun | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastStatusCheck = 0
  private signature = ''
  private stopped = false

  constructor(
    files: ReadonlyFiles,
    index: RunIndex,
    store: TranscriptStore,
    runId: string,
    onIdle: () => void,
    options: FollowOptions = {},
  ) {
    this.files = files
    this.index = index
    this.store = store
    this.runId = runId
    this.onIdle = onIdle
    this.pollMs = options.pollMs ?? 250
    this.statusMs = options.statusMs ?? 1000
  }

  /**
   * Add a subscriber: it gets a snapshot (the page after `after`, or the last page) and then every event
   * that follows. A run that has already ended gets its snapshot and `gone` at once.
   */
  async subscribe(sink: FollowSink, after: number | null): Promise<() => void> {
    const run = this.run ?? (await this.appeared())
    if (run === null) {
      sink.gone('no such run')
      if (this.subscribers.size === 0) this.stop()
      return () => {}
    }
    this.run = run
    const events = await this.store.events(run)
    let first = page(events, after === null ? {} : { after, limit: MAX_PAGE })
    // Too far behind for one page: start again from the last page.
    if (after !== null && first.more.after) first = page(events, {})
    sink.snapshot({ run: withEventUsage(run, events), ...first })
    if (run.status !== 'running') {
      sink.gone('finished')
      if (this.subscribers.size === 0) this.stop()
      return () => {}
    }
    const lastEvent = first.events.at(-1) ?? null
    const last: Subscriber['last'] =
      lastEvent === null ? (after === null ? null : [after, Number.MAX_SAFE_INTEGER]) : [lastEvent.seq, lastEvent.part]
    const subscriber: Subscriber = { sink, last, held: last === null ? 0 : firstAfter(events, last) }
    this.subscribers.add(subscriber)
    this.schedule()
    return () => this.remove(subscriber)
  }

  /**
   * The run, waiting a little for one that is starting: a try is announced (journal, lease) a moment
   * before its agent writes the first byte its run is recognised by.
   */
  private async appeared(): Promise<AgentRun | null> {
    const deadline = Date.now() + APPEAR_WAIT_MS
    for (;;) {
      const run = await this.index.get(this.runId)
      if (run !== null || Date.now() >= deadline || this.stopped) return run
      await new Promise((resolve) => setTimeout(resolve, this.pollMs))
    }
  }

  get size(): number {
    return this.subscribers.size
  }

  private remove(subscriber: Subscriber): void {
    this.subscribers.delete(subscriber)
    if (this.subscribers.size === 0) this.stop()
  }

  private stop(): void {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.onIdle()
  }

  private schedule(): void {
    if (this.timer !== null || this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
        .catch(() => {
          // A read that failed (a file replaced mid-read) is retried at the next tick.
        })
        .finally(() => {
          if (this.subscribers.size > 0) this.schedule()
        })
    }, this.pollMs)
  }

  private async tick(): Promise<void> {
    let run = this.run
    if (run === null) return
    const now = Date.now()
    if (now - this.lastStatusCheck >= this.statusMs) {
      this.lastStatusCheck = now
      run = (await this.index.get(this.runId)) ?? run
      const before = primarySource(this.run as AgentRun)
      const after = primarySource(run)
      this.run = run
      if (before?.path !== after?.path) return this.replaced(run)
    }
    const source = primarySource(run)
    if (source === null) return
    const stat = await this.files.stat(source.path)
    const inbox = await this.store.guidanceStamp(run)
    const signature = stat === null ? '' : `${stat.ino}:${stat.size}:${stat.mtimeMs}:${inbox}`
    const ended = run.status !== 'running'
    if (signature !== this.signature || ended) {
      this.signature = signature
      const events = await this.store.events(run)
      if (this.subscribers.size === 0) return
      for (const subscriber of this.subscribers) this.deliver(subscriber, run, events)
    }
    if (ended) {
      for (const subscriber of [...this.subscribers]) subscriber.sink.gone('finished')
      this.subscribers.clear()
      this.stop()
    }
  }

  /** The run's display source changed (its session log appeared): everyone starts from a new snapshot. */
  private async replaced(run: AgentRun): Promise<void> {
    const events = await this.store.events(run)
    for (const subscriber of this.subscribers) this.resend(subscriber, run, events)
  }

  /** The last page again, replacing what the subscriber holds. */
  private resend(subscriber: Subscriber, run: AgentRun, events: AgentEvent[]): void {
    const last = page(events, {})
    subscriber.sink.snapshot({ run: withEventUsage(run, events), ...last })
    const lastEvent = last.events.at(-1)
    subscriber.last = lastEvent === undefined ? null : [lastEvent.seq, lastEvent.part]
    subscriber.held = events.length
  }

  private deliver(subscriber: Subscriber, run: AgentRun, events: AgentEvent[]): void {
    const from = subscriber.last === null ? 0 : firstAfter(events, subscriber.last)
    // An event was placed among those the subscriber has: what it holds is no longer in order.
    if (from !== subscriber.held) {
      this.resend(subscriber, run, events)
      return
    }
    if (from >= events.length) return
    const fresh = events.slice(from)
    const lastEvent = fresh.at(-1) as AgentEvent
    subscriber.last = [lastEvent.seq, lastEvent.part]
    subscriber.held = events.length
    subscriber.sink.events(fresh)
  }
}

/** The index of the first event after position `[seq, part]` (events are ordered by both). */
function firstAfter(events: AgentEvent[], [seq, part]: [number, number]): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const middle = (low + high) >> 1
    const event = events[middle] as AgentEvent
    if (event.seq > seq || (event.seq === seq && event.part > part)) high = middle
    else low = middle + 1
  }
  return low
}

/** The followers of one project's runs, made on first subscription and dropped when the last one leaves. */
export class Followers {
  private readonly files: ReadonlyFiles
  private readonly index: RunIndex
  private readonly store: TranscriptStore
  private readonly options: FollowOptions
  private readonly followers = new Map<string, RunFollower>()

  constructor(files: ReadonlyFiles, index: RunIndex, store: TranscriptStore, options: FollowOptions = {}) {
    this.files = files
    this.index = index
    this.store = store
    this.options = options
  }

  follow(runId: string, sink: FollowSink, after: number | null): Promise<() => void> {
    let follower = this.followers.get(runId)
    if (follower === undefined) {
      const created = new RunFollower(
        this.files,
        this.index,
        this.store,
        runId,
        () => {
          if (this.followers.get(runId) === created) this.followers.delete(runId)
        },
        this.options,
      )
      follower = created
      this.followers.set(runId, follower)
    }
    return follower.subscribe(sink, after)
  }

  /** Runs being followed now. */
  get active(): string[] {
    return [...this.followers.keys()]
  }
}
