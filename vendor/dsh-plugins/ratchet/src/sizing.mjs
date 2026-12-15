/**
 * Task sizing (DESIGN.md section 7.8): the work budget of an attempt, contract rule 4b (a check that
 * fails because a protected module cannot be loaded), and the capacity-kill count that triggers a split.
 *
 * Models do not perceive wall-clock time, so a size is stated as a work budget: the tool calls and output
 * tokens one attempt of a runner gets through before `limits.attemptSeconds` ends it, measured from that
 * runner's recent attempts.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, posix, relative, sep } from 'node:path'
import { readJournal } from './journal.mjs'

/** Attempts shorter than this say little about throughput and are left out of the measurement. */
export const MIN_SAMPLE_MS = 5 * 60 * 1000
/** Fewer measured attempts than this: the configured budget (or none) is used. */
export const MIN_SAMPLES = 3
/** Kill reasons that mean the attempt ran out of room, not that it looped or died. */
export const CAPACITY_KILLS = Object.freeze(['timeout', 'stall'])
/** Extensions tried when a module specifier names a file without one (rule 4b). */
export const MODULE_EXTENSIONS = Object.freeze(['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.py'])
/** How much of a check's output rule 4b reads. */
const MAX_OUTPUT_READ = 2 * 1024 * 1024

/**
 * @param {number[]} values
 * @returns {number | null}
 */
function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * The work budget of one attempt of a runner (section 7.8): measured from its last `sizing.sample`
 * `attempt.end` events of at least 5 minutes, else the configured `sizing.budget`, else unknown.
 *
 * @param {object} ctx
 * @param {{ runner: string, events?: object[] | null }} options `events`: journal events (default: read)
 * @returns {{ toolCalls: number | null, outputTokens: number | null, source: 'measured' | 'config' | 'none', samples: number }}
 */
export function workBudget(ctx, { runner, events = null }) {
  const { sizing, limits } = ctx.config
  const all = events ?? readJournal(ctx.paths).events
  const samples = all
    .filter((event) => event.type === 'attempt.end' && event.runner === runner && Number.isFinite(event.ms) && event.ms >= MIN_SAMPLE_MS)
    .slice(-sizing.sample)
  const window = limits.attemptSeconds * 1000
  if (samples.length >= MIN_SAMPLES) {
    const calls = median(samples.map((event) => (Number.isFinite(event.toolCalls) ? event.toolCalls : 0) / event.ms))
    const withTokens = samples.filter((event) => Number.isFinite(event.outputTokens) && event.outputTokens > 0)
    const tokens = withTokens.length >= MIN_SAMPLES ? median(withTokens.map((event) => event.outputTokens / event.ms)) : null
    return {
      toolCalls: calls === null || calls === 0 ? sizing.budget.toolCalls : Math.max(1, Math.round(calls * window)),
      outputTokens: tokens === null ? sizing.budget.outputTokens : Math.max(1, Math.round(tokens * window)),
      source: 'measured',
      samples: samples.length,
    }
  }
  const configured = sizing.budget.toolCalls !== null || sizing.budget.outputTokens !== null
  return { toolCalls: sizing.budget.toolCalls, outputTokens: sizing.budget.outputTokens, source: configured ? 'config' : 'none', samples: samples.length }
}

/**
 * How long the task's check took at admission (the fail-first run), from the newest `task.contract`
 * event that carries `checkMs`.
 * @param {object} ctx
 * @param {{ taskId: string, events?: object[] | null }} options
 * @returns {number | null} milliseconds
 */
export function checkCost(ctx, { taskId, events = null }) {
  const all = events ?? readJournal(ctx.paths).events
  for (let at = all.length - 1; at >= 0; at -= 1) {
    const event = all[at]
    if (event.type === 'task.contract' && event.taskId === taskId && Number.isFinite(event.checkMs)) return event.checkMs
  }
  return null
}

/**
 * The budget as a few sentences, for a worker brief or a planner prompt; empty when nothing is known.
 * @param {{ toolCalls: number | null, outputTokens: number | null }} budget
 * @param {{ checkMs?: number | null, attemptSeconds: number, audience: 'worker' | 'planner' }} options
 * @returns {string}
 */
