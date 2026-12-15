/**
 * `codex exec` stderr log (Ratchet's `<role>.err` for a Codex runner) → events. The only record of a
 * Codex run under `--ephemeral` (research 03 §2.4, onboarding corrections). The grammar, as observed in
 * 317 logs of Codex v0.164.0:
 *
 *     OpenAI Codex v0.164.0          header up to the second `--------` line
 *     user        <the prompt>
 *     codex       <an agent message>
 *     thinking    <reasoning, when summaries are on>
 *     exec        <command, possibly several lines, ending ` in <dir>`>       a command STARTS
 *      succeeded in 12ms:  /  exited 1 in 35667ms:   <output>                a command ENDS
 *     apply patch <status line, paths, unified diff>
 *     tokens used <one total>
 *
 * Commands run in parallel, so starts and ends interleave and ends carry no id. An end is paired with a
 * command only when that command is the one running; while several run, an end is not paired but lists
 * them (`candidates`): the log does not say which one ended, and a guess put one check's output under
 * another (T0073's review). Command output can contain a marker line; such a line is read as a marker.
 * Both limits are stated on the source (`no-call-ids`, `reconstructed`).
 *
 * `seq` is the index of the block. A block is consumed once the next block starts (or the log is final),
 * except a command start, which is complete at its ` in <dir>` line, so a running command shows at once.
 */
import type { RunRole } from '@ratchet-ui/shared'
import {
  Emitter,
  inputSummary,
  isoTime,
  maskedText,
  type ParseContext,
  type ParseOptions,
  type ParseResult,
  plainText,
} from './common.ts'
import { type Line, splitLines } from './lines.ts'

export interface CodexCursor {
  offset: number
  seq: number
  phase: 'header' | 'body' | 'plain'
  workdir: string | null
  /** Ids of started commands, oldest first, not known to have ended. */
  open: string[]
  /** How many ends since `open` last emptied could not be paired: that many of `open` have ended. */
  unmatched: number
}

export function initialCodexCursor(): CodexCursor {
  return { offset: 0, seq: 0, phase: 'header', workdir: null, open: [], unmatched: 0 }
}

const MARKERS = new Set(['user', 'codex', 'thinking', 'exec', 'apply patch', 'tokens used'])
const RESULT_LINE = /^ (succeeded|exited (-?\d+)|[a-z][a-z ]*?) in (\d+)ms:$/
const SEPARATOR = '--------'
const DIR_SUFFIX = / in (\/\S*)$/
/** A line of Codex's own log: `2026-11-18T13:21:48.895269Z ERROR codex_core::tools::router: error=…`. */
const LOG_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (ERROR|WARN|INFO|DEBUG|TRACE) ([\w:.-]+): (.*)$/

/**
 * Codex's own error when it cannot go on (`ERROR: You've hit your usage limit …`), written last, just before it
 * exits. Command output carries such lines too (Godot writes hundreds), so a line of this form is Codex's only at
 * the end of a finished log, after the prompt or one of its messages (`fatalStart`).
 */
const FATAL_LINE = /^ERROR: (.+)$/

function boundary(text: string): boolean {
  return MARKERS.has(text) || RESULT_LINE.test(text) || LOG_LINE.test(text)
}

interface Unit {
  kind:
    | 'header'
    | 'user'
    | 'codex'
    | 'thinking'
    | 'exec'
    | 'result'
    | 'apply patch'
    | 'tokens used'
    | 'log'
    | 'fatal'
    | 'stray'
    | 'plain'
  lines: Line[]
}

