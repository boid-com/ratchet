/**
 * Transcripts of runs: the primary source of a run parsed into events, kept for a few recently opened
 * runs and extended in place as the source grows (ARCHITECTURE §6). Pages are cut between source
 * records, so a page never splits the events of one record.
 */
import type { AgentEvent, AgentRun, RunEventsPage, RunSource } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../module.ts'
import { type Delivered, deliveredGuidance, type GuidanceInbox, placeGuidance, shownInline } from './guidance.ts'
import { type Cursor, type FileSourceKind, PARSERS, type ParseContext, type SourceParser } from './parsers/index.ts'

export interface TranscriptOptions {
  /** Text kept across all cached transcripts, in characters, before the least recently opened are dropped (an
   *  own cache). */
  maxText?: number
  /** A cache shared with other stores (every project of a server), and this store's part of its keys. */
  shared?: { cache: TranscriptCache; scope: string }
  now?: () => Date
  /** Ratchet's record of the guidance a run was given (a worker's `steer.jsonl`), when it has one. */
  guidanceFile?: (run: AgentRun) => string | null
  /** The inbox of a running worker (its receipts say at once what `steer.jsonl` says when the run ends). */
  guidanceInbox?: (run: AgentRun) => Promise<GuidanceInbox | null>
}

interface Transcript {
  path: string
  kind: FileSourceKind
  cursor: Cursor
  events: AgentEvent[]
  final: boolean
  /** Bytes of the file seen so far; the cursor may stop short of it at an incomplete record or frame. */
  size: number
  /** Signature of the file when it was last read, to notice a rewrite. */
  ino: number
  mtimeMs: number
  /**
   * The guidance record and the inbox as last read (its time and how many messages were told then), the
   * messages the events show (inline or placed), and
   * those delivered after a tool call whose result has not been read yet.
   */
  guidance: { size: number; mtimeMs: number; inboxStamp: string; ids: Set<string>; waiting: Map<string, Delivered> }
  /** About what the events hold in memory: their text, in characters (`textOf`). */
  text: number
}

/** Roughly what an event holds: the length of its strings, and a little for every other field. */
function textOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value === null || typeof value !== 'object') return 8
  let total = 16
  for (const item of Array.isArray(value) ? value : Object.values(value)) total += 8 + textOf(item)
  return total
}

/**
 * Text kept in memory across the cached transcripts of every project of a server, in characters, before the
 * least recently opened are dropped. Events differ too much in size for a count to bound memory (a worker's
 * brief, tool list and skill notes are one event each, again in every session); their text does. Measured on
 * the real platformer run with all 600 of its transcripts opened one after another (lane A, FU2): with the
 * old cap, 100,000 events a project, the server went from 124 to 427 MB and on (222 MB of strings in 39,793
 * events); with this one it levels off near 200 MB, the cache holding about 70 MB. A transcript dropped is
 * parsed again when it is next opened.
 */
export const DEFAULT_MAX_TEXT = 32 * 1024 * 1024
export const DEFAULT_PAGE = 200
export const MAX_PAGE = 2000

/** Transcripts kept in memory, by key; the least recently opened first in iteration order. */
export class TranscriptCache {
  readonly maxText: number
  readonly entries = new Map<string, Transcript>()

  constructor(maxText = DEFAULT_MAX_TEXT) {
    this.maxText = maxText
  }

  /** Drop the least recently opened until the text kept is within the cap (the latest always stays). */
  evict(): void {
    let total = 0
    for (const transcript of this.entries.values()) total += transcript.text
    for (const [key, transcript] of this.entries) {
      if (total <= this.maxText || this.entries.size <= 1) break
      total -= transcript.text
      this.entries.delete(key)
    }
  }
}

export class TranscriptStore {
  private readonly files: ReadonlyFiles
  private readonly mask: (text: string) => string
  private readonly now: () => Date
  private readonly guidanceFile: (run: AgentRun) => string | null
  private readonly guidanceInbox: (run: AgentRun) => Promise<GuidanceInbox | null>
  /** Inboxes found, by run (a try's inbox does not move while it runs). */
  private readonly inboxes = new Map<string, GuidanceInbox>()
  private readonly cache: TranscriptCache
  /** This store's part of the cache's keys (a project's id when the cache is shared). */
  private readonly scope: string
  /** The read in progress for each run: reads of one run take turns, so no bytes are parsed twice. */
  private readonly reading = new Map<string, Promise<Transcript | null>>()

  constructor(files: ReadonlyFiles, mask: (text: string) => string, options: TranscriptOptions = {}) {
    this.files = files
    this.mask = mask
    this.cache = options.shared?.cache ?? new TranscriptCache(options.maxText)
    this.scope = options.shared?.scope ?? ''
    this.now = options.now ?? (() => new Date())
    this.guidanceFile = options.guidanceFile ?? (() => null)
    this.guidanceInbox = options.guidanceInbox ?? (async () => null)
  }

