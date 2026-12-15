/**
 * What is running now (DESIGN.md section 9.10): `.ratchet/activity.json`, kept by the process that holds
 * the supervisor lock and replaced atomically whenever an activity starts or ends. Nothing decides on it
 * and the integrity manifest does not cover it; it is for the progress page and the person watching.
 *
 *   { "pid", "tick", "updatedAt", "activities": [{ "id", "kind", "taskId", "attempt", "runner", "where", "startedAt", "detail" }] }
 *
 * Writing it never fails the caller: a problem is logged once and the activity is still tracked.
 */
import { readFileSync } from 'node:fs'
import { writeAtomic } from './fsx.mjs'

/** The kinds of section 9.10. */
export const ACTIVITY_KINDS = Object.freeze([
  'worker', 'setup', 'check', 'regression', 'verify', 'integrate', 'baseline', 'audit', 'plan', 'split', 'sizing', 'canary', 'goal-check', 'coach', 'manager',
])

/** Per context: `{ list: Map<id, activity>, seq, tick, warned }`. */
const registry = new WeakMap()

function of(ctx) {
  let entry = registry.get(ctx)
  if (entry === undefined) {
    entry = { list: new Map(), seq: 0, tick: null, warned: false, written: false }
    registry.set(ctx, entry)
  }
  return entry
}

function write(ctx) {
  const entry = of(ctx)
  if (typeof ctx.paths?.activity !== 'function') return
  const document = {
    pid: process.pid,
    tick: entry.tick,
    updatedAt: ctx.clock.iso(),
    activities: [...entry.list.values()],
  }
  try {
    writeAtomic(ctx.paths.activity(), `${JSON.stringify(document, null, 2)}\n`)
    entry.written = true
  } catch (error) {
    if (!entry.warned) ctx.log('warn', `${ctx.paths.activity()} could not be written: ${error?.message ?? error}`)
    entry.warned = true
  }
}

/** The machine where Ratchet launches local processes, regardless of operating system. */
export const SUPERVISOR_HOST = "the supervisor's machine"

/**
 * Use an explicit location when set. A shell command can redirect work in ways Ratchet
 * cannot observe, so report the host that launched it rather than parsing shell text.
 * @param {object} ctx
 * @param {string | null} runner
 * @returns {string}
 */
export function whereForRunner(ctx, runner) {
  const definition = runner === null ? null : ctx.config.runners?.[runner]
  const label = typeof definition?.where === 'string' ? definition.where.trim() : ''
  return label || (definition?.frontier === true ? 'frontier' : SUPERVISOR_HOST)
}

/**
 * Note the tick number the activities belong to.
 * @param {object} ctx
 * @param {number | null} tick
 */
export function activityTick(ctx, tick) {
  of(ctx).tick = tick
}

/**
 * Record that an activity started; returns its id for `endActivity`.
 * @param {object} ctx
 * @param {{ kind: string, taskId?: string | null, attempt?: number | null, runner?: string | null, where?: string | null, detail?: string, io?: string | null }} activity
 *   `io`: a worker's I/O directory (section 11.5)
 * @returns {string}
 */
export function beginActivity(ctx, { kind, taskId = null, attempt = null, runner = null, where = null, detail = '', io = null }) {
  if (!ACTIVITY_KINDS.includes(kind)) throw new TypeError(`beginActivity: unknown kind ${JSON.stringify(kind)}`)
  const entry = of(ctx)
  entry.seq += 1
  const id = `a${entry.seq}`
  entry.list.set(id, {
    id, kind, taskId, attempt, runner, where: where ?? whereForRunner(ctx, runner), startedAt: ctx.clock.iso(), detail: String(detail ?? '').slice(0, 300),
    // Section 11.5: a worker's I/O directory, where its inbox is.
    ...(typeof io === 'string' ? { io } : {}),
  })
  write(ctx)
  return id
}

/**
 * Record that an activity ended. Unknown ids are ignored.
 * @param {object} ctx
 * @param {string | null} id
 */
export function endActivity(ctx, id) {
  if (id === null || id === undefined) return
  const entry = of(ctx)
  if (entry.list.delete(id)) write(ctx)
}

/**
 * Run `fn` as one activity.
 * @template T
 * @param {object} ctx
 * @param {Parameters<typeof beginActivity>[1]} activity
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withActivity(ctx, activity, fn) {
  const id = beginActivity(ctx, activity)
  try {
    return await fn()
  } finally {
    endActivity(ctx, id)
  }
}

/**
 * Forget every activity and write the empty file (the lock is about to be released).
 * @param {object} ctx
 */
export function clearActivity(ctx) {
  const entry = of(ctx)
  const had = entry.list.size > 0 || entry.written
  entry.list.clear()
  if (!had || typeof ctx.paths?.activity !== 'function') return
  // Another supervisor may hold the lock by now (this one lost it): its file is not ours to clear.
  try {
    const current = JSON.parse(readFileSync(ctx.paths.activity(), 'utf8'))
    if (current?.pid !== process.pid) return
  } catch {
    // Missing or unreadable: write the empty file.
  }
  write(ctx)
}
