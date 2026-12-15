/**
 * Reads the journal events the timeline needs (branch moves and full-suite results) through the
 * read-only file layer, incrementally: it remembers its byte offset in `journal.jsonl`, consumes whole
 * lines only, and starts over from the rotated files when the current file shrank (rotation).
 */
import { join } from 'node:path'
import type { ReadonlyFiles } from '../module.ts'
import type { TimelineEvent } from './timeline.ts'

/** The event types the timeline reads. */
export const HOP_TYPES: ReadonlySet<string> = new Set([
  'integrate.result',
  'integration.accepted',
  'sync.result',
  'batch.result',
  'testfix.applied',
])

const ROTATED = /^journal\.(\d+)\.jsonl$/

function parseLines(text: string, into: Map<number, TimelineEvent>): void {
  for (const line of text.split('\n')) {
    if (!line.includes('.result') && !line.includes('testfix.applied') && !line.includes('integration.accepted')) {
      continue // cheap filter before parsing
    }
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue // a malformed line is skipped, never fatal
    }
    if (value === null || typeof value !== 'object') continue
    const event = value as Record<string, unknown>
    if (typeof event.type !== 'string' || !HOP_TYPES.has(event.type)) continue
    if (typeof event.seq !== 'number' || !Number.isInteger(event.seq) || typeof event.ts !== 'string') continue
    into.set(event.seq, event as TimelineEvent)
  }
}

export interface HopReader {
  /** Read what was appended since the last call. Resolves true when new hop or suite events arrived. */
  refresh(): Promise<boolean>
  /** Every hop and suite event read so far, by `seq`. */
  events(): TimelineEvent[]
}

export function createHopReader(files: ReadonlyFiles, stateDir: string): HopReader {
  const dir = join(stateDir, 'journal')
  const current = join(dir, 'journal.jsonl')
  const events = new Map<number, TimelineEvent>()
  let offset = 0
  let started = false

  async function readRotated(): Promise<void> {
    const names = (await files.list(dir)) ?? []
    const rotated = names
      .map((name) => ROTATED.exec(name))
      .filter((m): m is RegExpExecArray => m !== null)
      .sort((a, b) => Number(b[1]) - Number(a[1])) // journal.<highest>.jsonl is the oldest
    for (const match of rotated) {
      const text = await files.readText(join(dir, match[0]))
      if (text !== null) parseLines(text, events)
    }
  }

  return {
    async refresh() {
      const before = events.size
      const stat = await files.stat(current)
      if (!started || (stat !== null && stat.size < offset)) {
        started = true
        offset = 0
        await readRotated()
      }
      if (stat === null || stat.size === offset) return events.size !== before
      const bytes = await files.readRange(current, offset, stat.size)
      if (bytes === null) return events.size !== before
      const end = bytes.lastIndexOf(0x0a)
      if (end === -1) return events.size !== before // no complete line yet
      parseLines(bytes.subarray(0, end).toString('utf8'), events)
      offset += end + 1
      return events.size !== before
    },
    events: () => [...events.values()].sort((a, b) => a.seq - b.seq),
  }
}
