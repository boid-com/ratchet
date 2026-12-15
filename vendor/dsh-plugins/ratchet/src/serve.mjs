/**
 * `ratchet serve` (DESIGN.md section 10.2): the progress page. Workers run as separate headless processes
 * the operator's chat cannot show; this read-only web server shows, in plain words, what the product has
 * gained, what is happening now and where, what waits for the human, and whether the run is busy.
 *
 * - `pageState(ctx)` assembles the document of `GET /api/state` from the records (ledger, journal,
 *   `state.json`, escalations, `activity.json`, `waiting/`, the lock, the workers' streams). It writes
 *   nothing and takes no lock.
 * - `startServer(...)` serves `GET /` (the page of `page.mjs`) and `GET /api/state` with `node:http`.
 *
 * `activity.json` is written by the lock holder (the supervisor); `waiting/<pid>.json` by commands that
 * wait for the lock (`lock.waitForLock`). Nothing decides on either; this module only reads them.
 */
import { isObject } from './records.mjs'
import { SUPERVISOR_HOST } from './activity.mjs'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { basename, join } from 'node:path'
import { readdirSync } from 'node:fs'
import { budgetDay, budgetOn } from './budget.mjs'
import { RatchetError } from './errors.mjs'
import { activeEscalations } from './escalations.mjs'
import { exists, readTextIfExists } from './fsx.mjs'
import { pidAlive, processInfo, readLock } from './lock.mjs'
import { noticeWords, outcomeWords, progressHeadline, progressReport, reportInputs, stopWords } from './progress.mjs'
import { pageHtml, pageScriptHashes } from './page.mjs'
import { renderStream, runningAttempts, workerLines } from './watch.mjs'
import { workBudget } from './sizing.mjs'

/** The port `ratchet serve` listens on when `--port` is not given. */
export const DEFAULT_SERVE_PORT = 8765

/** The address `ratchet serve` listens on when `--host` is not given: this machine only. */
export const DEFAULT_SERVE_HOST = '127.0.0.1'

/** How many rendered lines of a running worker's stream the page shows. */
export const STREAM_LINES = 15

/** The window of the timeline, the share and the stopped time. */
const WINDOW_MS = 24 * 3_600_000

/** The most of a worker's stream read for its last lines (the start of a longer stream is skipped). */
const STREAM_BYTES = 4 * 1024 * 1024

/** The most tries the timeline lists. */
const TIMELINE_MAX = 80

/** What each kind of activity is, in plain words (section 10.2). */
const ACTIVITY_WORDS = Object.freeze({
  worker: 'writing code',
  setup: 'preparing a fresh copy of the project',
  check: "running the task's own check",
  regression: 'running the full test suite',
  verify: 'being reviewed independently',
  integrate: 'adding the change to the branch with finished work',
  baseline: 'checking that the current version passes its tests',
  audit: 'reviewing the whole project',
  plan: 'planning the next tasks',
  split: 'splitting a task that was too big',
  sizing: 'estimating how big a task is',
  canary: 'testing that the reviewer catches a planted mistake',
  'goal-check': 'checking whether the goal is met',
  manager: 'checking requirements and resolving coordination blockers',
  coach: 'working out why the last try failed and what to do next',
})

/** Preserve custom labels and translate the former platform-specific default. */
function activityPlace(where) {
  if (where === 'this Mac') return SUPERVISOR_HOST
  return where === 'frontier' ? 'a cloud model' : where
}

/** What an open question is about, in plain words, by its kind (section 9.7). */
const QUESTION_WORDS = Object.freeze({
  'task-failed': 'A task failed every try',
  'task-blocked': 'A task needs operator attention',
  'verify-disputed': 'The reviewer and the worker disagree',
  infra: 'Something in the setup or on a machine is broken',
  audit: 'The project review found a problem',
  plan: 'Planning keeps failing',
  canary: 'The reviewer missed a planted mistake',
  integrity: "ratchet's own records were changed from outside",
  'crash-loop': 'ratchet keeps crashing',
  'no-progress': 'Many tries in a row failed',
  'contract-conflict': "A task's test files clash with the current version",
  'check-missing': "A task's check names a test file that exists nowhere",
  sync: 'Bringing in your main branch did not work',
  'task-too-large': 'A task is too big and could not be split',
})

