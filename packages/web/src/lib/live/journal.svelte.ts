/**
 * A project's journal, live (`journal` topic: a snapshot of the latest page, then appended events), with
 * earlier pages fetched on request over REST. Events are kept in `seq` order without duplicates; after a
 * reconnect a missing stretch is fetched so the feed has no hole.
 */
import { type Change, type JournalEvent, JournalEventSchema, JournalPageSchema, parse } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { api, errorWords } from './api.ts'
import type { DeltaResult, TopicStatus } from './project.svelte.ts'

const SnapshotSchema = v.object({
  events: v.array(JournalEventSchema),
  next: v.nullable(v.number()),
  firstSeq: v.nullable(v.number()),
})

/** The most events kept in the page; older ones drop out (they can be fetched again). */
export const JOURNAL_KEEP = 20_000

export class JournalStore {
  readonly projectId: string
  status = $state<TopicStatus>('loading')
  problem = $state<string | null>(null)
  /** The server's error code when it refused the topic (`not_found`, `unknown_topic`, …). */
  problemCode = $state<string | null>(null)
  events = $state.raw<JournalEvent[]>([])
  /** The lowest `seq` the server still has; earlier events were rotated away before it saw them. */
  firstSeq = $state<number | null>(null)
  loadingEarlier = $state(false)
  rev = -1

  constructor(projectId: string) {
    this.projectId = projectId
  }

  /** Whether older events exist on the server than the oldest shown. */
  get hasEarlier(): boolean {
    const oldest = this.events[0]?.seq
    return oldest !== undefined && this.firstSeq !== null && oldest > this.firstSeq
  }

  applySnapshot(rev: number, data: unknown): boolean {
    const snapshot = parse(SnapshotSchema, data)
    if (snapshot === null) {
      this.fail('The server sent a journal page this page cannot read.')
      return false
    }
    const last = this.events.at(-1)?.seq ?? null
    this.firstSeq = snapshot.firstSeq
    this.#merge(snapshot.events)
    const first = snapshot.events[0]?.seq
    // Reconnected after more happened than the snapshot's page holds: fetch the stretch in between.
    if (last !== null && first !== undefined && first > last + 1) void this.#fetch(last, first - last - 1)
    this.rev = rev
    this.status = 'ready'
    return true
  }

  applyDelta(_rev: number, _changes: Change[]): DeltaResult {
    return 'duplicate'
  }

  applyEvents(events: unknown[]): void {
    const parsed: JournalEvent[] = []
    for (const raw of events) {
      const event = parse(JournalEventSchema, raw)
      if (event !== null) parsed.push(event)
    }
    this.#merge(parsed)
    const last = this.events.at(-1)?.seq
    if (last !== undefined) this.rev = last
  }

  /** Fetch the page before the oldest event shown. */
  async loadEarlier(count = 500): Promise<void> {
    const oldest = this.events[0]?.seq
    if (oldest === undefined || this.loadingEarlier) return
    const after = Math.max((this.firstSeq ?? 1) - 1, oldest - count - 1)
    this.loadingEarlier = true
    try {
      await this.#fetch(after, oldest - after - 1)
    } finally {
      this.loadingEarlier = false
    }
  }

  async #fetch(after: number, limit: number): Promise<void> {
    if (limit <= 0) return
    try {
      const page = await api.get(
        `/api/projects/${encodeURIComponent(this.projectId)}/journal?after=${after}&limit=${Math.min(limit, 1000)}`,
        JournalPageSchema,
      )
      if (page.firstSeq !== null) this.firstSeq = page.firstSeq
      this.#merge(page.events)
    } catch (error) {
      this.problem = `Earlier events could not be loaded: ${errorWords(error)}`
    }
  }

  #merge(incoming: JournalEvent[]): void {
    if (incoming.length === 0) return
    const bySeq = new Map(this.events.map((e) => [e.seq, e]))
    for (const event of incoming) bySeq.set(event.seq, event)
    const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    this.events = merged.length > JOURNAL_KEEP ? merged.slice(merged.length - JOURNAL_KEEP) : merged
  }

  fail(message: string, code: string | null = null): void {
    this.status = 'error'
    this.problem = message
    this.problemCode = code
  }
}
