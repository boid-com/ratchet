/**
 * The finished work as it was at a past moment (REV-8). In history mode (`?at=`) the Review page reads the
 * timeline the server builds from Ratchet's journal up to that moment (`GET …/timeline?at=`): later moves,
 * suite results and take-backs are not in it. Read once per project and moment; the past does not change.
 */
import { type Timeline, TimelineSchema } from '@ratchet-ui/shared'
import { api, errorWords } from '../../lib/live/api.ts'

export interface PastTimeline {
  status: 'loading' | 'ready' | 'error'
  timeline: Timeline | null
  error: string | null
}

const LOADING: PastTimeline = { status: 'loading', timeline: null, error: null }

/** The timeline of `id()` as it was at `at()`, while the calling component lives; nothing is asked in the present. */
export function usePastTimeline(id: () => string | null, at: () => string | null): { readonly current: PastTimeline } {
  let current = $state.raw<PastTimeline>(LOADING)
  $effect(() => {
    const project = id()
    const moment = at()
    current = LOADING
    if (project === null || moment === null) return
    const controller = new AbortController()
    const path = `/api/projects/${encodeURIComponent(project)}/timeline?at=${encodeURIComponent(moment)}`
    api
      .get(path, TimelineSchema, controller.signal)
      .then((timeline) => {
        if (!controller.signal.aborted) current = { status: 'ready', timeline, error: null }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) current = { status: 'error', timeline: null, error: errorWords(error) }
      })
    return () => controller.abort()
  })
  return {
    get current() {
      return current
    },
  }
}
