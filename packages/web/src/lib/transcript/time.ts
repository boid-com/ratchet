/** The clock time of a transcript event, in the viewer's time zone, to the second. Pure. */
import type { AgentEvent } from '@ratchet-ui/shared'
import { formatAbsolute } from '../format/time.ts'
import { eventTime } from './format.ts'

const seconds = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** "14:03:44", or an empty string for an event without a time. */
export function clockTime(event: AgentEvent): string {
  const ms = eventMs(event)
  return ms === null ? '' : seconds.format(ms)
}

/** The full time with its zone, for hover text; says when the time is only when this server saw it. */
export function timeTitle(event: AgentEvent): string {
  const ms = eventMs(event)
  if (ms === null) return 'This source has no times'
  const absolute = formatAbsolute(ms)
  return event.ts === null ? `${absolute} (when this interface saw it)` : absolute
}

function eventMs(event: AgentEvent): number | null {
  const at = eventTime(event)
  if (at === null) return null
  const ms = Date.parse(at)
  return Number.isNaN(ms) ? null : ms
}
