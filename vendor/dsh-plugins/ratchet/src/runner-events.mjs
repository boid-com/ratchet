/** Normalize agent output independently of process startup and termination. No filesystem or subprocess access. */
import { diagnosticSignature } from './diagnosis.mjs'
import { isObject } from './records.mjs'
import { CHECK_TOOL, SHELL_TOOLS, checkStateOf, toolName } from './steps.mjs'

/** Characters of stdout kept as the final text of a `text` runner (the end is kept). */
const MAX_TEXT_CHARS = 8 * 1024 * 1024

/** Runner-level error messages kept in a result. */
const MAX_ERRORS = 20

/** Characters of one runner-level error message kept in a result. */
export const MAX_ERROR_CHARS = 2000

/** Characters of the end of a shell command's output passed on with its result event. */
const OUTPUT_TAIL_CHARS = 4000

/**
 * @param {unknown} value
 * @returns {number} the value when it is a positive finite number, else 0
 */
function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * @param {{ input: number, output: number, cacheRead: number, cacheWrite: number }} counts disjoint counts
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number, total: number }}
 */
function withTotal(counts) {
  return { ...counts, total: counts.input + counts.output + counts.cacheRead + counts.cacheWrite }
}

/**
 * Parse one line of a JSON-lines stream.
 * @param {string} line
 * @param {{ truncated?: boolean } | undefined} info from the line splitter
 * @returns {{ event: object | null, malformed: boolean }} `malformed`: a non-blank line that is not one
 *   JSON object (stray text, or a line cut by the splitter)
 */
function parseJsonLine(line, info) {
  const text = line.trim()
  if (text === '') return { event: null, malformed: false }
  if (info?.truncated || text[0] !== '{') return { event: null, malformed: true }
  try {
    const value = JSON.parse(text)
    return isObject(value) ? { event: value, malformed: false } : { event: null, malformed: true }
  } catch {
    return { event: null, malformed: true }
  }
}

/**
 * What every stream parser keeps: the counters and texts of the runner result, and the tool calls that
 * have no result yet (id to tool name).
 */
function createParseState() {
  return {
    toolCalls: 0,
    toolErrors: 0,
    finalText: '',
    lastText: '',
    sawFinal: false,
    completed: false,
    finalReason: null,
    usd: null,
    tokens: null,
    errors: [],
    malformed: 0,
    open: new Map(),
  }
}

/**
 * A result event for every call that is still outstanding, for the points of a stream at which no call
 * can be (a new model step, the end of the run). A stream can lose a result: DSH does not project every
 * tool result, and an over-long line loses its `callId`. Without this an outstanding call would switch
 * the silence monitor off for the rest of the run.
 * @param {ReturnType<typeof createParseState>} state
 * @returns {object[]} normalized `tool_result` events with `lost: true`
 */
function settleCalls(state) {
  const events = []
  for (const [id, name] of state.open) events.push({ type: 'tool_result', id, name, isError: false, errorText: null, lost: true })
  state.open.clear()
  return events
}

/**
 * @param {ReturnType<typeof createParseState>} state
 * @param {{ id: string | null, name: string, input: unknown, truncated: boolean }} call
 * @returns {object} the normalized `tool_call` event
 */
function openCall(state, { id, name, input, truncated }) {
  state.toolCalls += 1
  if (id !== null) state.open.set(id, name)
  return { type: 'tool_call', id, name, input, truncated }
}

/**
 * @param {ReturnType<typeof createParseState>} state
 * @param {{ id: string | null, isError: boolean, text: string }} result
 * @returns {object} the normalized `tool_result` event; `name` is the tool of the matching call
 */
function closeCall(state, { id, isError, text }) {
  const name = id !== null && state.open.has(id) ? state.open.get(id) : ''
  if (id !== null) state.open.delete(id)
  if (isError) state.toolErrors += 1
  // QUALITY.md Q12, for the step record: the state a check tool reported, and the end of a shell command's
  // output, where a worker that runs its check in the shell echoes the exit status. Neither is stored.
  const tool = toolName(name)
  const checkState = !isError && tool === CHECK_TOOL ? checkStateOf(text) : null
  const outputTail = !isError && SHELL_TOOLS.includes(tool) ? text.slice(-OUTPUT_TAIL_CHARS) : null
  return {
    type: 'tool_result', id, name, isError, errorText: isError ? text : null,
    ...(diagnosticSignature(text) ? { diagnosticText: text.slice(0, 4000) } : {}),
    ...(checkState === null ? {} : { checkState }),
    ...(outputTail === null ? {} : { outputTail }),
  }
}

