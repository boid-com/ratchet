/**
 * Claude Code → events, from either of its two records:
 *
 * - `claude-stream`: `claude -p --output-format stream-json --verbose`, which Ratchet's `claude` runner
 *   captures as `<role>.out` (DESIGN §13.2): `system` (init), `assistant`, `user` (tool results), `result`.
 * - `claude-jsonl`: Claude Code's session file under `~/.claude/projects/<slug>/<session>.jsonl`
 *   (research 03 §2.3): the same `assistant` and `user` records with times, plus bookkeeping records.
 *   Order is line order (timestamps are not monotonic); request blobs and attachments may hold personal
 *   data and are never shown.
 *
 * Claude writes one line per content block; the blocks of one API message share `message.id` and repeat
 * its usage, which is reported once, when the message is over. Thinking text is not kept by Claude Code
 * (only a signature), so reasoning is shown as hidden.
 */
import type { MessageOrigin } from '@ratchet-ui/shared'
import {
  closeOpenCalls,
  contentText,
  Emitter,
  type EventPlace,
  inputSummary,
  isoTime,
  isRecord,
  maskedText,
  maskValue,
  num,
  outputText,
  type ParseContext,
  type ParseOptions,
  type ParseResult,
  str,
} from './common.ts'
import { splitLines } from './lines.ts'

interface PendingUsage {
  messageId: string
  usage: Record<string, unknown>
  model: string | null
  place: EventPlace
}

export interface ClaudeCursor {
  offset: number
  seq: number
  open: Record<string, string>
  pending: PendingUsage | null
  promptSeen: boolean
  ended: boolean
}

export function initialClaudeCursor(): ClaudeCursor {
  return { offset: 0, seq: 0, open: {}, pending: null, promptSeen: false, ended: false }
}

/** Records of the session file with nothing to show (or with data that must not be shown). */
const SILENT_JSONL = new Set([
  'queue-operation',
  'api-request',
  'api-request-shape',
  'api-request-blob',
  'last-prompt',
  'tools-used',
  'atis-latch',
])
const SILENT_STREAM = new Set(['rate_limit_event', 'stream_event'])

/** The fixed first line of guidance delivered by Ratchet's steer hook (CORE-3). */
const GUIDANCE_PREFIX = /^(?:\[[^\]]*\]\s*)?Guidance from the operator/i
/**
 * The words Ratchet delivers guidance with (`inbox.mjs` guidanceText). Through Claude Code's hooks they reach
 * the transcript inside other text: a Stop hook's block reason comes back as "Stop hook feedback: …", a
 * PostToolUse hook's additional context as an attachment.
 */
const GUIDANCE_DELIVERED = /Guidance from the operator \([^)]*\)\./

/** The guidance text inside a hook's record (any string under it), from Ratchet's opening words on. */
function guidanceIn(value: unknown): string | null {
  if (typeof value === 'string') {
    const match = GUIDANCE_DELIVERED.exec(value)
    return match === null ? null : value.slice(match.index)
  }
  const items = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []
  for (const item of items) {
    const found = guidanceIn(item)
    if (found !== null) return found
  }
  return null
}