/**
 * @param {unknown} iso
 * @returns {number | null} epoch milliseconds, or null
 */
function timeOf(iso) {
  const ms = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

/**
 * Read a small JSON file the supervisor or a command keeps for the page; null when it is absent or not
 * a JSON object (it may be being replaced, or be left over from a crash).
 * @param {string} file
 * @returns {object | null}
 */
function readLooseJson(file) {
  const text = readTextIfExists(file)
  if (text === null) return null
  try {
    const value = JSON.parse(text)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

/**
 * What an activity is, in plain words.
 * @param {string} kind
 * @returns {string}
 */
export function activityWords(kind) {
  return Object.hasOwn(ACTIVITY_WORDS, kind) ? ACTIVITY_WORDS[kind] : 'busy'
}

/**
 * Whether a runner is a frontier runner (`runners.<name>.frontier`).
 * @param {object} config
 * @param {string | null | undefined} runner
 * @returns {'frontier' | 'local'}
 */
export function runnerKind(config, runner) {
  return typeof runner === 'string' && config.runners?.[runner]?.frontier === true ? 'frontier' : 'local'
}

/**
 * `activity.json`, when the process that wrote it is still alive (section 10.2).
 * @param {object} ctx
 * @returns {{ pid: number, tick: number | null, updatedAt: string | null, activities: object[] } | null}
 *   null when the file is absent, unreadable or stale
 */
export function readActivity(ctx) {
  const record = readLooseJson(ctx.paths.activity())
  if (record === null || !Number.isInteger(record.pid) || !pidAlive(record.pid)) return null
  return {
    pid: record.pid,
    tick: Number.isInteger(record.tick) ? record.tick : null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    activities: Array.isArray(record.activities) ? record.activities.filter(isObject) : [],
  }
}

/**
 * The commands waiting for the supervisor lock now: the files under `waiting/` whose process is alive
 * and, where both are known, started when the file says (section 10.2).
 * @param {object} ctx
 * @returns {{ pid: number, command: string | null, since: string | null }[]} oldest first
 */
export function liveWaiting(ctx) {
  let names
  try {
    names = readdirSync(ctx.paths.waitingDir())
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    const record = readLooseJson(join(ctx.paths.waitingDir(), name))
    if (record === null || !Number.isInteger(record.pid)) continue
    const info = processInfo(record.pid)
    if (!info.alive) continue
    if (typeof record.pidStartedAt === 'string' && info.startToken !== null && info.startToken !== record.pidStartedAt) continue
    out.push({ pid: record.pid, command: typeof record.command === 'string' ? record.command : null, since: typeof record.since === 'string' ? record.since : null })
  }
  return out.sort((a, b) => String(a.since).localeCompare(String(b.since)))
}

/**
 * The last rendered lines of a worker's live stream, as `ratchet watch` shows them.
 * @param {string} file `worker.out` of the attempt
 * @param {number} [lines]
 * @returns {{ lines: string[], toolCalls: number, partial: boolean } | null} `partial`: the stream was too
 *   long to read whole, so `toolCalls` counts only its end; null when there is no stream yet
 */
export function streamTail(file, lines = STREAM_LINES) {
  const chunk = workerLines(file, -STREAM_BYTES)
  if (chunk === null) return null
  const rendered = renderStream(chunk.text)
  return { lines: rendered.lines.slice(-lines), toolCalls: rendered.toolCalls, partial: chunk.partial }
}

/**
 * The stream of one worker, with its work budget.
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number, runner: string | null }} worker
 * @param {object[]} events journal events
 * @returns {object | null}
 */
function workerStream(ctx, { taskId, attempt, runner }, events) {
  let file
  try {
    file = join(ctx.paths.evidenceDir(taskId, attempt), 'worker.out')
  } catch {
    return null
  }
  const tail = streamTail(file)
  if (tail === null) return null
  const budget = typeof runner === 'string' ? workBudget(ctx, { runner, events }) : null
  return { ...tail, toolBudget: budget?.toolCalls ?? null }
}

/**
 * What is happening now: the activities of `activity.json`, or, without a live one, the workers of the
 * running tasks while a live tick holds the lock; and the lock holder.
 * @param {object} ctx
 * @param {{ tasks: object[], events: object[] }} facts
 * @returns {object}
 */
function nowSection(ctx, { tasks, events }) {
  const titles = new Map(tasks.map((task) => [task.id, task.title]))
  const lock = readLock(ctx)
  const holder = lock === null ? null : {
    pid: lock.pid,
    mode: lock.mode ?? null,
    startedAt: lock.startedAt ?? null,
    alive: pidAlive(lock.pid),
    words: lock.mode === 'tick' ? "ratchet's regular run" : 'a ratchet command',
  }
  const activity = readActivity(ctx)
  const describe = (entry) => {
    const taskId = typeof entry.taskId === 'string' ? entry.taskId : null
    const attempt = Number.isInteger(entry.attempt) ? entry.attempt : null
    const runner = typeof entry.runner === 'string' ? entry.runner : null
    const where = typeof entry.where === 'string' ? entry.where : null
    const kind = typeof entry.kind === 'string' ? entry.kind : 'unknown'
    return {
      id: typeof entry.id === 'string' ? entry.id : `${kind}-${taskId ?? ''}`,
      kind,
      words: activityWords(kind),
      where,
      place: activityPlace(where),
      taskId,
      title: taskId === null ? null : titles.get(taskId) ?? null,
      attempt,
      runner,
      runnerKind: runner === null ? null : runnerKind(ctx.config, runner),
      startedAt: typeof entry.startedAt === 'string' ? entry.startedAt : null,
      detail: typeof entry.detail === 'string' ? entry.detail : null,
      stream: kind === 'worker' && taskId !== null && attempt !== null ? workerStream(ctx, { taskId, attempt, runner }, events) : null,
    }
  }
  if (activity !== null) {
    return { source: 'activity', pid: activity.pid, updatedAt: activity.updatedAt, activities: activity.activities.map(describe), lock: holder }
  }
  if (holder !== null && holder.alive && holder.mode === 'tick') {
    const workers = runningAttempts(ctx, { tasks, events }).map((entry) => describe({ kind: 'worker', taskId: entry.taskId, attempt: entry.attempt, runner: entry.runner, startedAt: entry.startedAt }))
    return { source: workers.length > 0 ? 'ledger' : 'none', pid: null, updatedAt: null, activities: workers, lock: holder }
  }
  return { source: 'none', pid: null, updatedAt: null, activities: [], lock: holder }
}

/**
 * Why the supervisor is halted, or null when `HALT` does not exist.
 * @param {object} ctx
 * @param {object | null} state
 * @returns {{ reason: string, at: string | null } | null}
 */
function haltOf(ctx, state) {
  const text = readTextIfExists(ctx.paths.halt())
  if (text === null) return null
  try {
    const stored = JSON.parse(text)
    if (isObject(stored) && typeof stored.reason === 'string') return { reason: stored.reason, at: typeof stored.at === 'string' ? stored.at : null }
  } catch {
    // A sentinel created by hand holds whatever its author put there.
  }
  if (state?.halted && typeof state.halted.reason === 'string') return { reason: state.halted.reason, at: state.halted.at ?? null }
  return { reason: text.trim() === '' ? 'stopped by hand' : text.trim().slice(0, 500), at: null }
}

/**
 * The tries of a window, newest first: from the ledger's attempt records, the running leases and the
 * journal's `attempt.start` and `attempt.end` (tool calls, run time).
 * @param {object} ctx
 * @param {{ tasks: object[], events: object[], since: number }} facts
 * @returns {object[]}
 */
export function timeline(ctx, { tasks, events, since }) {
  const starts = new Map()
  const ends = new Map()
  for (const event of events) {
    const key = `${event.taskId}#${event.attempt}`
    if (event.type === 'attempt.start') starts.set(key, event)
    else if (event.type === 'attempt.end') {
      const seen = ends.get(key) ?? { toolCalls: 0, ms: 0 }
      seen.toolCalls += Number.isFinite(event.toolCalls) ? event.toolCalls : 0
      seen.ms += Number.isFinite(event.ms) ? event.ms : 0
      ends.set(key, seen)
    }
  }
  const out = []
  const result = (outcome) => {
    if (outcome === 'accepted' || outcome === 'satisfied') return 'done'
    if (outcome === 'verify-held') return 'waiting'
    if (['no-change', 'gate-fail', 'tamper-reject', 'scope-violation', 'too-large', 'not-improved', 'trespass', 'verify-fail', 'integration-conflict'].includes(outcome)) return 'failed'
    return 'other'
  }
  for (const task of tasks) {
    for (const record of task.attempts ?? []) {
      const end = timeOf(record.endedAt) ?? timeOf(record.startedAt)
      if (end === null || end < since) continue
      const key = `${task.id}#${record.n}`
      out.push({
        taskId: task.id,
        title: task.title,
        attempt: record.n,
        runner: record.runner ?? null,
        runnerKind: runnerKind(ctx.config, record.runner),
        startedAt: record.startedAt ?? null,
        endedAt: record.endedAt ?? null,
        outcome: record.outcome,
        result: result(record.outcome),
        words: outcomeWords(record),
        toolCalls: ends.get(key)?.toolCalls ?? null,
        ms: ends.get(key)?.ms ?? null,
      })
    }
    if (task.status === 'running' && isObject(task.lease) && Number.isInteger(task.lease.attempt)) {
      const start = starts.get(`${task.id}#${task.lease.attempt}`)
      out.push({
        taskId: task.id,
        title: task.title,
        attempt: task.lease.attempt,
        runner: start?.runner ?? null,
        runnerKind: runnerKind(ctx.config, start?.runner),
        startedAt: start?.ts ?? task.lease.startedAt ?? null,
        endedAt: null,
        outcome: null,
        result: 'running',
        words: 'running now',
        toolCalls: null,
        ms: null,
      })
    }
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, TIMELINE_MAX)
}

/**
 * Who did the work: tries, tool calls, output tokens, worker time and accepted changes by runner kind,
 * from `attempt.end` (a late verification's second event adds its acceptance, not another try).
 * @param {object} config
 * @param {object[]} events journal events
 * @param {{ since: number | null }} window null: the whole retained journal
 * @returns {{ local: object, frontier: object, localShare: { toolCalls: number | null, outputTokens: number | null, accepted: number | null } }}
 */
export function runnerShare(config, events, { since }) {
  const blank = () => ({ attempts: 0, toolCalls: 0, outputTokens: 0, ms: 0, accepted: 0 })
  const totals = { local: blank(), frontier: blank() }
  const counted = new Set()
  for (const event of events) {
    if (event.type !== 'attempt.end') continue
    const at = timeOf(event.ts)
    if (since !== null && (at === null || at < since)) continue
    const row = totals[runnerKind(config, event.runner)]
    const key = `${event.taskId}#${event.attempt}`
    if (!counted.has(key) && event.resumed !== true && event.reconciled !== true) {
      counted.add(key)
      row.attempts += 1
    }
    row.toolCalls += Number.isFinite(event.toolCalls) ? event.toolCalls : 0
    row.outputTokens += Number.isFinite(event.outputTokens) ? event.outputTokens : 0
    row.ms += Number.isFinite(event.ms) ? event.ms : 0
    if (event.outcome === 'accepted') row.accepted += 1
  }
  const share = (pick) => {
    const all = pick(totals.local) + pick(totals.frontier)
    return all === 0 ? null : Math.round((pick(totals.local) / all) * 1000) / 1000
  }
  return { ...totals, localShare: { toolCalls: share((row) => row.toolCalls), outputTokens: share((row) => row.outputTokens), accepted: share((row) => row.accepted) } }
}

/**
 * The headline of the page: one state and its words.
 * @param {{ halted: object | null, paused: boolean, now: string[] }} stops
 * @param {object} now from `nowSection`
 * @returns {{ state: 'stopped' | 'paused' | 'working' | 'busy' | 'idle', words: string }}
 */
function headline(stops, now) {
  if (stops.halted !== null) return { state: 'stopped', words: 'Stopped: ratchet stopped all work' }
  if (now.activities.length > 0) {
    const first = now.activities[0]
    const more = now.activities.length > 1 ? ` (and ${now.activities.length - 1} more)` : ''
    return { state: 'working', words: `Working: ${first.words}${first.place ? ` on ${first.place}` : ''}${more}` }
  }
  if (stops.paused) return { state: 'paused', words: 'Paused: no new work starts until you resume it' }
  if (now.lock?.alive) return { state: 'busy', words: `Busy: ${now.lock.words} is between steps` }
  if (stops.now.length > 0) return { state: 'stopped', words: 'No new work starts now' }
  return { state: 'idle', words: 'Idle: waiting for the next regular run' }
}

/**
 * The document of `GET /api/state` (section 10.2). Read-only: nothing is written, no lock is taken and
 * no configured command runs.
 * @param {object} ctx
 * @param {{ metrics?: object | null, pending?: Set<string> | null, facts?: ReturnType<typeof reportInputs> }} [options] `metrics` from `computeMetrics` (for `localBusy`); the
 *   caller computes it, since it reads git
 * @returns {object}
 */
export function pageState(ctx, { metrics = null, pending = null, facts = reportInputs(ctx) } = {}) {
  const nowMs = facts.now
  const since = nowMs - WINDOW_MS
  const { tasks, events, state, open, standing } = facts
  const report = progressReport(ctx, { sinceHours: 24, pending, facts })
  const holdsNow = standing.holds
  const noticesNow = standing.notices
  const stops = {
    paused: exists(ctx.paths.pause()),
    halted: haltOf(ctx, state),
    holds: holdsNow.map((hold) => ({ kind: hold.kind, words: stopWords(hold.kind, hold.reason), since: hold.since ?? null })),
    notices: noticesNow.map((notice) => ({ kind: notice.kind, words: noticeWords(notice.kind, notice.reason), since: notice.since ?? null })),
    now: report.stopped?.now ?? [],
  }
  const titles = new Map(tasks.map((task) => [task.id, task.title]))
  const questions = activeEscalations(ctx, tasks, open).map((escalation) => ({
    id: escalation.id,
    kind: escalation.kind,
    about: QUESTION_WORDS[escalation.kind] ?? 'An issue for the run operator',
    taskId: escalation.taskId ?? null,
    taskTitle: escalation.taskId ? titles.get(escalation.taskId) ?? null : null,
    question: escalation.question,
    recommendation: escalation.recommendation || null,
    createdAt: escalation.createdAt ?? null,
    command: `ratchet decide ${escalation.id} "<your answer>"`,
  }))
  const now = nowSection(ctx, { tasks, events })
  const budget = budgetOn(state.budget, budgetDay(ctx))
  const limits = ctx.config.budget?.frontier ?? {}
  return {
    version: 1,
    at: new Date(nowMs).toISOString(),
    project: basename(ctx.repo),
    headline: report.discovery && report.stopped.now.some((s) => s.includes('planned client')) ? { state: 'waiting', words: 'Planning: waiting for your review' } : headline(stops, now),
    summary: progressHeadline(report),
    progress: report,
    stops,
    questions,
    now,
    waiting: liveWaiting(ctx),
    timeline: { since: new Date(since).toISOString(), tries: timeline(ctx, { tasks, events, since }) },
    share: {
      last24h: runnerShare(ctx.config, events, { since }),
      allTime: runnerShare(ctx.config, events, { since: null }),
      frontierToday: {
        day: budget.day,
        calls: budget.frontierCalls,
        usd: budget.frontierUsd,
        maxCalls: Number.isFinite(limits.maxCallsPerDay) ? limits.maxCallsPerDay : null,
        maxUsd: Number.isFinite(limits.maxUsdPerDay) ? limits.maxUsdPerDay : null,
      },
    },
    stoppedForHuman: facts.stoppedForHuman,
    localBusy: isObject(metrics?.last24h?.localBusy) ? metrics.last24h.localBusy : null,
    review: { waiting: tasks.filter((task) => task.status === 'accepted').length },
  }
}

/**
 * Whether a host to listen on is a wildcard address (every interface).
 * @param {string} host
 * @returns {boolean}
 */
export function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::' || host === '[::]' || host === ''
}

/**
 * The `Host` header values a server listening on `host` accepts: every one on a wildcard address,
 * otherwise the address itself and this machine's loopback names (section 10.2: DNS rebinding).
 * @param {string} host
 * @returns {((header: string | undefined) => boolean)}
 */
export function hostCheck(host) {
  if (isWildcardHost(host)) return () => true
  const allowed = new Set(['localhost', '127.0.0.1', '::1', host.replace(/^\[|\]$/g, '').toLowerCase()])
  return (header) => {
    if (typeof header !== 'string' || header === '') return false
    const name = header.startsWith('[') ? header.slice(1, header.indexOf(']')) : header.replace(/:\d+$/, '')
    return allowed.has(name.toLowerCase())
  }
}

/**
 * The addresses on the local network a page served on every interface can be opened at.
 * @param {number} port
 * @returns {string[]}
 */
export function lanUrls(port) {
  const urls = []
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) urls.push(`http://${entry.address}:${port}/`)
    }
  }
  return urls
}

