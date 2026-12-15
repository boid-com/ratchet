/**
 * Cancelling one try (DESIGN.md section 11.9): the operator's request, a sentinel the run monitor of that
 * try checks, and its removal once the run it names has ended. The sentinel only asks, like `HALT`: it is
 * not sealed, and a request naming another attempt than the one running is ignored.
 */
import { exists, readJsonIfExists, removeFile, writeAtomic } from './fsx.mjs'
import { RatchetError } from './errors.mjs'
import { loadTask } from './ledger.mjs'
import { readActivity } from './serve.mjs'

/**
 * Ask the supervisor to stop the worker running task `taskId` now.
 * @param {object} ctx
 * @param {{ taskId: string, reason: string, hold: boolean, attempt?: number | null, actor?: object }} request
 *   `attempt`: the try the operator means, when they name one; `actor`: `by` and `request` (section 11.2),
 *   recorded as given
 * @returns {{ taskId: string, attempt: number, reason: string, hold: boolean, at: string }}
 * @throws {RatchetError} `E_TRANSITION` when no worker runs the task now, or the try it runs is not `attempt`
 */
export function requestCancel(ctx, { taskId, reason, hold, attempt: meant = null, actor = {} }) {
  const task = loadTask(ctx, taskId)
  const attempt = task.status === 'running' ? task.lease?.attempt ?? null : null
  const working = attempt !== null && (readActivity(ctx)?.activities ?? []).some((activity) =>
    activity.kind === 'worker' && activity.taskId === taskId && activity.attempt === attempt)
  if (!working) {
    throw new RatchetError('E_TRANSITION', `no worker runs task ${taskId} now (it is ${task.status}); only a running worker's try can be cancelled`, { taskId, status: task.status })
  }
  // The try the operator saw may have ended, and the next one started, before the request arrived.
  if (meant !== null && meant !== attempt) {
    throw new RatchetError('E_TRANSITION', `try ${meant} of task ${taskId} is not running now (try ${attempt} is); nothing was cancelled`, { taskId, attempt, meant })
  }
  const entry = { taskId, attempt, reason, hold, at: ctx.clock.iso(), ...actor }
  writeAtomic(ctx.paths.cancel(taskId), `${JSON.stringify(entry, null, 2)}\n`)
  return entry
}

/**
 * The operator's request to cancel try `attempt` of task `taskId`, or null.
 * @returns {{ reason: string, hold: boolean } | null}
 */
export function cancelRequest(ctx, taskId, attempt) {
  let entry = null
  try {
    entry = readJsonIfExists(ctx.paths.cancel(taskId), null)
  } catch {
    return null
  }
  if (entry === null || entry.attempt !== attempt || typeof entry.reason !== 'string') return null
  return { reason: entry.reason, hold: entry.hold === true }
}

/** Remove the request for try `attempt` once its run has ended (another attempt's request stays). */
export function clearCancel(ctx, taskId, attempt) {
  const file = ctx.paths.cancel(taskId)
  if (!exists(file)) return
  let entry = null
  try {
    entry = readJsonIfExists(file, null)
  } catch {
    entry = null
  }
  // A request that cannot be read, or that names an attempt before this one, is stale too.
  if (entry === null || !Number.isInteger(entry.attempt) || entry.attempt <= attempt) removeFile(file)
}
