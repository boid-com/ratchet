/**
 * The review data of one project in the browser: the work graph and the timeline, kept live by the
 * `review` topic (WP E2.2). A snapshot replaces everything; a delta must follow the last revision, else
 * the live client resubscribes for a fresh snapshot (never a silently wrong store).
 */
import { applyReviewChanges, type Change, parse, type ReviewSnapshot, ReviewSnapshotSchema } from '@ratchet-ui/shared'
import { type FrameTarget, type LiveClient, live } from '../../lib/live/client.svelte.ts'
import type { DeltaResult } from '../../lib/live/project.svelte.ts'

export type ReviewStatus = 'loading' | 'ready' | 'error' | 'gone'

export class ReviewStore implements FrameTarget {
  readonly project: string
  data = $state.raw<ReviewSnapshot | null>(null)
  rev = $state(-1)
  status = $state<ReviewStatus>('loading')
  error = $state<string | null>(null)

  constructor(project: string) {
    this.project = project
  }

  applySnapshot(rev: number, data: unknown): boolean {
    const parsed = parse(ReviewSnapshotSchema, data)
    if (parsed === null) {
      this.fail('The server sent work data this page cannot read.')
      return false
    }
    this.data = parsed
    this.rev = rev
    this.status = 'ready'
    this.error = null
    return true
  }

  applyDelta(rev: number, changes: Change[]): DeltaResult {
    if (this.data === null || this.rev < 0) return 'gap'
    if (rev <= this.rev) return 'duplicate'
    if (rev !== this.rev + 1) return 'gap'
    this.data = applyReviewChanges(this.data, changes)
    this.rev = rev
    return 'applied'
  }

  fail(message: string): void {
    this.status = 'error'
    this.error = message
  }

  end(reason: string): void {
    this.status = 'gone'
    this.error = reason
  }
}

/** Hold the review topic of a project while the calling component lives; follows a changing id. */
export function useReview(
  id: () => string | null,
  client: LiveClient = live,
): { readonly current: ReviewStore | null } {
  let store = $state.raw<ReviewStore | null>(null)
  $effect.pre(() => {
    const project = id()
    if (project === null) {
      store = null
      return
    }
    const handle = client.topic({ k: 'review', p: project }, () => new ReviewStore(project))
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
  }
}
