/**
 * DSH session log (`session.v4.jsonl.zstd`) → events. The complete, timed record of a DSH run, and the
 * display source for DSH workers (ruling 15). Format: research 03 §2.1 and the onboarding corrections.
 *
 * `seq` is the line index in the decoded log: the header is 0, DSH event `seq` n is line n + 1 (the logs
 * are dense; all 148 on this host checked).
 */
import type { MessageOrigin } from '@ratchet-ui/shared'
import {
  contentText,
  Emitter,
  type EventPlace,
  inputSummary,
  isoTime,
  isRecord,
  maskedText,
  maskValue,
  num,
  oneLine,
  outputText,
  type ParseContext,
  type ParseOptions,
  type ParseResult,
  parseArguments,
  str,
} from './common.ts'
import { readFrames } from './zstd-frames.ts'

export interface DshSessionCursor {
  /** Bytes of the compressed log consumed: the end of the last complete frame. */
  offset: number
  /** Index of the next line. */
  seq: number
  /** Calls without a result yet: call id → tool name. */
  open: Record<string, string>
  /** Calls that have their result. A later result for one of them re-renders pruned context. */
  answered: string[]
  /** Background jobs started for a call (job id → call id), and finished jobs waiting for the call's result. */
  jobs: Record<string, string>
  jobResults: Record<string, { ms: number | null; exitCode: number | null }>
  briefSeen: boolean
  toolsSignature: string | null
  lastTurnEnd: string | null
}

export function initialDshSessionCursor(): DshSessionCursor {
  return {
    offset: 0,
    seq: 0,
    open: {},
    answered: [],
    jobs: {},
    jobResults: {},
    briefSeen: false,
    toolsSignature: null,
    lastTurnEnd: null,
  }
}

/** Sources of user messages that are automatic in-run steering by a plugin. */
const STEER_SOURCES = new Set(['ratchet-gate', 'tool-call-autocorrect'])
const OPERATOR_SOURCES = new Set(['operator-guidance'])
const FIXED_SOURCES = {
  'agent-instructions': 'agent-instructions',
  'skill-catalog': 'skill-catalog',
  'runtime-context': 'runtime-context',
} as const
/** Bookkeeping events with nothing to show. */
/** DSH's own bookkeeping, nothing the agent did. DSH appends `session/end-seed` when it restores a stored log. */
const SILENT_TYPES = new Set(['agent/inbox/spliced', 'job/registered', 'job/settled', 'session/end-seed'])
const SETTING_TYPES: Record<string, [string, string]> = {
  'permission/preset': ['permission', 'preset'],
  'sandbox/mode': ['sandbox', 'mode'],
  'approval/policy': ['approval', 'policy'],
}

/**
 * Parse the bytes of the log from `cursor.offset` to its current end. Complete frames are consumed; a
 * torn tail waits for the next call. With `final`, calls still open are closed as lost and a `run.end`
 * is added.
 */
