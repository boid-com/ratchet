/**
 * Whether the moment a past page shows falls where this server was not running (lane F; lane R pass 3,
 * item 5): the shell's history banner then says there is no record between two moments.
 */
import { HistoryInfoSchema } from '@ratchet-ui/shared'
import { api } from '../../lib/live/api.ts'
import { type Gap, gapAt } from './watch.ts'

export function useHistoryGap(project: () => string | null, at: () => string | null): { readonly current: Gap | null } {
  let gap = $state.raw<Gap | null>(null)
  $effect(() => {
    const id = project()
    const moment = at()
    gap = null
    if (id === null || moment === null) return
    const controller = new AbortController()
    api
      .get(`/api/projects/${encodeURIComponent(id)}/history`, HistoryInfoSchema, controller.signal)
      .then((info) => {
        gap = gapAt(info.watched, Date.parse(moment))
      })
      .catch(() => {
        // No history: the page itself says so.
      })
    return () => controller.abort()
  })
  return {
    get current() {
      return gap
    },
  }
}
