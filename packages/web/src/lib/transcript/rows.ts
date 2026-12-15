/**
 * Events → the rows the transcript viewer shows (UX §5.5). A tool call and its result are one row; step
 * boundaries are not rows (the usage line closes a step); everything else is one row per event. Pure, so
 * the viewer recomputes it as events arrive and tests check it without a browser.
 */
import type { AgentEvent, EventOf } from '@ratchet-ui/shared'

export type Row =
  | { kind: 'start'; key: string; event: EventOf<'run.start'> }
  | { kind: 'message'; key: string; event: EventOf<'message'> }
  | { kind: 'reasoning'; key: string; event: EventOf<'reasoning'> }
  | {
      kind: 'tool'
      key: string
      call: EventOf<'tool.call'> | null
      result: EventOf<'tool.result'> | null
      /** For a result the log does not pair: the calls running then, one of which it belongs to. */
      candidates: EventOf<'tool.call'>[]
      /** A call whose output is one of the unpaired results that list it. */
      unmatched: boolean
    }
  | { kind: 'usage'; key: string; event: EventOf<'usage'> }
  | { kind: 'turn'; key: string; event: EventOf<'phase'> }
  | { kind: 'end'; key: string; event: EventOf<'run.end'> }
  | { kind: 'todo'; key: string; event: EventOf<'todo'> }
  | { kind: 'compaction'; key: string; event: EventOf<'compaction'> }
  | { kind: 'approval'; key: string; event: EventOf<'approval'> }
  | { kind: 'meta'; key: string; event: EventOf<'meta'> }
  | { kind: 'error'; key: string; event: EventOf<'error'> }

export function toRows(events: readonly AgentEvent[]): Row[] {
  const rows: Row[] = []
  /** Calls waiting for their result: call id → row index. */
  const open = new Map<string, number>()
  const calls = new Map<string, EventOf<'tool.call'>>()
  /** Calls named as a candidate by an unpaired result. */
  const unmatched = new Set<string>()
  for (const event of events) {
    switch (event.kind) {
      case 'tool.call': {
        if (event.callId !== null) {
          open.set(event.callId, rows.length)
          calls.set(event.callId, event)
        }
        rows.push({ kind: 'tool', key: event.id, call: event, result: null, candidates: [], unmatched: false })
        break
      }
      case 'tool.result': {
        const index = event.callId === null ? undefined : open.get(event.callId)
        const row = index === undefined ? undefined : rows[index]
        if (row?.kind === 'tool' && row.result === null) {
          rows[index as number] = { ...row, result: event }
          open.delete(event.callId as string)
        } else {
          const candidates = event.candidates.flatMap((id) => calls.get(id) ?? [])
          for (const id of event.candidates) unmatched.add(id)
          rows.push({ kind: 'tool', key: event.id, call: null, result: event, candidates, unmatched: false })
        }
        break
      }
      case 'phase':
        if (event.name === 'turn.start' || event.name === 'turn.end') rows.push({ kind: 'turn', key: event.id, event })
        break
      case 'usage':
        rows.push({ kind: 'usage', key: event.id, event })
        break
      case 'run.start':
        rows.push({ kind: 'start', key: event.id, event })
        break
      case 'run.end':
        rows.push({ kind: 'end', key: event.id, event })
        break
      default:
        rows.push({ kind: event.kind, key: event.id, event } as Row)
    }
  }
  if (unmatched.size === 0) return rows
  return rows.map((row) =>
    row.kind === 'tool' && row.result === null && row.call?.callId != null && unmatched.has(row.call.callId)
      ? { ...row, unmatched: true }
      : row,
  )
}

/** Everything a row says, collapsed parts included, for text search (AGT-7, WP C4.4). */
export function rowText(row: Row): string {
  switch (row.kind) {
    case 'tool':
      return [
        row.call?.name ?? row.result?.name ?? '',
        row.call === null ? '' : typeof row.call.input === 'string' ? row.call.input : JSON.stringify(row.call.input),
        row.result?.text ?? '',
        row.result?.error?.reason ?? '',
      ].join('\n')
    case 'message':
      return row.event.text
    case 'reasoning':
      return row.event.text ?? ''
    case 'todo':
      return row.event.items.map((item) => item.text).join('\n')
    case 'compaction':
      return row.event.text ?? ''
    case 'end':
      return [row.event.reason ?? '', row.event.finalText ?? ''].join('\n')
    case 'meta':
      return `${row.event.name} ${row.event.detail}`
    case 'error':
      return [row.event.message, row.event.raw ?? ''].join('\n')
    case 'approval':
      return [row.event.toolName ?? '', row.event.detail ?? ''].join('\n')
    default:
      return ''
  }
}

/** A row the "next error" control stops at: a failed tool call, an error, an abnormal end. */
export function isErrorRow(row: Row): boolean {
  if (row.kind === 'error') return true
  if (row.kind === 'tool') return row.result?.isError === true
  if (row.kind === 'end')
    return row.event.reason !== null && row.event.reason !== 'completed' && row.event.reason !== 'success'
  return false
}

/** A row the "next operator message" control stops at (AGT-6). */
export function isOperatorRow(row: Row): boolean {
  return row.kind === 'message' && row.event.origin === 'operator'
}

/** Rows whose text contains `query` (case-insensitive), and the number of occurrences in all of them. */
export function search(rows: readonly Row[], query: string): { indices: number[]; count: number } {
  const needle = query.trim().toLowerCase()
  if (needle === '') return { indices: [], count: 0 }
  const indices: number[] = []
  let count = 0
  rows.forEach((row, index) => {
    const text = rowText(row).toLowerCase()
    let from = text.indexOf(needle)
    if (from < 0) return
    indices.push(index)
    while (from >= 0) {
      count++
      from = text.indexOf(needle, from + needle.length)
    }
  })
  return { indices, count }
}

/** The next index after `from` in a sorted list of indices, wrapping to the first. */
export function nextIndex(indices: readonly number[], from: number): number | null {
  if (indices.length === 0) return null
  return indices.find((index) => index > from) ?? (indices[0] as number)
}