export function budgetText(budget, { checkMs = null, attemptSeconds, audience }) {
  const parts = []
  if (budget.toolCalls !== null) parts.push(`about ${budget.toolCalls} tool calls`)
  if (budget.outputTokens !== null) parts.push(`about ${budget.outputTokens} output tokens`)
  if (parts.length === 0) return ''
  const room = parts.join(' and ')
  if (audience === 'planner') {
    return `One worker attempt gets through ${room} before it is stopped. Size every task to fit in half of that, `
      + 'including the runs of its check; split anything larger into tasks ordered by "deps". Every task must name in "deps" '
      + 'each task whose code it needs: a task never assumes code that no accepted or listed task provides.'
  }
  const lines = [`This attempt gets through ${room} before it is stopped (a hard limit of ${Math.round(attemptSeconds / 60)} minutes backs this up).`]
  if (checkMs !== null) {
    const seconds = Math.max(1, Math.round(checkMs / 1000))
    const share = budget.toolCalls !== null ? Math.max(1, Math.round((checkMs / (attemptSeconds * 1000)) * budget.toolCalls)) : null
    lines.push(`One full run of the task's check takes about ${seconds} s${share === null ? '' : `, the time of about ${share} tool calls`}. Run single tests while you work and the full check once at the end.`)
  }
  lines.push('Do not run the full regression command yourself: the supervisor runs it on a clean copy after you finish, and every minute you spend waiting on a test suite is a minute the model is idle. To look into a regression failure, run only the failing tests (for example with a name filter).')
  lines.push('Plan your work to finish inside this budget. If the task cannot fit, say so early with a blocked report naming the smaller pieces it needs.')
  return lines.join(' ')
}

/**
 * Capacity kills in the task's current tier (section 7.8): failed attempts killed for `timeout` or
 * `stall`, among the last `failedInTier` attempts (the failures since the last human retry or tier
 * change) plus the attempt that is ending now.
 * @param {object} task the record before the ending attempt is stored
 * @param {{ ended: string | null, killReason: string | null }} current the ending attempt
 * @returns {number}
 */
export function capacityKills(task, current) {
  const isKill = (attempt) => attempt.ended === 'killed' && CAPACITY_KILLS.includes(attempt.killReason)
  const recent = task.failedInTier > 0 ? task.attempts.slice(-task.failedInTier) : []
  return recent.filter(isKill).length + (isKill(current) ? 1 : 0)
}