export function parseCodexExecText(
  bytes: Uint8Array,
  cursor: CodexCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<CodexCursor> {
  return parseTextLog('codex-exec-text', bytes, cursor, ctx, options)
}

/** Any other text output (a `text`-format command runner): paragraphs, one message each. */
export function initialPlainTextCursor(): CodexCursor {
  return { ...initialCodexCursor(), phase: 'plain' }
}

export function parsePlainText(
  bytes: Uint8Array,
  cursor: CodexCursor,
  ctx: ParseContext,
  options: ParseOptions = {},
): ParseResult<CodexCursor> {
  return parseTextLog('plain-text', bytes, cursor, ctx, options)
}

function parseTextLog(
  source: 'codex-exec-text' | 'plain-text',
  bytes: Uint8Array,
  cursor: CodexCursor,
  ctx: ParseContext,
  options: ParseOptions,
): ParseResult<CodexCursor> {
  const state: CodexCursor = { ...cursor, open: [...cursor.open] }
  const final = options.final === true
  const out = new Emitter(source, ctx)
  const { lines, consumed } = splitLines(bytes, final)
  // Codex colours its log when a colour terminal or FORCE_COLOR asks for it: read the plain text.
  for (const line of lines) line.text = plainText(line.text)
  let i = 0
  while (i < lines.length) {
    const end = unitEnd(lines, i, state, final)
    if (end === null) break
    const unit: Unit = { kind: unitKind(lines, i, state), lines: lines.slice(i, end) }
    out.record(state.seq++)
    try {
      emitUnit(unit, state, ctx, out)
    } catch (error) {
      out.error(`unreadable block: ${(error as Error).message}`, unit.lines.map((line) => line.text).join('\n'))
    }
    i = end
  }
  if (final) {
    out.record(state.seq++)
    // Commands without an end: each lost; while ends were unpaired, which ones are left is not known.
    const left = state.unmatched === 0 ? state.open.reverse() : state.open.slice(state.unmatched).map(() => null)
    const candidates = state.unmatched === 0 ? [] : [...state.open]
    for (const callId of left) {
      out.emit({
        kind: 'tool.result',
        callId,
        name: 'exec',
        isError: false,
        text: '',
        error: null,
        exitCode: null,
        durationMs: null,
        lost: true,
        candidates,
      })
    }
    state.open = []
    state.unmatched = 0
    out.emit({ kind: 'run.end', reason: null, finalText: null, exitCode: null })
  }
  state.offset = cursor.offset + (i < lines.length ? (lines[i] as Line).start : consumed)
  return { events: out.events, cursor: state }
}

/** What the unit starting at line `i` is. Moves the cursor's phase when the header turns out not to be Codex's. */
function unitKind(lines: Line[], i: number, state: CodexCursor): Unit['kind'] {
  if (state.phase === 'header') return 'header'
  if (state.phase === 'plain') return 'plain'
  const text = (lines[i] as Line).text
  if (MARKERS.has(text)) return text as Unit['kind']
  if (RESULT_LINE.test(text)) return 'result'
  if (LOG_LINE.test(text)) return 'log'
  // Only ever at a unit's start when `fatalStart` split it off a message block, or after the last unit.
  if (FATAL_LINE.test(text)) return 'fatal'
  return 'stray'
}

/** The line index just after the unit that starts at `i`, or null when the unit is not complete yet. */
function unitEnd(lines: Line[], i: number, state: CodexCursor, final: boolean): number | null {
  const kind = unitKind(lines, i, state)
  if (kind === 'header') {
    if (!(lines[i] as Line).text.startsWith('OpenAI Codex')) {
      state.phase = 'plain'
      return unitEnd(lines, i, state, final)
    }
    let separators = 0
    for (let k = i; k < lines.length; k++) {
      if ((lines[k] as Line).text === SEPARATOR && ++separators === 2) return k + 1
    }
    return final ? lines.length : null
  }
  if (kind === 'plain') {
    // Paragraphs: a run of lines ended by a blank line.
    for (let k = i; k < lines.length; k++) if ((lines[k] as Line).text === '') return k + 1
    return final ? lines.length : null
  }
  if (kind === 'exec') {
    for (let k = i + 1; k < lines.length; k++) {
      const text = (lines[k] as Line).text
      if (state.workdir !== null && text.endsWith(` in ${state.workdir}`)) return k + 1
      if (DIR_SUFFIX.test(text)) {
        if (k + 1 < lines.length) {
          if (boundary((lines[k + 1] as Line).text)) return k + 1
        } else if (final) {
          return k + 1
        } else {
          return null
        }
      }
    }
    return final ? lines.length : null
  }
  if (kind === 'tokens used') {
    if (i + 1 < lines.length) return /^[\d,]+$/.test((lines[i + 1] as Line).text) ? i + 2 : i + 1
    return final ? lines.length : null
  }
  if (kind === 'log' || kind === 'fatal') return i + 1
  for (let k = i + 1; k < lines.length; k++) if (boundary((lines[k] as Line).text)) return k
  if (!final) return null
  // A message block that runs to the end of a finished log: Codex's own error lines there are not its text.
  return kind === 'user' || kind === 'codex' || kind === 'thinking' ? fatalStart(lines, i + 1) : lines.length
}

/**
 * Where the trailing run of Codex's own `ERROR:` lines (blank lines between them allowed) begins, at or after
 * `from`; `lines.length` when the log does not end with one.
 */
function fatalStart(lines: Line[], from: number): number {
  let k = lines.length
  while (k > from && (lines[k - 1] as Line).text === '') k--
  let start = lines.length
  while (k > from) {
    const text = (lines[k - 1] as Line).text
    if (FATAL_LINE.test(text)) start = k - 1
    else if (text !== '') break
    k--
  }
  return start
}

function body(unit: Unit, from = 1): string {
  const texts = unit.lines.slice(from).map((line) => line.text)
  while (texts.length > 0 && texts.at(-1) === '') texts.pop()
  return texts.join('\n')
}

/**
 * The command an end belongs to: certain only when one command is running and no earlier end was left
 * unpaired. Otherwise the end lists every command it may belong to, and once as many ends as commands have
 * come, all of them have ended.
 */
function endedCommand(state: CodexCursor): { callId: string | null; candidates: string[] } {
  if (state.unmatched === 0 && state.open.length === 1) return { callId: state.open.pop() as string, candidates: [] }
  if (state.open.length <= state.unmatched) return { callId: null, candidates: [] }
  const candidates = [...state.open]
  state.unmatched++
  if (state.unmatched === state.open.length) {
    state.open = []
    state.unmatched = 0
  }
  return { callId: null, candidates }
}

function emitUnit(unit: Unit, state: CodexCursor, ctx: ParseContext, out: Emitter): void {
  switch (unit.kind) {
    case 'header': {
      const fields = new Map<string, string>()
      for (const line of unit.lines) {
        const match = /^([a-z][a-z ]*): (.*)$/.exec(line.text)
        if (match) fields.set(match[1] as string, match[2] as string)
      }
      state.phase = 'body'
      state.workdir = fields.get('workdir') ?? null
      const version = /^OpenAI Codex (v\S+)/.exec(unit.lines[0]?.text ?? '')
      out.emit({
        kind: 'run.start',
        model: fields.get('model') ?? null,
        provider: fields.get('provider') ?? null,
        effort: fields.get('reasoning effort') ?? null,
        sandbox: fields.has('sandbox') ? ctx.mask(fields.get('sandbox') as string) : null,
        approval: fields.get('approval') ?? null,
        cwd: state.workdir,
        sessionId: fields.get('session id') ?? null,
        version: version ? `codex ${version[1]}` : null,
      })
      // Codex's own log lines written while it starts (a model list it could not refresh) fall inside the header.
      for (const line of unit.lines) if (LOG_LINE.test(line.text)) logLine(out, ctx, line.text)
      return
    }
    case 'user':
      message(out, ctx, 'user', body(unit), ctx.role)
      return
    case 'codex':
      message(out, ctx, 'assistant', body(unit), ctx.role)
      return
    case 'thinking': {
      const text = maskedText(ctx, body(unit))
      out.emit({ kind: 'reasoning', text: text.text, hidden: false }, { cut: text.cut })
      return
    }
    case 'exec': {
      const command = body(unit)
      const dir = DIR_SUFFIX.exec(command)
      const input = { command: ctx.mask(dir ? command.slice(0, dir.index) : command), cwd: dir ? dir[1] : null }
      const callId = `exec-${state.seq - 1}`
      state.open.push(callId)
      out.emit({ kind: 'tool.call', callId, name: 'exec', input, summary: inputSummary(input) })
      return
    }
    case 'result': {
      const match = RESULT_LINE.exec(unit.lines[0]?.text ?? '') as RegExpExecArray
      const exitCode = match[1] === 'succeeded' ? 0 : match[2] !== undefined ? Number(match[2]) : null
      const { callId, candidates } = endedCommand(state)
      const text = maskedText(ctx, body(unit))
      out.emit(
        {
          kind: 'tool.result',
          callId,
          name: callId === null && candidates.length === 0 ? null : 'exec',
          isError: match[1] !== 'succeeded',
          text: text.text,
          error:
            match[1] === 'succeeded' || match[2] !== undefined
              ? null
              : { name: null, code: null, reason: match[1] as string },
          exitCode,
          durationMs: Number(match[3]),
          lost: false,
          candidates,
        },
        { cut: text.cut },
      )
      return
    }
    case 'apply patch': {
      const [statusLine = '', ...rest] = unit.lines.slice(1).map((line) => line.text)
      const diffAt = rest.findIndex((text) => text.startsWith('diff --git'))
      const files = (diffAt < 0 ? rest : rest.slice(0, diffAt)).filter((text) => text !== '')
      const diff = diffAt < 0 ? '' : rest.slice(diffAt).join('\n').trimEnd()
      const callId = `patch-${state.seq - 1}`
      const input = { files: files.map((file) => ctx.mask(file)), diff: ctx.mask(diff) }
      out.emit({ kind: 'tool.call', callId, name: 'apply_patch', input, summary: input.files.join(', ') })
      const status = /^patch: (.*)$/.exec(statusLine)?.[1] ?? statusLine
      out.emit({
        kind: 'tool.result',
        callId,
        name: 'apply_patch',
        isError: status !== 'completed',
        text: ctx.mask(statusLine),
        error: null,
        exitCode: null,
        durationMs: null,
        lost: false,
        candidates: [],
      })
      return
    }
    case 'tokens used': {
      const total = unit.lines[1] ? Number(unit.lines[1].text.replaceAll(',', '')) : Number.NaN
      out.emit({
        kind: 'usage',
        scope: 'run',
        inputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        totalTokens: Number.isFinite(total) ? total : null,
        usd: null,
        model: null,
      })
      return
    }
    case 'plain': {
      const text = maskedText(ctx, body(unit, 0))
      if (text.chars === 0) return
      out.emit(
        {
          kind: 'message',
          role: 'assistant',
          origin: 'model',
          sourceKind: 'text',
          fixed: null,
          text: text.text,
          chars: text.chars,
        },
        { cut: text.cut },
      )
      return
    }
    case 'log':
      logLine(out, ctx, unit.lines[0]?.text ?? '')
      return
    case 'fatal': {
      const [, message] = FATAL_LINE.exec(unit.lines[0]?.text ?? '') as RegExpExecArray
      out.emit({ kind: 'error', message: `Codex reported: ${ctx.mask(message as string)}`, raw: null })
      return
    }
    case 'stray':
      out.error('text outside any block', body(unit, 0))
      return
  }
}

/** Codex's own log line, with its time: an error it met (a refused command, a failed tool) is shown as one. */
function logLine(out: Emitter, ctx: ParseContext, line: string): void {
  const [, at, level, target, message] = LOG_LINE.exec(line) as RegExpExecArray
  const text = ctx.mask(message as string)
  if (level === 'ERROR') out.emit({ kind: 'error', message: `Codex reported: ${text}`, raw: null }, { ts: isoTime(at) })
  else
    out.emit(
      { kind: 'meta', name: `codex ${(level as string).toLowerCase()}`, detail: `${target}: ${text}` },
      { ts: at as string },
    )
}

function message(out: Emitter, ctx: ParseContext, role: 'user' | 'assistant', raw: string, runRole: RunRole): void {
  const text = maskedText(ctx, raw)
  const prompt = role === 'user'
  out.emit(
    {
      kind: 'message',
      role,
      origin: prompt ? 'brief' : 'model',
      sourceKind: null,
      fixed: prompt ? (runRole === 'worker' ? 'brief' : 'prompt') : null,
      text: text.text,
      chars: text.chars,
    },
    { cut: text.cut },
  )
}
