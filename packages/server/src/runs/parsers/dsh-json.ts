/**
 * `dsh --json` (Ratchet's `worker.out`) → events. A lossy projection of the session log: no input
 * messages, no times, strings cut at 8 KiB (research 03 §2.2). It announces the session (line 0) and is
 * the fallback when the session log is missing (ruling 15).
 *
 * Calls still open at a new step, the end of a turn or the end of the run are closed as lost, as
 * Ratchet's own parser does: the stream can lose a result (an over-long line loses its `callId`).
 */
import {
  closeOpenCalls,
  Emitter,
  type EventPlace,
  inputSummary,
  isRecord,
  maskedText,
  maskValue,
  num,
  oneLine,
  outputText,
  type ParseContext,
  type ParseOptions,
  type ParseResult,
  str,
} from './common.ts'
import { splitLines } from './lines.ts'

export interface DshJsonCursor {
  offset: number
  seq: number
  open: Record<string, string>
  turn: number | null
  step: number | null
  ended: boolean
}

export function initialDshJsonCursor(): DshJsonCursor {
  return { offset: 0, seq: 0, open: {}, turn: null, step: null, ended: false }
}

/** The line Ratchet writes when it capped a run's output (`limits.maxOutputBytes`). */
const CAPPED_LINE = /^\[ratchet: output truncated, (\d+) bytes omitted\]$/

export function parseDshJson(
  bytes: Uint8Array,
  cursor: DshJsonCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<DshJsonCursor> {
  const state: DshJsonCursor = { ...cursor, open: { ...cursor.open } }
  const out = new Emitter('dsh-json', ctx)
  const { lines, consumed } = splitLines(bytes, options.final === true)
  for (const line of lines) {
    out.record(state.seq++)
    if (line.text.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line.text)
    } catch {
      const capped = CAPPED_LINE.exec(line.text.trim())
      if (capped) out.emit({ kind: 'meta', name: 'output-capped', detail: `${capped[1]} bytes omitted by Ratchet` })
      else out.error('not a JSON line', line.text)
      continue
    }
    try {
      handle(record, state, ctx, out)
    } catch (error) {
      out.error(`unreadable record: ${(error as Error).message}`, line.text)
    }
  }
  if (options.final && !state.ended) {
    // The stream stopped without a `final` line: the run was killed or crashed.
    out.record(state.seq++)
    closeOpenCalls(state, out, {})
    out.emit({ kind: 'run.end', reason: null, finalText: null, exitCode: null })
    state.ended = true
  }
  state.offset = cursor.offset + consumed
  return { events: out.events, cursor: state }
}

function handle(record: unknown, state: DshJsonCursor, ctx: ParseContext, out: Emitter): void {
  if (!isRecord(record) || typeof record.type !== 'string') {
    out.error('a record without a type', JSON.stringify(record))
    return
  }
  const truncated = record.truncated === true
  const place = (): EventPlace => ({ turn: state.turn, step: state.step, truncated })
  switch (record.type) {
    case 'session':
      out.emit({
        kind: 'run.start',
        model: null,
        provider: null,
        effort: null,
        sandbox: null,
        approval: null,
        cwd: str(record.cwd),
        sessionId: str(record.sessionId),
        version: null,
      })
      return
    case 'status':
      status(record, state, out)
      return
    case 'thinking': {
      const text = maskedText(ctx, str(record.text) ?? '')
      out.emit({ kind: 'reasoning', text: text.text, hidden: false }, { ...place(), cut: text.cut })
      return
    }
    case 'text': {
      const text = maskedText(ctx, str(record.text) ?? '')
      out.emit(
        {
          kind: 'message',
          role: 'assistant',
          origin: 'model',
          sourceKind: null,
          fixed: null,
          text: text.text,
          chars: text.chars,
        },
        { ...place(), cut: text.cut },
      )
      return
    }
    case 'tool_call': {
      const callId = str(record.callId)
      const name = str(record.tool) ?? str(record.name) ?? ''
      const input = maskValue(ctx, record.input ?? null)
      if (callId !== null) state.open[callId] = name
      out.emit({ kind: 'tool.call', callId, name, input, summary: inputSummary(input) }, place())
      return
    }
    case 'tool_result': {
      let callId = str(record.callId)
      const openIds = Object.keys(state.open)
      // A result whose line was cut lost its call id; with exactly one call open it can only be that one.
      if (callId === null && openIds.length === 1) callId = openIds[0] as string
      const name = callId !== null ? (state.open[callId] ?? null) : null
      if (callId !== null) delete state.open[callId]
      const error = isRecord(record.error)
        ? { name: str(record.error.name), code: str(record.error.code), reason: str(record.error.reason) }
        : null
      const text = outputText(ctx, str(record.result) ?? error?.reason ?? '')
      out.emit(
        {
          kind: 'tool.result',
          callId,
          name,
          isError: record.status === 'error',
          text: text.text,
          error,
          exitCode: null,
          durationMs: null,
          lost: false,
          candidates: [],
        },
        { ...place(), cut: text.cut },
      )
      return
    }
    case 'final': {
      closeOpenCalls(state, out, place())
      const reason = isRecord(record.reason) ? str(record.reason.kind) : null
      const text = maskedText(ctx, str(record.text) ?? '')
      state.ended = true
      out.emit({ kind: 'run.end', reason, finalText: text.text, exitCode: null }, { ...place(), cut: text.cut })
      return
    }
    case 'error':
      out.emit({ kind: 'error', message: ctx.mask(str(record.message) ?? 'error'), raw: null }, place())
      return
    default:
      out.emit({ kind: 'meta', name: record.type, detail: ctx.mask(oneLine(JSON.stringify(record), 300)) }, place())
  }
}

function status(record: Record<string, unknown>, state: DshJsonCursor, out: Emitter): void {
  const turn = num(record.turn)
  const step = num(record.step)
  switch (record.phase) {
    case 'turn_start':
      closeOpenCalls(state, out, { turn: state.turn, step: state.step })
      state.turn = turn
      state.step = null
      out.emit({ kind: 'phase', name: 'turn.start', reason: null }, { turn })
      return
    case 'step_start':
      closeOpenCalls(state, out, { turn: state.turn, step: state.step })
      state.turn = turn ?? state.turn
      state.step = step
      out.emit({ kind: 'phase', name: 'step.start', reason: null }, { turn: state.turn, step })
      return
    case 'step_end': {
      out.emit(
        { kind: 'phase', name: 'step.end', reason: null },
        { turn: turn ?? state.turn, step: step ?? state.step },
      )
      if (isRecord(record.usage)) {
        const usage = record.usage
        out.emit(
          {
            kind: 'usage',
            scope: 'step',
            inputTokens: num(usage.inputTokens),
            cacheReadTokens: num(usage.cacheReadTokens),
            cacheWriteTokens: num(usage.cacheWriteTokens),
            outputTokens: num(usage.outputTokens),
            totalTokens: num(usage.totalTokens),
            usd: null,
            model: null,
          },
          { turn: turn ?? state.turn, step: step ?? state.step },
        )
      }
      return
    }
    case 'turn_end': {
      closeOpenCalls(state, out, { turn: state.turn, step: state.step })
      const reason = isRecord(record.reason) ? str(record.reason.kind) : null
      state.step = null
      out.emit({ kind: 'phase', name: 'turn.end', reason }, { turn: turn ?? state.turn })
      return
    }
    default:
      out.emit(
        { kind: 'meta', name: 'status', detail: String(record.phase ?? '') },
        { turn: state.turn, step: state.step },
      )
  }
}