const MODULE_PATTERNS = [
  // Godot reports the absolute driver path when a wrapper points at a missing script.
  /^ERROR: Attempt to open script '(\/[^'\n]+)' resulted in error 'File not found'\.?$/gm,
  // Node: Cannot find module '/x/y' imported from /x/z.ts ; Error [ERR_MODULE_NOT_FOUND]: Cannot find module '...'
  /Cannot find module ['"`]([^'"`\n]+)['"`](?:\s+imported from\s+(\S+))?/g,
  /Cannot find module ([^\s'"`]+)(?:\s+imported from\s+(\S+))?/g,
  // Vite / Vitest: Failed to resolve import "./x" from "src/y.ts"
  /Failed to resolve import ['"`]([^'"`\n]+)['"`](?:\s+from\s+['"`]([^'"`\n]+)['"`])?/g,
  // webpack: Module not found: Error: Can't resolve './x' in '/dir'
  /Module not found: Error: Can't resolve ['"`]([^'"`\n]+)['"`](?:\s+in\s+['"`]([^'"`\n]+)['"`])?/g,
  // Python: ModuleNotFoundError: No module named 'pkg.mod'
  /ModuleNotFoundError: No module named ['"`]([^'"`\n]+)['"`]/g,
]

/**
 * A module specifier as repository-relative candidate paths, or null when it names a package.
 * @param {string} specifier
 * @param {string | null} from the importing file or directory the message names, if any
 * @param {string} cwd the check's directory
 * @param {boolean} python
 * @returns {string | null}
 */
function moduleBase(specifier, from, cwd, python) {
  const toRepo = (path) => {
    const rel = relative(cwd, path)
    return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/')
  }
  let spec = specifier.replace(/^file:\/\//, '').replace(/[?#].*$/, '').replace(/[.,;:)]+$/, '')
  if (python) return spec.includes('/') ? null : spec.replace(/\./g, '/')
  if (isAbsolute(spec)) return toRepo(spec)
  if (spec.startsWith('./') || spec.startsWith('../')) {
    if (from === null) return posix.normalize(spec).replace(/^(\.\.\/)+/, '')
    const fromPath = from.replace(/^file:\/\//, '')
    const fromAbs = isAbsolute(fromPath) ? fromPath : `${cwd}/${fromPath}`
    const dir = /\.[a-z0-9]+$/i.test(fromAbs) ? posix.dirname(fromAbs) : fromAbs
    return toRepo(posix.normalize(`${dir}/${spec}`))
  }
  spec = spec.replace(/^@\//, '')
  // A bare specifier is a package unless it looks like a path inside the repository (`src/x`, `tests/y`).
  return spec.includes('/') && !spec.startsWith('@') ? spec : null
}

/**
 * Rule 4b (section 7.8): the modules a failing check could not load that no worker may supply, because
 * the path is protected (the task's effective protected set, contract files included).
 *
 * @param {{ output: string, cwd: string, isProtected: (path: string) => boolean }} options
 * @returns {{ path: string, specifier: string }[]} one entry per protected module, in order of appearance
 */
export function brokenImports({ output, cwd, isProtected }) {
  const found = []
  const seen = new Set()
  for (const pattern of MODULE_PATTERNS) {
    const python = pattern.source.startsWith('ModuleNotFoundError')
    for (const match of output.matchAll(pattern)) {
      const base = moduleBase(match[1], match[2] ?? null, cwd, python)
      if (base === null || base === '') continue
      const candidates = [...MODULE_EXTENSIONS.map((ext) => `${base}${ext}`), ...MODULE_EXTENSIONS.filter((ext) => ext !== '').map((ext) => `${base}/index${ext}`), ...(python ? [`${base}/__init__.py`] : [])]
      const hit = candidates.find((path) => isProtected(path))
      if (hit === undefined || seen.has(hit)) continue
      seen.add(hit)
      found.push({ path: hit, specifier: match[1] })
    }
  }
  return found
}

/**
 * Read a step's stored output for rule 4b (at most 2 MiB, from the start), or the tail when the file
 * cannot be read.
 * @param {string | null} file
 * @param {string} tail
 * @returns {string}
 */
export function stepOutput(file, tail) {
  if (file === null || file === undefined) return tail ?? ''
  let fd
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const buffer = Buffer.alloc(Math.min(size, MAX_OUTPUT_READ))
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    return buffer.toString('utf8', 0, bytes) + (size > bytes ? '\n' + (tail ?? '') : '')
  } catch {
    return tail ?? ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The sentence the done gate's feedback starts with when the task's own check failed (section 8.1 item 5). */
const CHECK_FEEDBACK_START = 'The check `'
/** The line of that feedback after which the end of the check's output follows. */
const OUTPUT_MARKER = 'The end of its output:'
/** Lines the feedback may carry after the output tail, which are not the check's output. */
const FEEDBACK_SUFFIXES = Object.freeze(['These protected paths were changed', 'The run was killed by the supervisor', 'These paths exist in your working directory'])
/** How close to `limits.outputTailChars` a tail must be for its first line to count as cut. */
const CUT_SLACK = 100
/** The longest failure signature. */
export const MAX_SIGNATURE_CHARS = 200
/** Lines that name a failing assertion or test (section 7.9). */
const FAILURE_LINE = Object.freeze([
  /^not ok\b/,
  /^FAIL(?:ED)?\b/,
  /^[✗✘✖×]/,
  /^\d+\) \S/,
  /AssertionError|Assertion failed/,
  /\bexpect\(/,
  /\b(?:[A-Z][A-Za-z]*)?Error:/,
  /RATCHET-VIOLATION:/,
])
/** ANSI escape sequences (colours, cursor movement) that test runners print. */
const ANSI = new RegExp(`${String.fromCharCode(27)}(?:\\[[0-9;?]*[ -/]*[@-~]|[@-Z\\\\-_])`, 'g')

/**
 * The end of the check's output that an attempt's feedback holds, or null when the feedback is not about
 * the task's own check (the gate failed at setup, an extra check or the regression suite) or the check
 * printed nothing.
 * @param {unknown} feedback the attempt record's `feedback`
 * @param {string} checkCmd the task's `check.cmd`
 * @returns {string | null}
 */
export function checkOutputTail(feedback, checkCmd) {
  if (typeof feedback !== 'string' || !feedback.startsWith(`${CHECK_FEEDBACK_START}${checkCmd}\``)) return null
  const lines = feedback.split('\n')
  const at = lines.indexOf(OUTPUT_MARKER)
  if (at === -1) return null
  let end = lines.length
  while (end > at + 1 && FEEDBACK_SUFFIXES.some((start) => lines[end - 1].startsWith(start))) end -= 1
  const tail = lines.slice(at + 1, end).join('\n')
  return tail.trim() === '' ? null : tail
}

/**
 * The failure signature of an attempt (section 7.9): for a `gate-fail` whose failing step was the task's
 * own check, the first line of the end of the check's output (as its feedback keeps it in the ledger)
 * that names a failing assertion or test, with digits collapsed to `#`, white space folded and at most
 * `MAX_SIGNATURE_CHARS` characters. When the tail is as long as `limits.outputTailChars` (within
 * `CUT_SLACK`), its first line may be cut and is skipped.
 *
 * @param {{ outcome: string, feedback: string | null }} attempt an attempt record
 * @param {{ checkCmd: string, tailChars: number }} options the task's `check.cmd`, `limits.outputTailChars`
 * @returns {string | null} null for any other attempt, or when no line names a failure
 */
export function failureSignature(attempt, { checkCmd, tailChars }) {
  if (attempt?.outcome !== 'gate-fail') return null
  const tail = checkOutputTail(attempt.feedback, checkCmd)
  if (tail === null) return null
  let lines = tail.replace(ANSI, '').split('\n')
  if (lines.length > 1 && tail.length >= tailChars - CUT_SLACK) lines = lines.slice(1)
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '' || !FAILURE_LINE.some((pattern) => pattern.test(line))) continue
    return line.replace(/\d+/g, '#').replace(/\s+/g, ' ').slice(0, MAX_SIGNATURE_CHARS)
  }
  return null
}
