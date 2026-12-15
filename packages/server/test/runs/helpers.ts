import type { AgentEvent, RunRole } from '@ratchet-ui/shared'
import { type Cursor, type FileSourceKind, PARSERS, type ParseContext } from '../../src/runs/parsers/index.ts'

export function context(role: RunRole = 'worker', mask: (text: string) => string = (text) => text): ParseContext {
  return { run: 'R', role, mask, observedAt: null }
}

/** Parse the whole source at once, as for a finished run. */
export function parseWhole(
  kind: FileSourceKind,
  bytes: Uint8Array,
  ctx = context(),
): { events: AgentEvent[]; cursor: Cursor } {
  const parser = PARSERS[kind] as unknown as {
    initial(): Cursor
    parse(b: Uint8Array, c: Cursor, x: ParseContext, o?: { final?: boolean }): { events: AgentEvent[]; cursor: Cursor }
  }
  return parser.parse(bytes, parser.initial(), ctx, { final: true })
}

/**
 * Parse the source as a follower sees it grow: `sizes` gives how many new bytes arrive each time. After
 * each call the cursor goes through JSON, as it would when kept between server runs. The source is
 * final at the end.
 */
export function parseInChunks(kind: FileSourceKind, bytes: Uint8Array, sizes: number[], ctx = context()): AgentEvent[] {
  const parser = PARSERS[kind] as unknown as {
    initial(): Cursor
    parse(b: Uint8Array, c: Cursor, x: ParseContext, o?: { final?: boolean }): { events: AgentEvent[]; cursor: Cursor }
  }
  const events: AgentEvent[] = []
  let cursor = parser.initial()
  let end = 0
  let i = 0
  while (end < bytes.length) {
    end = Math.min(bytes.length, end + (sizes[i++ % sizes.length] as number))
    const result = parser.parse(bytes.subarray(cursor.offset, end), cursor, ctx)
    events.push(...result.events)
    cursor = JSON.parse(JSON.stringify(result.cursor)) as Cursor
  }
  events.push(...parser.parse(bytes.subarray(cursor.offset), cursor, ctx, { final: true }).events)
  return events
}

/** A small deterministic random source (mulberry32), so a failing case can be replayed. */
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