export function parseClaudeStream(
  bytes: Uint8Array,
  cursor: ClaudeCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<ClaudeCursor> {
  return parseClaude('claude-stream', bytes, cursor, ctx, options)
}

export function parseClaudeJsonl(
  bytes: Uint8Array,
  cursor: ClaudeCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<ClaudeCursor> {
  return parseClaude('claude-jsonl', bytes, cursor, ctx, options)
}

function parseClaude(
  source: 'claude-stream' | 'claude-jsonl',
  bytes: Uint8Array,
  cursor: ClaudeCursor,
  ctx: ParseContext,
  options: ParseOptions,
): ParseResult<ClaudeCursor> {
  const state: ClaudeCursor = { ...cursor, open: { ...cursor.open } }
  const out = new Emitter(source, ctx)
  const { lines, consumed } = splitLines(bytes, options.final === true)
  for (const line of lines) {
    out.record(state.seq++)
    if (line.text.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line.text)
    } catch {
      out.error('not a JSON line', line.text)
      continue
    }
    try {
      handle(source, record, state, ctx, out)
    } catch (error) {
      out.error(`unreadable record: ${(error as Error).message}`, line.text)
    }
  }
  if (options.final && !state.ended) {
    out.record(state.seq++)
    flushUsage(state, out)
    closeOpenCalls(state, out, {})
    out.emit({ kind: 'run.end', reason: null, finalText: null, exitCode: null })
    state.ended = true
  }
  state.offset = cursor.offset + consumed
  return { events: out.events, cursor: state }
}

function handle(
  source: 'claude-stream' | 'claude-jsonl',
  record: unknown,
  state: ClaudeCursor,
  ctx: ParseContext,
  out: Emitter,
): void {
  if (!isRecord(record) || typeof record.type !== 'string') {
    out.error('a record without a type', JSON.stringify(record))
    return
  }
  const place: EventPlace = {
    ts: isoTime(record.timestamp),
    parentCallId: str(record.parent_tool_use_id),
  }
  switch (record.type) {
    case 'assistant':
      assistant(record, state, ctx, out, place)
      return
    case 'user':
      // Not the end of the message: the blocks of one message (each its own record, each with the
      // message's usage) can come on both sides of a tool's result. Its usage is counted once, when the
      // next message starts or the run ends.
      user(record, state, ctx, out, place)
      return
    case 'system':
      if (record.subtype === 'init') {
        out.emit(
          {
            kind: 'run.start',
            model: str(record.model),
            provider: 'anthropic',
            effort: null,
            sandbox: null,
            approval: str(record.permissionMode),
            cwd: str(record.cwd),
            sessionId: str(record.session_id),
            version: str(record.claude_code_version) === null ? null : `claude ${record.claude_code_version}`,
          },
          place,
        )
      } else {
        out.emit({ kind: 'meta', name: `system:${str(record.subtype) ?? '?'}`, detail: '' }, place)
      }
      return
    case 'result':
      flushUsage(state, out)
      result(record, state, ctx, out, place)
      return
    case 'cost-state':
      flushUsage(state, out)
      costState(record, out)
      return
    case 'attachment': {
      // The operator's guidance, given by Ratchet's steer hook as the hook's additional context (AGT-6).
      const guidance = guidanceIn(record.attachment)
      if (guidance !== null) {
        const text = maskedText(ctx, guidance)
        out.emit(
          {
            kind: 'message',
            role: 'user',
            origin: 'operator',
            sourceKind: 'operator-guidance',
            fixed: null,
            text: text.text,
            chars: text.chars,
          },
          { ...place, cut: text.cut },
        )
        return
      }
      // Other attachments carry harness context (and the account's organisation); only their kind is shown.
      const kind = isRecord(record.attachment) ? str(record.attachment.type) : null
      out.emit({ kind: 'meta', name: 'attachment', detail: kind ?? '' }, place)
      return
    }
    case 'summary':
      out.emit(
        {
          kind: 'compaction',
          phase: 'summary',
          text: ctx.mask(str(record.summary) ?? ''),
          prunedSeqs: [],
          prunedTokens: null,
        },
        place,
      )
      return
    default: {
      const silent = source === 'claude-jsonl' ? SILENT_JSONL : SILENT_STREAM
      if (silent.has(record.type)) return
      out.emit({ kind: 'meta', name: record.type, detail: '' }, place)
    }
  }
}

function assistant(
  record: Record<string, unknown>,
  state: ClaudeCursor,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  const message = isRecord(record.message) ? record.message : {}
  const messageId = str(message.id)
  if (state.pending !== null && state.pending.messageId !== messageId) flushUsage(state, out)
  const content = Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text') {
      const text = maskedText(ctx, str(block.text) ?? '')
      if (text.chars === 0) continue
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
        { ...place, cut: text.cut },
      )
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      const raw = str(block.thinking) ?? ''
      const text = raw === '' ? null : maskedText(ctx, raw)
      out.emit(
        { kind: 'reasoning', text: text?.text ?? null, hidden: text === null },
        { ...place, cut: text?.cut ?? 0 },
      )
    } else if (block.type === 'tool_use') {
      const callId = str(block.id)
      const name = str(block.name) ?? ''
      const input = maskValue(ctx, block.input ?? null)
      if (callId !== null) state.open[callId] = name
      out.emit({ kind: 'tool.call', callId, name, input, summary: inputSummary(input) }, place)
    }
  }
  if (messageId !== null && isRecord(message.usage)) {
    state.pending = { messageId, usage: message.usage, model: str(message.model), place }
  }
}