  private key(runId: string): string {
    return `${this.scope}\u0000${runId}`
  }

  /** Every event of the run's primary source as it stands now. */
  async events(run: AgentRun): Promise<AgentEvent[]> {
    const source = primarySource(run)
    if (source === null) return []
    const transcript = await this.update(run, source)
    return transcript?.events ?? []
  }

  /**
   * Bring the run's transcript up to date with its primary source. Calls for one run take turns: a call
   * made while another reads waits for it, then reads only what was added since.
   */
  update(run: AgentRun, source = primarySource(run)): Promise<Transcript | null> {
    const before = this.reading.get(run.id) ?? Promise.resolve(null)
    const next = before.catch(() => null).then(() => this.read(run, source))
    this.reading.set(run.id, next)
    const settle = () => {
      if (this.reading.get(run.id) === next) this.reading.delete(run.id)
    }
    next.then(settle, settle)
    return next
  }

  private async read(run: AgentRun, source: RunSource | null): Promise<Transcript | null> {
    if (source === null || source.kind === 'console') return null
    const kind = source.kind
    const stat = await this.files.stat(source.path)
    if (stat === null) return this.cache.entries.get(this.key(run.id)) ?? null
    let transcript = this.cache.entries.get(this.key(run.id))
    // A source read to its end that changes again was rewritten (a repeated review overwrites its capture).
    const rewritten =
      transcript !== undefined &&
      (transcript.path !== source.path ||
        transcript.ino !== stat.ino ||
        stat.size < transcript.size ||
        (transcript.final && stat.mtimeMs !== transcript.mtimeMs))
    if (transcript === undefined || rewritten) {
      const parser = PARSERS[kind] as unknown as SourceParser<Cursor>
      transcript = {
        path: source.path,
        kind,
        cursor: parser.initial(),
        events: [],
        final: false,
        size: 0,
        ino: stat.ino,
        mtimeMs: 0,
        guidance: { size: -1, mtimeMs: 0, inboxStamp: '', ids: new Set(), waiting: new Map() },
        text: 0,
      }
    }
    this.cache.entries.delete(this.key(run.id))
    this.cache.entries.set(this.key(run.id), transcript)
    const finished = run.status !== 'running'
    if (stat.size > transcript.size || (finished && !transcript.final)) {
      // From the cursor, so a record or frame held back incomplete is read again whole.
      const bytes = await this.files.readRange(source.path, transcript.cursor.offset, stat.size)
      const parser = PARSERS[kind] as unknown as SourceParser<Cursor>
      const context: ParseContext = {
        run: run.id,
        role: run.role,
        mask: this.mask,
        // Lines without their own time are stamped when first seen, except a backlog read at first opening:
        // when that was written is not known.
        observedAt: finished || transcript.size === 0 ? null : this.now().toISOString(),
      }
      // A finished run's source is final once it is read to its end: an incomplete tail is then an error.
      const from = transcript.cursor.offset
      const final = finished && bytes !== null && from + bytes.length >= stat.size
      const result = parser.parse(new Uint8Array(bytes ?? []), transcript.cursor, context, { final })
      transcript.cursor = result.cursor
      transcript.events.push(...result.events)
      for (const event of result.events) transcript.text += textOf(event)
      transcript.final = final
      transcript.size = from + (bytes?.length ?? 0)
      transcript.ino = stat.ino
      transcript.mtimeMs = stat.mtimeMs
    }
    await this.mergeGuidance(run, transcript)
    this.cache.evict()
    return transcript
  }

  /**
   * The state of the running worker's inbox, for a follower to notice a delivery before the stream grows;
   * empty when the run has no inbox to watch.
   */
  async guidanceStamp(run: AgentRun): Promise<string> {
    const inbox = await this.inbox(run)
    return inbox === null ? '' : this.inboxStamp(inbox, told(inbox))
  }

  /** The inbox's time and how many messages Ratchet had sent then: either changing means something to read. */
  private async inboxStamp(inbox: GuidanceInbox, told: ReadonlySet<string>): Promise<string> {
    const stat = await this.files.stat(inbox.dir).catch(() => null)
    return stat === null ? '' : `${stat.mtimeMs}:${told.size}`
  }

  /** A running Claude worker's inbox: Claude Code's stream never shows what its hook gave the agent. */
  private async inbox(run: AgentRun): Promise<GuidanceInbox | null> {
    if (run.status !== 'running' || primarySource(run)?.kind !== 'claude-stream') {
      // Its run has ended: `steer.jsonl` says the rest, and the inbox is no longer kept.
      this.inboxes.delete(run.id)
      return null
    }
    const known = this.inboxes.get(run.id)
    if (known !== undefined) return known
    const found = await this.guidanceInbox(run).catch(() => null)
    if (found !== null) this.inboxes.set(run.id, found)
    return found
  }

