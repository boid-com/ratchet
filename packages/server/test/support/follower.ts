/**
 * One browser tab for tests that watch a server from outside: it follows a project (folding the deltas into a
 * model as the browser's store does), its journal and the project list, and can lose its connection and
 * resume with `since`. Used by the soak and by the live observer.
 */
import type { Change, JournalEvent } from '@ratchet-ui/shared'
import { connect, EntityStore, type Frame, type TestClient } from './ws-client.ts'

/** One browser tab: the project (folded into a model), its journal and the project list. */
export class Follower {
  readonly store = new EntityStore()
  readonly seqs: number[] = []
  readonly problems: string[] = []
  /** Change → frame latencies (ms) of task records Ratchet rewrote, measured from Ratchet's own stamp. */
  readonly latencies: number[] = []
  #client: TestClient | null = null
  #read = 0
  readonly #stamps = new Map<string, string>()

  async connect(url: string, projectId: string): Promise<void> {
    const client = await connect(url)
    this.#client = client
    this.#read = 0
    const since = this.store.rev >= 0 ? { since: this.store.rev } : {}
    client.send({ t: 'sub', id: 1, topic: { k: 'project', p: projectId }, ...since })
    client.send({ t: 'sub', id: 2, topic: { k: 'journal', p: projectId, after: this.seqs.at(-1) ?? 0 } })
    client.send({ t: 'sub', id: 3, topic: { k: 'projects' } })
    await client.next((frame) => frame.t === 'snap' && frame.id === 3)
  }

  /** Fold what arrived since the last call. */
  drain(measure: boolean): void {
    const frames = this.#client?.frames ?? []
    for (; this.#read < frames.length; this.#read++) {
      const frame = frames[this.#read] as Frame
      if (frame.t === 'error' || frame.t === 'gone') this.problems.push(JSON.stringify(frame))
      if (frame.id === 1) this.#project(frame, measure)
      if (frame.id === 2 && frame.t === 'snap') this.#journal((frame.data as { events: JournalEvent[] }).events)
      if (frame.id === 2 && frame.t === 'event') this.#journal(frame.events as JournalEvent[])
    }
  }

  close(): void {
    this.#client?.close()
    this.#client = null
  }

  #project(frame: Frame, measure: boolean): void {
    try {
      this.store.apply(frame)
    } catch (error) {
      this.problems.push(String(error))
      return
    }
    if (frame.t !== 'delta') return
    for (const change of frame.changes as Change[]) {
      if (change.op !== 'upsert' || change.entity !== 'task') continue
      const stamp = (change.value as { updatedAt?: string | null }).updatedAt ?? null
      if (stamp === null || this.#stamps.get(change.id) === stamp) continue
      this.#stamps.set(change.id, stamp)
      if (measure) this.latencies.push(frame.wall - Date.parse(stamp))
    }
  }

  #journal(events: JournalEvent[]): void {
    for (const event of events) this.seqs.push(event.seq)
  }
}

/** The 95th percentile of `values` (0 for none). */
export const p95 = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? 0
