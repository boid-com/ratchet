/**
 * Serving a topic over a source of revisions (a project's index, the project list): snapshot or resume,
 * then coalesced deltas, with back-pressure (ARCHITECTURE §10).
 *
 * - A client that resumes with `since` equal to the current revision gets nothing; one that is behind gets
 *   the changes it missed when the source still holds them, else a snapshot.
 * - Changes are coalesced for 50 ms and sent as one delta (the last change of each entity wins).
 * - While the client's queue is above the limit, deltas are held back; when too many pile up they are
 *   dropped and the client gets a fresh snapshot once it catches up. A client that stays congested for 30 s
 *   is disconnected (it reconnects and resumes).
 */
import type { Change } from '@ratchet-ui/shared'
import { mergeChanges } from '../live/diff.ts'
import type { TopicSink, TopicSubscription } from '../module.ts'
import { BACKLOG_LIMIT } from './socket.ts'

export interface RevisionSource {
  readonly rev: number
  changesSince(rev: number): Change[] | null
  subscribe(listener: (rev: number, changes: Change[]) => void): () => void
}

export interface RevisionedOptions {
  /** The topic's full state now. */
  snapshot(): unknown
  /** Which changes of the source belong to this topic (default: all). */
  filter?: (change: Change) => boolean
  coalesceMs?: number
  /** Changes held back for a congested client before they are replaced by a snapshot. */
  maxPending?: number
  backlogLimit?: number
  tooSlowMs?: number
  now?: () => number
}

export function serveRevisions(
  source: RevisionSource,
  since: number | null,
  sink: TopicSink,
  options: RevisionedOptions,
): TopicSubscription {
  const filter = options.filter ?? (() => true)
  const coalesceMs = options.coalesceMs ?? 50
  const maxPending = options.maxPending ?? 5000
  const backlogLimit = options.backlogLimit ?? BACKLOG_LIMIT
  const tooSlowMs = options.tooSlowMs ?? 30_000
  const now = options.now ?? (() => Date.now())

  let pending: Change[][] = []
  let pendingCount = 0
  let pendingRev: number | null = null
  let needSnapshot = false
  let congestedSince: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const schedule = (ms: number) => {
    timer ??= setTimeout(flush, ms)
  }

  function flush(): void {
    timer = null
    if (closed) return
    if (sink.backlog() > backlogLimit) {
      congestedSince ??= now()
      if (now() - congestedSince > tooSlowMs) {
        sink.tooSlow()
        return
      }
      if (pendingCount > maxPending) {
        pending = []
        pendingCount = 0
        needSnapshot = true
      }
      schedule(100)
      return
    }
    congestedSince = null
    if (needSnapshot) {
      needSnapshot = false
      pending = []
      pendingCount = 0
      pendingRev = null
      sink.snapshot(source.rev, options.snapshot())
      return
    }
    if (pendingRev === null) return
    const changes = mergeChanges(pending)
    const rev = pendingRev
    pending = []
    pendingCount = 0
    pendingRev = null
    if (changes.length > 0) sink.delta(rev, changes)
  }

  // First frame: nothing when the client is current, what it missed when the source still holds it, else
  // a snapshot.
  const missed = since === null ? null : source.changesSince(since)
  if (missed === null) sink.snapshot(source.rev, options.snapshot())
  else if (since !== source.rev) {
    const relevant = missed.filter(filter)
    if (relevant.length > 0) sink.delta(source.rev, mergeChanges([relevant]))
  }

  const unsubscribe = source.subscribe((rev, changes) => {
    const relevant = changes.filter(filter)
    if (relevant.length === 0) return
    pending.push(relevant)
    pendingCount += relevant.length
    pendingRev = rev
    schedule(coalesceMs)
  })

  return {
    close() {
      closed = true
      unsubscribe()
      if (timer !== null) clearTimeout(timer)
    },
  }
}