export function parseDshSession(
  bytes: Uint8Array,
  cursor: DshSessionCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<DshSessionCursor> {
  const state: DshSessionCursor = {
    ...cursor,
    open: { ...cursor.open },
    answered: [...cursor.answered],
    jobs: { ...cursor.jobs },
    jobResults: { ...cursor.jobResults },
  }
  const answered = new Set(state.answered)
  const out = new Emitter('dsh-session', ctx)
  const { items, consumed } = readFrames(bytes)
  for (const item of items) {
    if (item.kind === 'skipped') continue
    if (item.kind === 'bad') {
      out.record(state.seq++)
      out.error(item.reason, null)
      continue
    }
    const lines = item.text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    for (const line of lines) {
      out.record(state.seq++)
      let record: unknown
      try {
        record = JSON.parse(line)
      } catch {
        out.error('not a JSON line', line)
        continue
      }
      try {
        handle(record, state, answered, ctx, out)
      } catch (error) {
        out.error(`unreadable ${describe(record)}: ${(error as Error).message}`, line)
      }
    }
  }
  if (options.final) {
    out.record(state.seq++)
    if (consumed < bytes.length) out.error('the log ends inside a frame (torn tail)', null)
    closeOpenCalls(state, out)
    out.emit({ kind: 'run.end', reason: state.lastTurnEnd, finalText: null, exitCode: null })
  }
  state.answered = [...answered]
  state.offset = cursor.offset + consumed
  return { events: out.events, cursor: state }
}

function describe(record: unknown): string {
  return isRecord(record) && typeof record.type === 'string' ? record.type : 'record'
}

function handle(
  record: unknown,
  state: DshSessionCursor,
  answered: Set<string>,
  ctx: ParseContext,
  out: Emitter,
): void {
  if (!isRecord(record) || typeof record.type !== 'string') {
    out.error('a record without a type', JSON.stringify(record))
    return
  }
  const type = record.type
  if (type === 'session') {
    out.emit(
      {
        kind: 'run.start',
        model: null,
        provider: null,
        effort: null,
        sandbox: null,
        approval: null,
        cwd: str(record.cwd),
        sessionId: str(record.id),
        version: null,
      },
      { ts: isoTime(record.createdAt) },
    )
    return
  }
  const data = isRecord(record.data) ? record.data : {}
  const place: EventPlace = { ts: isoTime(record.time), turn: num(data.turn), step: num(data.step) }

  switch (type) {
    case 'turn/start':
      out.emit({ kind: 'phase', name: 'turn.start', reason: null }, place)
      return
    case 'step/start':
      out.emit({ kind: 'phase', name: 'step.start', reason: null }, place)
      return
    case 'step/end':
      out.emit({ kind: 'phase', name: 'step.end', reason: null }, place)
      return
    case 'turn/end': {
      const reason = isRecord(data.reason) ? str(data.reason.kind) : null
      state.lastTurnEnd = reason
      out.emit({ kind: 'phase', name: 'turn.end', reason }, place)
      return
    }
    case 'system/message':
    case 'developer/message':
      message(ctx, out, place, data.message, type === 'system/message' ? 'system' : 'developer', 'harness', {
        fixed: type === 'system/message' ? 'system-prompt' : null,
      })
      return
    case 'user/message':
      userMessage(data, state, ctx, out, place)
      return
    case 'assistant/message':
      assistantMessage(data, ctx, out, place)
      return
    case 'tool/call': {
      const callId = str(data.callId)
      const name = str(data.name) ?? ''
      const input = maskValue(ctx, parseArguments(data.arguments))
      if (callId !== null) state.open[callId] = name
      out.emit({ kind: 'tool.call', callId, name, input, summary: inputSummary(input) }, place)
      return
    }
    case 'tool/result':
      toolResult(record, data, state, answered, ctx, out, place)
      return
    case 'job/registered': {
      const call = isRecord(data.toolCall) ? str(data.toolCall.callId) : null
      const jobId = str(data.jobId)
      if (call !== null && jobId !== null) state.jobs[jobId] = call
      return
    }
    case 'job/settled': {
      const jobId = str(data.jobId)
      const call =
        (jobId !== null ? state.jobs[jobId] : undefined) ?? (isRecord(data.toolCall) ? str(data.toolCall.callId) : null)
      if (jobId !== null) delete state.jobs[jobId]
      if (call !== null) {
        const started = num(data.startedAt)
        const finished = num(data.finishedAt)
        const exit = /exit code: (-?\d+)/.exec(str(data.detail) ?? '')
        state.jobResults[call] = {
          ms: started !== null && finished !== null ? finished - started : null,
          exitCode: exit ? Number(exit[1]) : null,
        }
      }
      return
    }
    case 'todo/write': {
      const todos = Array.isArray(data.todos) ? data.todos : []
      const items = todos.filter(isRecord).map((todo) => ({
        text: ctx.mask(str(todo.content) ?? str(todo.text) ?? str(todo.title) ?? ''),
        status: str(todo.status) ?? '',
      }))
      out.emit({ kind: 'todo', items }, place)
      return
    }
    case 'approval/asked':
      out.emit(
        {
          kind: 'approval',
          phase: 'asked',
          callId: str(data.callId),
          toolName: str(data.toolName),
          detail: data.reason === undefined ? null : ctx.mask(String(data.reason)),
        },
        place,
      )
      return
    case 'approval/decided':
      out.emit({ kind: 'approval', phase: 'decided', callId: null, toolName: null, detail: str(data.outcome) }, place)
      return
    case 'compaction/prune':
    case 'compaction/start':
    case 'compaction/summary':
    case 'compaction/end': {
      const phase = type.slice('compaction/'.length) as 'prune' | 'start' | 'summary' | 'end'
      const text = phase === 'summary' ? maskedText(ctx, contentText(data.summary)) : null
      const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.filter((s) => typeof s === 'number') : []
      out.emit(
        {
          kind: 'compaction',
          phase,
          text: text?.text ?? null,
          prunedSeqs: seqs.map((s) => s + 1),
          prunedTokens: num(data.shadowedTokenCount),
        },
        { ...place, cut: text?.cut ?? 0 },
      )
      return
    }
    case 'session/title':
      out.emit({ kind: 'meta', name: 'title', detail: ctx.mask(str(data.title) ?? '') }, place)
      return
    case 'request/context': {
      const window = num(data.contextWindow)
      const detail = [str(data.provider), str(data.model), window === null ? null : `${window} tokens of context`]
      out.emit({ kind: 'meta', name: 'model', detail: detail.filter((part) => part !== null).join(' · ') }, place)
      return
    }
    case 'request/header':
      toolSchemas(data, state, ctx, out, place)
      return
    default:
      if (SILENT_TYPES.has(type)) return
      if (type in SETTING_TYPES) {
        const [name, key] = SETTING_TYPES[type] as [string, string]
        out.emit({ kind: 'meta', name, detail: str(data[key]) ?? '' }, place)
        return
      }
      out.emit({ kind: 'meta', name: type, detail: ctx.mask(oneLine(JSON.stringify(data), 300)) }, place)
  }
}

function userMessage(
  data: Record<string, unknown>,
  state: DshSessionCursor,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  const source = isRecord(data.source) ? data.source : {}
  const kind = str(source.kind) ?? 'user'
  let origin: MessageOrigin = 'harness'
  let fixed: 'brief' | (typeof FIXED_SOURCES)[keyof typeof FIXED_SOURCES] | null = null
  if (kind === 'user') {
    if (!state.briefSeen && ctx.role !== 'console') {
      origin = 'brief'
      fixed = 'brief'
      state.briefSeen = true
    } else {
      origin = 'operator'
    }
  } else if (OPERATOR_SOURCES.has(kind)) {
    origin = 'operator'
  } else if (STEER_SOURCES.has(kind) || (source.form === 'notice' && kind !== 'tool-jobs')) {
    origin = 'steer'
  } else if (kind in FIXED_SOURCES) {
    fixed = FIXED_SOURCES[kind as keyof typeof FIXED_SOURCES]
  }
  message(ctx, out, place, data, 'user', origin, { fixed, sourceKind: kind })
}

function message(
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
  value: unknown,
  role: 'system' | 'developer' | 'user' | 'assistant',
  origin: MessageOrigin,
  extra: {
    fixed?: 'brief' | 'system-prompt' | 'agent-instructions' | 'skill-catalog' | 'runtime-context' | null
    sourceKind?: string | null
  },
): void {
  const body = isRecord(value) ? value : {}
  const source = isRecord(body.source) ? body.source : {}
  const text = maskedText(ctx, contentText(body.content))
  out.emit(
    {
      kind: 'message',
      role,
      origin,
      sourceKind: extra.sourceKind ?? str(source.kind),
      fixed: extra.fixed ?? null,
      text: text.text,
      chars: text.chars,
    },
    { ...place, cut: text.cut },
  )
}

function assistantMessage(data: Record<string, unknown>, ctx: ParseContext, out: Emitter, place: EventPlace): void {
  const body = isRecord(data.message) ? data.message : {}
  const content = Array.isArray(body.content) ? body.content : []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'reasoning') {
      const text = maskedText(ctx, str(block.text) ?? '')
      out.emit({ kind: 'reasoning', text: text.text, hidden: false }, { ...place, cut: text.cut })
    } else if (block.type === 'text') {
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
    }
    // `tool-call` blocks are reported again, with the call id, by their own `tool/call` events.
  }
  if (isRecord(data.usage)) {
    const usage = data.usage
    const source = isRecord(body.source) ? body.source : {}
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
        model: str(source.model),
      },
      place,
    )
  }
}