  /** Place the messages Ratchet records as delivered that the source does not show (AGT-6). */
  private async mergeGuidance(run: AgentRun, transcript: Transcript): Promise<void> {
    const seen = transcript.guidance
    const fresh: Delivered[] = []
    const path = this.guidanceFile(run)
    const stat = path === null ? null : await this.files.stat(path)
    if (path !== null && stat !== null && (stat.size !== seen.size || stat.mtimeMs !== seen.mtimeMs)) {
      seen.size = stat.size
      seen.mtimeMs = stat.mtimeMs
      fresh.push(...deliveredGuidance((await this.files.readText(path)) ?? ''))
    }
    const inbox = await this.inbox(run)
    if (inbox !== null) {
      const sent = told(inbox)
      const stamp = await this.inboxStamp(inbox, sent)
      if (stamp !== '' && stamp !== seen.inboxStamp) {
        seen.inboxStamp = stamp
        fresh.push(...(await inbox.read(sent).catch(() => [])))
      }
    }
    for (const message of fresh) if (!seen.ids.has(message.id)) seen.waiting.set(message.id, message)
    let placed = false
    for (const message of [...seen.waiting.values()]) {
      const inline = shownInline(transcript.events, message.id)
      const shown =
        inline || placeGuidance(transcript.events, run.id, transcript.kind, message, this.mask, transcript.final)
      if (!shown) continue
      placed ||= !inline
      seen.waiting.delete(message.id)
      seen.ids.add(message.id)
    }
    if (placed) transcript.text = transcript.events.reduce((total, event) => total + textOf(event), 0)
  }

  /** Forget a run's transcript (its source was replaced). */
  forget(runId: string): void {
    this.cache.entries.delete(this.key(runId))
    this.inboxes.delete(runId)
  }
}

export function primarySource(run: AgentRun): RunSource | null {
  return run.sources.find((source) => source.primary) ?? null
}

export interface PageRequest {
  after?: number
  before?: number
  limit?: number
}

/**
 * One page of events. `after`: the first `limit` events after that `seq`; `before`: the last `limit`
 * before it; neither: the last `limit`. A page is widened to whole source records.
 */
export function page(
  events: AgentEvent[],
  request: PageRequest,
): { events: AgentEvent[]; more: RunEventsPage['more'] } {
  const limit = Math.max(1, Math.min(MAX_PAGE, request.limit ?? DEFAULT_PAGE))
  let start: number
  let end: number
  if (request.after !== undefined) {
    const after = request.after
    start = firstIndex(events, (event) => event.seq > after)
    end = Math.min(events.length, start + limit)
    while (
      end < events.length &&
      end > start &&
      (events[end] as AgentEvent).seq === (events[end - 1] as AgentEvent).seq
    )
      end++
  } else {
    const before = request.before
    end = before === undefined ? events.length : firstIndex(events, (event) => event.seq >= before)
    start = Math.max(0, end - limit)
    while (start > 0 && start < end && (events[start - 1] as AgentEvent).seq === (events[start] as AgentEvent).seq)
      start--
  }
  return { events: events.slice(start, end), more: { before: start > 0, after: end < events.length } }
}

/** The first index whose event passes `test` (events are ordered by `seq`), or the length. */
function firstIndex(events: AgentEvent[], test: (event: AgentEvent) => boolean): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (test(events[middle] as AgentEvent)) high = middle
    else low = middle + 1
  }
  return low
}

const FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens', 'usd'] as const

/**
 * The run's usage, completed from its events where the index had none: per-step figures summed, or the
 * runtime's own run total; tool calls counted from the transcript.
 */
export function withEventUsage(run: AgentRun, events: AgentEvent[]): AgentRun {
  const usage = { ...run.usage }
  const runTotals = events.filter((event) => event.kind === 'usage' && event.scope === 'run')
  const steps = events.filter((event) => event.kind === 'usage' && event.scope === 'step')
  const source = runTotals.length > 0 ? runTotals.slice(-1) : steps
  if (source.length > 0) {
    // A step's total counts the context it re-read; summing totals over steps would count it again and
    // again, so a run's total is only taken from the runtime's own run-level figure.
    const fields = runTotals.length > 0 ? FIELDS : FIELDS.filter((field) => field !== 'totalTokens')
    for (const field of fields) {
      if (usage[field] !== null) continue
      const values = source
        .map((event) => (event.kind === 'usage' ? event[field] : null))
        .filter((value) => value !== null)
      usage[field] = values.length === 0 ? null : values.reduce((a, b) => a + b, 0)
    }
  }
  const calls = events.filter((event) => event.kind === 'tool.call').length
  if (usage.toolCalls === null && calls > 0) usage.toolCalls = calls
  if (usage.toolErrors === null && calls > 0) {
    usage.toolErrors = events.filter((event) => event.kind === 'tool.result' && event.isError).length
  }
  return { ...run, usage }
}

/** What Ratchet sent a worker; nothing when that cannot be read (the transcript is shown regardless). */
function told(inbox: GuidanceInbox): ReadonlySet<string> {
  try {
    return inbox.told()
  } catch {
    return new Set()
  }
}
