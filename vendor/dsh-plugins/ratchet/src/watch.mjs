/**
 * `ratchet watch` (DESIGN.md section 11): what a running worker is doing, readable. Workers run as
 * separate headless processes, so the operator's chat cannot see them; their output stream is written
 * live to `evidence/<task>/<attempt>/worker.out`, and this module renders it as one line per event:
 * tool calls with their command or path, failed results, what the worker says, and (optionally) its
 * thinking. Read-only; takes no lock.
 */
import { isRatchetError } from './errors.mjs'
import { readFileLimited } from './fsx.mjs'
import { join } from 'node:path'
import { readJournal } from './journal.mjs'
import { loadTasks } from './ledger.mjs'
import { workBudget } from './sizing.mjs'

/** Longest rendering of one event, in characters. */
export const MAX_LINE = 220

const oneLine = (text, max = MAX_LINE) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * The input of a tool call as the one thing worth showing: a command, a path, a pattern, or the JSON.
 * @param {unknown} input
 * @returns {string}
 */
function inputSummary(input) {
  if (input === null || typeof input !== 'object') return oneLine(input)
  for (const key of ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'job_id']) {
    if (typeof input[key] === 'string' && input[key] !== '') return oneLine(input[key])
  }
  return oneLine(JSON.stringify(input))
}

/**
 * Render one parsed stream event (`dsh-json` or `claude-stream-json`) as zero or more lines.
 * @param {object} event
 * @param {{ thinking?: boolean }} [options]
 * @returns {string[]}
 */
export function renderEvent(event, { thinking = false } = {}) {
  if (event === null || typeof event !== 'object') return []
  switch (event.type) {
    // dsh-json
    case 'tool_call':
      return [`→ ${event.tool ?? event.name ?? 'tool'}: ${inputSummary(event.input ?? event.arguments)}`]
    case 'tool_result':
      return event.status === 'error' || event.error ? [`  ✗ ${oneLine(event.error?.reason ?? event.result ?? 'error', 160)}`] : []
    case 'text':
      return typeof event.text === 'string' && event.text.trim() !== '' ? [`says: ${oneLine(event.text)}`] : []
    case 'thinking':
      return thinking && typeof event.text === 'string' && event.text.trim() !== '' ? [`thinks: ${oneLine(event.text)}`] : []
    case 'final':
      return [`ended: ${oneLine(event.reason?.kind ?? 'final')}`]
    // claude-stream-json
    case 'assistant': {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : []
      return blocks.flatMap((block) => {
        if (block?.type === 'tool_use') return [`→ ${block.name ?? 'tool'}: ${inputSummary(block.input)}`]
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return [`says: ${oneLine(block.text)}`]
        if (block?.type === 'thinking' && thinking && typeof block.thinking === 'string') return [`thinks: ${oneLine(block.thinking)}`]
        return []
      })
    }
    case 'user': {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : []
      return blocks.filter((block) => block?.type === 'tool_result' && block.is_error === true).map((block) => `  ✗ ${oneLine(typeof block.content === 'string' ? block.content : JSON.stringify(block.content), 160)}`)
    }
    case 'result':
      return [`ended: ${event.is_error === true ? 'error' : 'completed'}`]
    default:
      return []
  }
}

/**
 * Render a stream's text (complete lines only).
 * @param {string} text
 * @param {{ thinking?: boolean }} [options]
 * @returns {{ lines: string[], toolCalls: number }}
 */
export function renderStream(text, options = {}) {
  const lines = []
  let toolCalls = 0
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue
    let event
    try {
      event = JSON.parse(raw)
    } catch {
      continue
    }
    const rendered = renderEvent(event, options)
    toolCalls += rendered.filter((line) => line.startsWith('→ ')).length
    lines.push(...rendered)
  }
  return { lines, toolCalls }
}

/**
 * The worker attempts running now: tasks in `running`, with the newest `attempt.start` of each.
 * @param {object} ctx
 * @param {{ tasks?: readonly object[], events?: readonly object[] }} [facts] records already read by the page
 * @returns {{ taskId: string, title: string, attempt: number, runner: string | null, startedAt: string, file: string }[]}
 */
export function runningAttempts(ctx, { tasks = loadTasks(ctx), events } = {}) {
  const running = tasks.filter((task) => task.status === 'running')
  if (running.length === 0) return []
  const starts = new Map()
  for (const event of events ?? readJournal(ctx.paths).events) {
    if (event.type === 'attempt.start') starts.set(event.taskId, event)
  }
  return running.map((task) => {
    const start = starts.get(task.id)
    const attempt = start?.attempt ?? task.attempts.length + 1
    return {
      taskId: task.id,
      title: task.title,
      attempt,
      runner: start?.runner ?? null,
      startedAt: start?.ts ?? null,
      file: join(ctx.paths.evidenceDir(task.id, attempt), 'worker.out'),
    }
  })
}

/**
 * A header for one running attempt: task, attempt, runner, time used and tool calls against the budget.
 * @param {object} ctx
 * @param {object} running from `runningAttempts`
 * @param {number} toolCalls
 * @returns {string}
 */
export function attemptHeader(ctx, running, toolCalls) {
  const elapsed = running.startedAt === null ? null : Math.max(0, Math.round((ctx.clock.now().getTime() - Date.parse(running.startedAt)) / 1000))
  const budget = running.runner === null ? null : workBudget(ctx, { runner: running.runner })
  const minutes = (seconds) => `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
  return [
    `${running.taskId} attempt ${running.attempt} (${running.runner ?? 'runner unknown'}): ${running.title}`,
    `  ${elapsed === null ? '' : `${minutes(elapsed)} of ${minutes(ctx.config.limits.attemptSeconds)}, `}${toolCalls} tool calls${budget?.toolCalls ? ` of about ${budget.toolCalls}` : ''}`,
  ].join('\n')
}

/**
 * Read complete events from a byte position or from the last `-from` bytes of a stream.
 * For a tail, one extra byte tells whether the range starts on a line boundary.
 * Compute the cursor on raw bytes, before UTF-8 decoding can change their length.
 * @param {string} file
 * @param {number} from
 * @returns {{ text: string, next: number, partial: boolean } | null}
 */
export function workerLines(file, from) {
  const tail = from < 0
  let chunk
  try {
    chunk = tail ? readFileLimited(file, 1 - from, from - 1) : readFileLimited(file, Number.MAX_SAFE_INTEGER, from)
  } catch (error) {
    if (isRatchetError(error, 'E_FILE_NOT_REGULAR') || ['EACCES', 'ENOTDIR'].includes(error.code)) return null
    throw error
  }
  if (chunk === null) return null
  const { data, size } = chunk
  const offset = tail ? Math.max(0, size + from - 1) : from
  const partial = tail && size > -from
  const first = partial ? data.indexOf(10) + 1 : 0
  const end = data.lastIndexOf(10) + 1
  return { text: data.toString('utf8', first, end), next: offset + end, partial }
}

/**
 * Read a worker stream from the last completed byte offset, ready for the next poll.
 * @param {string} file
 * @param {number} from
 * @returns {{ text: string, next: number }}
 */
export function readFrom(file, from) {
  const chunk = workerLines(file, from)
  return chunk === null ? { text: '', next: from } : { text: chunk.text, next: chunk.next }
}