function user(
  record: Record<string, unknown>,
  state: ClaudeCursor,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  const message = isRecord(record.message) ? record.message : {}
  const content = message.content
  if (typeof content === 'string' || (Array.isArray(content) && !content.some(isToolResult))) {
    const raw = contentText(content)
    let origin: MessageOrigin = 'harness'
    let fixed: 'brief' | 'prompt' | null = null
    if (!state.promptSeen && ctx.role !== 'console') {
      origin = 'brief'
      fixed = ctx.role === 'worker' ? 'brief' : 'prompt'
      state.promptSeen = true
    } else if (ctx.role === 'console' || GUIDANCE_PREFIX.test(raw) || GUIDANCE_DELIVERED.test(raw)) {
      origin = 'operator'
    }
    const text = maskedText(ctx, raw)
    out.emit(
      {
        kind: 'message',
        role: 'user',
        origin,
        sourceKind: str(record.promptSource),
        fixed,
        text: text.text,
        chars: text.chars,
      },
      { ...place, cut: text.cut },
    )
    return
  }
  for (const block of Array.isArray(content) ? content : []) {
    if (!isToolResult(block)) continue
    const callId = str(block.tool_use_id)
    const name = callId !== null ? (state.open[callId] ?? null) : null
    if (callId !== null) delete state.open[callId]
    const text = outputText(ctx, contentText(block.content))
    out.emit(
      {
        kind: 'tool.result',
        callId,
        name,
        isError: block.is_error === true,
        text: text.text,
        error: null,
        exitCode: null,
        durationMs: null,
        lost: false,
        candidates: [],
      },
      { ...place, cut: text.cut },
    )
  }
}

function isToolResult(block: unknown): block is Record<string, unknown> {
  return isRecord(block) && block.type === 'tool_result'
}

function result(
  record: Record<string, unknown>,
  state: ClaudeCursor,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  closeOpenCalls(state, out, place)
  const usage = isRecord(record.usage) ? record.usage : {}
  out.emit({ kind: 'usage', scope: 'run', ...claudeUsage(usage), usd: num(record.total_cost_usd), model: null }, place)
  const text = maskedText(ctx, str(record.result) ?? '')
  out.emit(
    {
      kind: 'run.end',
      reason: str(record.subtype) ?? (record.is_error === true ? 'error' : null),
      finalText: text.text,
      exitCode: null,
    },
    { ...place, cut: text.cut },
  )
  state.ended = true
}

function costState(record: Record<string, unknown>, out: Emitter): void {
  const models = isRecord(record.modelUsage) ? Object.values(record.modelUsage).filter(isRecord) : []
  const sum = (key: string): number | null => {
    const values = models.map((model) => num(model[key])).filter((value) => value !== null)
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0)
  }
  const input = sum('inputTokens')
  const cacheRead = sum('cacheReadInputTokens')
  const cacheWrite = sum('cacheCreationInputTokens')
  const output = sum('outputTokens')
  const parts = [input, cacheRead, cacheWrite, output].filter((value) => value !== null)
  out.emit({
    kind: 'usage',
    scope: 'run',
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    totalTokens: parts.length === 0 ? null : parts.reduce((a, b) => a + b, 0),
    usd: num(record.totalCostUSD),
    model: models.length === 1 && isRecord(record.modelUsage) ? (Object.keys(record.modelUsage)[0] ?? null) : null,
  })
}

/** Claude's usage block: `input_tokens` is already uncached input. */
function claudeUsage(usage: Record<string, unknown>) {
  const inputTokens = num(usage.input_tokens)
  const cacheReadTokens = num(usage.cache_read_input_tokens)
  const cacheWriteTokens = num(usage.cache_creation_input_tokens)
  const outputTokens = num(usage.output_tokens)
  const parts = [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens].filter((value) => value !== null)
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens: parts.length === 0 ? null : parts.reduce((a, b) => a + b, 0),
  }
}

function flushUsage(state: ClaudeCursor, out: Emitter): void {
  if (state.pending === null) return
  const { usage, model, place } = state.pending
  state.pending = null
  out.emit({ kind: 'usage', scope: 'step', ...claudeUsage(usage), usd: null, model }, place)
}