function toolResult(
  record: Record<string, unknown>,
  data: Record<string, unknown>,
  state: DshSessionCursor,
  answered: Set<string>,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  const body = isRecord(data.message) ? data.message : {}
  const callId = str(body.toolCallId)
  // After a context prune DSH writes the result again, shortened, as it now stands in the model's context
  // (`surfaceOp: { op: 'replace' }`). The transcript keeps the original; the prune event marks the change.
  const replaces = isRecord(record.surfaceOp) && record.surfaceOp.op === 'replace'
  if (replaces || (callId !== null && answered.has(callId))) return
  const name = callId !== null ? (state.open[callId] ?? null) : null
  if (callId !== null) {
    delete state.open[callId]
    answered.add(callId)
  }
  const job = callId !== null ? state.jobResults[callId] : undefined
  if (callId !== null) delete state.jobResults[callId]
  const error = isRecord(data.error)
    ? { name: str(data.error.name), code: str(data.error.code), reason: str(data.error.reason) }
    : null
  const text = outputText(ctx, contentText(body.content))
  out.emit(
    {
      kind: 'tool.result',
      callId,
      name,
      isError: body.isError === true,
      text: text.text,
      error,
      exitCode: job?.exitCode ?? null,
      durationMs: job?.ms ?? null,
      lost: false,
      candidates: [],
    },
    { ...place, cut: text.cut },
  )
}

function toolSchemas(
  data: Record<string, unknown>,
  state: DshSessionCursor,
  ctx: ParseContext,
  out: Emitter,
  place: EventPlace,
): void {
  const header = isRecord(data.header) ? data.header : {}
  const tools = Array.isArray(header.tools) ? header.tools : []
  const names = tools.map((tool) => (isRecord(tool) ? (str(tool.name) ?? '?') : '?'))
  const json = JSON.stringify(tools, null, 2)
  const signature = `${names.join(',')}:${json.length}`
  if (signature === state.toolsSignature) return
  state.toolsSignature = signature
  const text = maskedText(ctx, `${tools.length} tools: ${names.join(', ')}\n\n${json}`)
  out.emit(
    {
      kind: 'message',
      role: 'system',
      origin: 'harness',
      sourceKind: 'tool-schemas',
      fixed: 'tool-schemas',
      text: text.text,
      chars: text.chars,
    },
    { ...place, cut: text.cut },
  )
}

function closeOpenCalls(state: DshSessionCursor, out: Emitter): void {
  for (const [callId, name] of Object.entries(state.open)) {
    out.emit({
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
    })
  }
  state.open = {}
}
