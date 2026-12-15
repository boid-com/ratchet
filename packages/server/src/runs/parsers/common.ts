/**
 * What every transcript parser shares: the parse context, the event emitter that fills in the fields
 * every event has, and small text helpers.
 *
 * Parsers are pure (ARCHITECTURE §6): bytes in, events and a resumable cursor out. They never throw on
 * malformed input; an unparseable span becomes an `error` event carrying the raw text.
 */

import { type AgentEvent, EVENT_TEXT_LIMIT, eventId, type RunRole, type SourceKind } from '@ratchet-ui/shared'
import { redactRecordWith } from '../../redact.ts'

export interface ParseContext {
  /** The run id the events belong to. */
  run: string
  role: RunRole
  /** Masks secrets in any text the parser emits (lane A's `redact.ts` in the server). */
  mask: (text: string) => string
  /** When following live: the time to stamp on events of sources that carry none. */
  observedAt: string | null
}

export interface ParseOptions {
  /** The source will not grow any more: consume a trailing partial unit and close what is open. */
  final?: boolean
}

export interface ParseResult<C> {
  events: AgentEvent[]
  cursor: C
}

/** Fields the emitter fills in. */
type BaseKey = 'id' | 'run' | 'source' | 'seq' | 'part' | 'ts' | 'tsObserved' | 'cut'
/** The body of one event: everything but the fields the emitter fills in. */
export type EventBody = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, BaseKey | 'turn' | 'step' | 'parentCallId' | 'truncated'>
    : never
  : never

export interface EventPlace {
  ts?: string | null
  turn?: number | null
  step?: number | null
  parentCallId?: string | null
  truncated?: boolean
  /** Characters left out of the event's text (see `clip`). */
  cut?: number
}

/** Collects events for one parse call, numbering the parts of each source record. */
export class Emitter {
  readonly events: AgentEvent[] = []
  private readonly source: SourceKind
  private readonly ctx: ParseContext
  private seq = 0
  private part = 0

  constructor(source: SourceKind, ctx: ParseContext) {
    this.source = source
    this.ctx = ctx
  }

  /** Start the events of the source record at position `seq`. */
  record(seq: number): void {
    this.seq = seq
    this.part = 0
  }

  emit(body: EventBody, place: EventPlace = {}): void {
    const ts = place.ts ?? null
    const event = {
      id: eventId(this.source, this.ctx.run, this.seq, this.part),
      run: this.ctx.run,
      source: this.source,
      seq: this.seq,
      part: this.part,
      ts,
      tsObserved: ts === null ? this.ctx.observedAt : null,
      turn: place.turn ?? null,
      step: place.step ?? null,
      parentCallId: place.parentCallId ?? null,
      truncated: place.truncated ?? false,
      cut: place.cut ?? 0,
      ...body,
    } as AgentEvent
    this.events.push(event)
    this.part += 1
  }

  /** An unparseable span: say what went wrong and keep the (masked, clipped) raw text. */
  error(message: string, raw: string | null, place: EventPlace = {}): void {
    const clipped = raw === null ? null : clip(this.ctx.mask(raw), RAW_LIMIT)
    this.emit({ kind: 'error', message, raw: clipped?.text ?? null }, { ...place, cut: clipped?.cut ?? 0 })
  }
}

/** Longest raw span an error event keeps. */
export const RAW_LIMIT = 4096

/** Cut a text to `limit` characters; `cut` is how many were left out. */
export function clip(text: string, limit = EVENT_TEXT_LIMIT): { text: string; cut: number } {
  return text.length <= limit ? { text, cut: 0 } : { text: text.slice(0, limit), cut: text.length - limit }
}

/** Mask, then clip: the event fields for one text. */
export function maskedText(ctx: ParseContext, text: string): { text: string; cut: number; chars: number } {
  const masked = ctx.mask(text)
  return { ...clip(masked), chars: masked.length }
}

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
/**
 * A terminal's control sequences: CSI (colours, bold, cursor: ESC [ parameters intermediates final) and OSC
 * (a title, a link: ESC ] … ended by BEL or ESC \\).
 */
const TERMINAL_CODES = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g')

/** What a terminal would show of a command's output: its text without colour and other control codes. */
export function plainText(text: string): string {
  return text.includes(ESC) ? text.replace(TERMINAL_CODES, '') : text
}

/** A tool's output as a terminal shows it, masked and clipped (a command colours its output on a terminal). */
export function outputText(ctx: ParseContext, text: string): { text: string; cut: number; chars: number } {
  return maskedText(ctx, plainText(text))
}

/**
 * Mask a JSON value (tool arguments): a field whose name says it holds a secret (`password`, `headers`'
 * `X-Api-Key`, `env`) loses every string in it, the argument after `--api-key` is blanked, and every other
 * string goes through the mask.
 */
export function maskValue(ctx: ParseContext, value: unknown): unknown {
  return redactRecordWith(value, ctx.mask)
}

/** Longest one-line summary of a tool call. */
export const SUMMARY_LIMIT = 220

/** Collapse whitespace and cut to one display line. */
export function oneLine(text: string, limit = SUMMARY_LIMIT): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

const SUMMARY_KEYS = ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'job_id', 'description']

/**
 * The input of a tool call as the one thing worth showing: a command, a path, a pattern, or the JSON
 * (mirrors `inputSummary` in Ratchet's `watch.mjs`).
 */
export function inputSummary(input: unknown): string {
  if (input === null || typeof input !== 'object') return oneLine(String(input ?? ''))
  const record = input as Record<string, unknown>
  for (const key of SUMMARY_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return oneLine(value)
  }
  return oneLine(JSON.stringify(input))
}

/** Parse tool arguments that a runtime gives as a JSON string; keep the raw text when they are not JSON. */
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** An ISO time from epoch milliseconds or an ISO string; null otherwise. */
export function isoTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? null : new Date(ms).toISOString()
  }
  return null
}

/** The text of a content array: `text` blocks joined, other blocks named (`[image]`). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.type === 'string') parts.push(`[${block.type}]`)
  }
  return parts.join('\n')
}

/** Close outstanding calls at a turn or stream boundary. A lost result is
 * distinct from a successful tool call with an empty response. */
export function closeOpenCalls(state: { open: Record<string, string> }, out: Emitter, place: EventPlace): void {
  for (const [callId, name] of Object.entries(state.open)) {
    out.emit(
      {
        kind: 'tool.result',
        callId,
        name,
        isError: false,
        text: '',
        error: null,
        exitCode: null,
        durationMs: null,
        lost: true,
        candidates: [],
      },
      place,
    )
  }
  state.open = {}
}