/**
 * @param {ReturnType<typeof createParseState>} state
 * @param {unknown} text
 * @returns {object[]} a normalized `text` event, or nothing for a non-string or empty text
 */
function textEvent(state, text) {
  if (typeof text !== 'string' || text === '') return []
  state.lastText = text
  return [{ type: 'text', text }]
}

/**
 * @param {unknown} value
 * @returns {string | null} the value when it is a non-empty string
 */
function idOf(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * `dsh-json` (section 13.1): one JSON object per line, as written by `dsh --json`. Unknown types and
 * fields are ignored. A new step or turn, and the `final` event, settle outstanding calls.
 * @param {ReturnType<typeof createParseState>} state
 * @param {object} event
 * @returns {object[]} normalized events
 */
function parseDshEvent(state, event) {
  switch (event.type) {
    case 'tool_call':
      return [openCall(state, {
        id: idOf(event.callId),
        name: typeof event.tool === 'string' ? event.tool : '',
        input: event.input,
        truncated: event.truncated === true,
      })]
    case 'tool_result': {
      const reason = isObject(event.error) && typeof event.error.reason === 'string' ? event.error.reason : ''
      const text = reason !== '' ? reason : typeof event.result === 'string' ? event.result : ''
      return [closeCall(state, { id: idOf(event.callId), isError: event.status === 'error', text })]
    }
    case 'text':
      return textEvent(state, event.text)
    case 'status': {
      if (event.phase === 'step_end') {
        if (!isObject(event.usage)) return []
        const step = {
          input: tokenCount(event.usage.inputTokens),
          output: tokenCount(event.usage.outputTokens),
          cacheRead: tokenCount(event.usage.cacheReadTokens),
          cacheWrite: tokenCount(event.usage.cacheWriteTokens),
        }
        const sum = state.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        state.tokens = withTotal({
          input: sum.input + step.input,
          output: sum.output + step.output,
          cacheRead: sum.cacheRead + step.cacheRead,
          cacheWrite: sum.cacheWrite + step.cacheWrite,
        })
        return [{ type: 'usage', tokens: withTotal(step) }]
      }
      if (event.phase === 'step_start' || event.phase === 'turn_start' || event.phase === 'turn_end') return settleCalls(state)
      return []
    }
    case 'final': {
      const reason = isObject(event.reason) && typeof event.reason.kind === 'string' ? event.reason.kind : null
      state.sawFinal = true
      state.finalText = typeof event.text === 'string' ? event.text : ''
      state.finalReason = reason
      state.completed = reason === 'completed'
      return [...settleCalls(state), { type: 'final', text: state.finalText, completed: state.completed, reason }]
    }
    case 'error': {
      const message = typeof event.message === 'string' ? event.message.slice(0, MAX_ERROR_CHARS) : ''
      if (state.errors.length < MAX_ERRORS) state.errors.push(message)
      return [{ type: 'error', message }]
    }
    default:
      return []
  }
}

/**
 * The text of a Claude `tool_result` block's `content`: a string, or the joined `text` blocks.
 * @param {unknown} content
 * @returns {string}
 */
function claudeContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/**
 * `claude-stream-json` (section 13.2). `assistant` lines carry `tool_use` and `text` blocks, `user`
 * lines carry `tool_result` blocks, and the `result` line carries `is_error`, the final text and the
 * cost. A new top-level assistant message, and the `result` line, settle outstanding calls.
 * @param {ReturnType<typeof createParseState>} state
 * @param {object} event
 * @param {{ topMessageId: string | null }} memo the id of the last top-level assistant message
 * @returns {object[]} normalized events
 */
function parseClaudeEvent(state, event, memo) {
  const blocks = isObject(event.message) && Array.isArray(event.message.content) ? event.message.content.filter(isObject) : []
  if (event.type === 'assistant') {
    const events = []
    const messageId = isObject(event.message) ? idOf(event.message.id) : null
    const topLevel = event.parent_tool_use_id === null || event.parent_tool_use_id === undefined
    if (topLevel && messageId !== null) {
      if (memo.topMessageId !== null && memo.topMessageId !== messageId) events.push(...settleCalls(state))
      memo.topMessageId = messageId
    }
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        events.push(openCall(state, { id: idOf(block.id), name: typeof block.name === 'string' ? block.name : '', input: block.input, truncated: false }))
      } else if (block.type === 'text') {
        events.push(...textEvent(state, block.text))
      }
    }
    return events
  }
  if (event.type === 'user') {
    return blocks
      .filter((block) => block.type === 'tool_result')
      .map((block) => closeCall(state, { id: idOf(block.tool_use_id), isError: block.is_error === true, text: claudeContentText(block.content) }))
  }
  if (event.type === 'result') {
    const events = settleCalls(state)
    const usage = {}
    if (typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0) {
      state.usd = event.total_cost_usd
      usage.usd = event.total_cost_usd
    }
    if (isObject(event.usage)) {
      state.tokens = withTotal({
        input: tokenCount(event.usage.input_tokens),
        output: tokenCount(event.usage.output_tokens),
        cacheRead: tokenCount(event.usage.cache_read_input_tokens),
        cacheWrite: tokenCount(event.usage.cache_creation_input_tokens),
      })
      usage.tokens = state.tokens
    }
    if (Object.keys(usage).length > 0) events.push({ type: 'usage', ...usage })
    state.sawFinal = true
    state.finalText = typeof event.result === 'string' ? event.result : ''
    state.completed = event.is_error === false
    state.finalReason = typeof event.subtype === 'string' ? event.subtype : null
    events.push({ type: 'final', text: state.finalText, completed: state.completed, reason: state.finalReason })
    return events
  }
  return []
}

