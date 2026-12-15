/**
 * The worker's last message of a try, for a Result tab whose try filed no report (FU2 item 5): the last
 * events of the worker's transcript, read once per run.
 */
import { RunEventsPageSchema } from '@ratchet-ui/shared'
import { api } from '../../lib/live/api.ts'
import { lastMessage } from './result.ts'

/** Enough events to reach the last message past the run's closing events (usage, end). */
const LAST_EVENTS = 50

/** `runId` null: nothing to read. A run without a readable transcript gives null, quietly. */
export function useLastMessage(project: () => string, runId: () => string | null): { readonly text: string | null } {
  let text = $state<string | null>(null)
  $effect(() => {
    const p = project()
    const run = runId()
    text = null
    if (run === null) return
    const controller = new AbortController()
    api
      .get(
        `/api/projects/${encodeURIComponent(p)}/runs/${encodeURIComponent(run)}/events?limit=${LAST_EVENTS}`,
        RunEventsPageSchema,
        controller.signal,
      )
      .then((page) => {
        text = lastMessage(page.events)
      })
      .catch(() => {
        // No transcript to quote (not on file, or not readable): the tab says only that no report was filed.
      })
    return () => controller.abort()
  })
  return {
    get text() {
      return text
    },
  }
}