/**
 * Start the progress page server.
 * @param {object} options
 * @param {() => Promise<object>} options.state builds the `/api/state` document (a fresh read of the
 *   project each time)
 * @param {number} [options.port] 0: any free port
 * @param {string} [options.host]
 * @param {(level: string, message: string) => void} [options.log]
 * @returns {Promise<{ server: import('node:http').Server, port: number, host: string, close(): Promise<void> }>}
 * @throws {RatchetError} `E_PRECONDITION_PORT` (exit 3) when the address is in use or cannot be used
 */
export async function startServer({ state, artifact = null, port = DEFAULT_SERVE_PORT, host = DEFAULT_SERVE_HOST, log = () => {} }) {
  const html = pageHtml()
  const hashes = pageScriptHashes()
  const policy = [
    "default-src 'none'",
    `script-src '${hashes.script}'`,
    `style-src '${hashes.style}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
  const hostAllowed = hostCheck(host)
  const send = (response, status, type, body, extra = {}) => {
    response.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extra,
    })
    response.end(body)
  }
  const server = createServer(async (request, response) => {
    try {
      if (!hostAllowed(request.headers.host)) return send(response, 403, 'text/plain; charset=utf-8', 'This page answers only on the address it was started with.\n')
      if (request.method !== 'GET') return send(response, 405, 'text/plain; charset=utf-8', 'The progress page is read-only: only GET is allowed.\n', { Allow: 'GET' })
      const path = new URL(request.url ?? '/', 'http://page.invalid').pathname
      if (path === '/') return send(response, 200, 'text/html; charset=utf-8', html, { 'Content-Security-Policy': policy })
      const preview = /^\/api\/discovery\/artifact\/([a-f0-9]{64})\/([a-f0-9]{64})$/.exec(path)
      if (preview && artifact) {
        const file = await artifact(preview[1], preview[2])
        if (!file) return send(response, 404, 'text/plain', 'Preview unavailable or changed.')
        return send(response, 200, file.type, file.body, { 'Content-Disposition': `inline; filename="${file.filename}"`, 'Content-Security-Policy': "sandbox; default-src 'none'", 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, max-age=31536000, immutable' })
      }
      if (path === '/api/state') {
        try {
          return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(await state()))
        } catch (error) {
          log('warn', `the progress page state could not be read: ${error?.message ?? error}`)
          return send(response, 500, 'application/json; charset=utf-8', JSON.stringify({ error: { code: error?.code ?? 'E_INTERNAL', message: String(error?.message ?? error) } }))
        }
      }
      return send(response, 404, 'text/plain; charset=utf-8', 'Not found. The page is at /.\n')
    } catch (error) {
      log('warn', `the progress page request failed: ${error?.message ?? error}`)
      if (!response.headersSent) send(response, 500, 'text/plain; charset=utf-8', 'internal error\n')
      else response.destroy()
    }
  })
  await new Promise((resolvePromise, reject) => {
    const failed = (error) => {
      server.removeListener('listening', listening)
      reject(new RatchetError('E_PRECONDITION_PORT', error.code === 'EADDRINUSE'
        ? `${host}:${port} is already in use (is "ratchet serve" already running?); pass --port to choose another port`
        : `cannot listen on ${host}:${port}: ${error.message}`, { host, port, cause: error.code ?? null }))
    }
    const listening = () => {
      server.removeListener('error', failed)
      resolvePromise()
    }
    server.once('error', failed)
    server.once('listening', listening)
    server.listen(port, host)
  })
  const address = server.address()
  return {
    server,
    port: typeof address === 'object' && address !== null ? address.port : port,
    host,
    close: () => new Promise((resolvePromise) => {
      server.closeAllConnections?.()
      server.close(() => resolvePromise())
    }),
  }
}