/**
 * Create an incremental parser for one stream format (section 13).
 *
 * `line(text, info)` takes one stdout line without its newline and returns the normalized events it
 * produced (often none). `end()` is called when the stream is over and returns a lost result for every
 * call that is still outstanding (a process that is gone runs no tool). `summary()` is what the stream
 * said so far:
 *
 * - `completed`: the stream's own statement that the run completed. `dsh-json`: the last `final`
 *   event has `reason.kind == "completed"`. `claude-stream-json`: the last `result` line has
 *   `is_error: false`. `text`: always true (only the exit status decides).
 * - `finalText`: the text of the last final event; without one, the last text the agent wrote. For
 *   `text`, all of stdout (the last 8 MiB of it).
 * - `usage`: `{ usd?, tokens? }`. `tokens` is `{ input, output, cacheRead, cacheWrite, total }`, summed
 *   over `step_end` events for `dsh-json`; `usd` is `total_cost_usd` of a `claude-stream-json` run.
 *
 * @param {string} format `dsh-json`, `claude-stream-json` or `text`
 * @returns {{
 *   line(text: string, info?: { truncated?: boolean }): object[],
 *   end(): object[],
 *   summary(): { format: string, completed: boolean, sawFinal: boolean, finalReason: string | null, finalText: string,
 *     toolCalls: number, toolErrors: number, usage: { usd?: number, tokens?: object }, errors: string[],
 *     malformedLines: number, outstanding: number }
 * }}
 */
export function createStreamParser(format) {
  if (format !== 'dsh-json' && format !== 'claude-stream-json' && format !== 'text') {
    throw new TypeError(`createStreamParser: unknown stream format ${JSON.stringify(format)}`)
  }
  const state = createParseState()
  const memo = { topMessageId: null }
  let text = ''
  let lines = 0

  function line(content, info) {
    if (format === 'text') {
      text += lines === 0 ? content : `\n${content}`
      lines += 1
      if (text.length > 2 * MAX_TEXT_CHARS) text = text.slice(-MAX_TEXT_CHARS)
      return []
    }
    const { event, malformed } = parseJsonLine(content, info)
    if (malformed) state.malformed += 1
    if (event === null) return []
    return format === 'dsh-json' ? parseDshEvent(state, event) : parseClaudeEvent(state, event, memo)
  }

  function end() {
    return settleCalls(state)
  }

  function summary() {
    const usage = {}
    if (state.usd !== null) usage.usd = state.usd
    if (state.tokens !== null) usage.tokens = { ...state.tokens }
    return {
      format,
      completed: format === 'text' ? true : state.completed,
      sawFinal: state.sawFinal,
      finalReason: state.finalReason,
      finalText: format === 'text' ? text.slice(-MAX_TEXT_CHARS) : state.sawFinal ? state.finalText : state.lastText,
      toolCalls: state.toolCalls,
      toolErrors: state.toolErrors,
      usage,
      errors: [...state.errors],
      malformedLines: state.malformed,
      outstanding: state.open.size,
    }
  }

  return { line, end, summary }
}
