/** Reconcile completed work, settle dependencies and collect abandoned work safely under the lock. */
import { reachableAcceptances } from './acceptance-history.mjs'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { rollBudgetDay } from './budget.mjs'
import { releaseFoundChecks } from './contract.mjs'
import { isRatchetError } from './errors.mjs'
import { openEscalation } from './escalations.mjs'
import { fileType, listDir, removeFile, removeRecursive, walkFiles } from './fsx.mjs'
import { indexTasks, loadTasks, settleDeadDependencies, transitionTask } from './ledger.mjs'
import { unparkDue } from './manager.mjs'
import { loadState } from './state.mjs'
import { pruneResults } from './test-runs.mjs'
import { catalogueOn } from './tests.mjs'

/** Statuses of a task whose evidence housekeeping never deletes (section 11, `gc`). */
export const EVIDENCE_KEPT_FOR = Object.freeze(['running', 'gated', 'accepted', 'blocked', 'failed'])

/** Outcomes after which a kept worker directory is of no use (`retention.keepFailedWorktrees`). */
const NOT_A_FAILURE = Object.freeze(['accepted', 'satisfied', 'verify-held'])

const WIP_REF = /^refs\/heads\/ratchet\/wip\/(.+)-a(\d+)$/

const WIP_PREFIX = 'refs/heads/ratchet/wip/'

const DAY_MS = 86_400_000

/**
 * The task and attempt a wip branch belongs to.
 * @param {string} ref a full ref name, `refs/heads/ratchet/wip/<id>-a<n>`
 * @returns {{ taskId: string, attempt: number } | null} null for any other ref
 */
export function parseWipRef(ref) {
  const match = WIP_REF.exec(ref)
  return match === null ? null : { taskId: match[1], attempt: Number(match[2]) }
}

/**
 * The escalation of a task that became `blocked` because a dependency was rejected or withdrawn
 * (section 6.2).
 * @param {object} task the blocked task
 * @param {Map<string, object>} byId
 * @returns {{ kind: 'task-blocked', taskId: string, question: string, recommendation: string, context: object }}
 */
export function dependencyEscalation(task, byId) {
  const dead = task.deps.filter((dep) => ['rejected', 'superseded'].includes(byId.get(dep)?.status))
  const named = dead.map((dep) => `${dep} (${byId.get(dep).status})`).join(', ')
  return {
    kind: 'task-blocked',
    taskId: task.id,
    question: `Task ${task.id} ("${task.title}") cannot run: it depends on ${named || 'a task that was rejected or withdrawn'}. Should it run without that dependency, or be withdrawn?`,
    recommendation: `A dependency that was rejected or withdrawn never completes. ratchet decide <this escalation's id> "<your ruling>" --retry runs this task without the dead dependencies; --supersede withdraws it.`,
    context: { reason: task.statusReason, dependencies: dead.map((dep) => ({ id: dep, status: byId.get(dep).status, statusReason: byId.get(dep).statusReason })) },
  }
}

/**
 * When a piece of evidence dates from: the end of its attempt as the ledger records it, else the newest
 * modification time of its files.
 * @param {string} dir an attempt's evidence directory
 * @param {object | null} record the attempt record, if the ledger has one
 * @returns {number | null} epoch milliseconds
 */
function evidenceTime(dir, record) {
  const recorded = Date.parse(record?.endedAt ?? record?.startedAt ?? '')
  if (Number.isFinite(recorded)) return recorded
  let newest = null
  const look = (path) => {
    try {
      const { mtimeMs } = lstatSync(path)
      newest = newest === null ? mtimeMs : Math.max(newest, mtimeMs)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  look(dir)
  for (const rel of walkFiles(dir)) look(join(dir, ...rel.split('/')))
  return newest
}

/**
 * Remove an attempt's evidence, keeping one file (the receipt an accepted task names). Sealed files are
 * removed through the integrity manifest.
 * @param {object} ctx
 * @param {string} dir
 * @param {string | null} keep absolute path of the file to keep, if it lies in `dir`
 * @returns {void}
 */
function removeEvidence(ctx, dir, keep) {
  const files = walkFiles(dir).map((rel) => join(dir, ...rel.split('/')))
  if (keep === null || !files.includes(keep)) {
    ctx.integrity.removeTree(dir)
    return
  }
  for (const file of files) {
    if (file === keep) continue
    if (ctx.integrity.covers(file)) ctx.integrity.remove(file)
    else removeFile(file)
  }
}

/**
 * Apply `retention.evidenceDays`: remove the evidence of attempts older than that, except the evidence
 * of a task that is `running`, `gated`, `accepted`, `blocked` or `failed`, and never a receipt named by
 * an `accepted.receipt`.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {string[]} what was removed, as `<taskId>/<attempt>`
 */
function sweepEvidence(ctx, tasks) {
  const limit = ctx.config.retention.evidenceDays * DAY_MS
  const now = ctx.clock.now().getTime()
  const byId = indexTasks(tasks)
  const removed = []
  const root = ctx.paths.evidenceRoot()
  for (const id of listDir(root)) {
    const taskDir = join(root, id)
    if (fileType(taskDir) !== 'dir') continue
    const task = byId.get(id) ?? null
    if (task !== null && EVIDENCE_KEPT_FOR.includes(task.status)) continue
    let receipt = null
    if (typeof task?.accepted?.receipt === 'string') {
      try {
        receipt = ctx.paths.fromStateRel(task.accepted.receipt)
      } catch (error) {
        if (!isRatchetError(error, 'E_USAGE_PATH')) throw error
      }
    }
    for (const name of listDir(taskDir)) {
      const dir = join(taskDir, name)
      if (fileType(dir) !== 'dir') continue
      const record = task === null || !/^\d+$/.test(name) ? null : task.attempts.find((entry) => entry.n === Number(name)) ?? null
      const at = evidenceTime(dir, record)
      if (at === null || now - at <= limit) continue
      removeEvidence(ctx, dir, receipt)
      if (listDir(dir).length === 0) removeRecursive(dir)
      removed.push(`${id}/${name}`)
    }
    if (listDir(taskDir).length === 0) removeRecursive(taskDir)
  }
  return removed
}

/**
 * Whether an attempt's wip branch is still needed: its task is `gated` on that attempt, or the attempt is
 * running under this supervisor's lock.
 * @param {object} task
 * @param {number} attempt
 * @param {string | null} token the token of the lock this process holds
 * @returns {boolean}
 */
function wipInUse(task, attempt, token) {
  if (task.status === 'gated') return task.attempts.findLast((entry) => entry.outcome === 'verify-held')?.n === attempt
  return task.status === 'running' && token !== null && task.lease?.lockToken === token && task.lease.attempt === attempt
}

/**
 * Remove every directory under the work root that no live lease names, and every `ratchet/wip/*` branch
 * that neither a live lease nor a gated task names (section 6.1 step 5). With
 * `retention.keepFailedWorktrees` the worker and I/O directories of an attempt that did not succeed stay
 * until `retention.evidenceDays` have passed.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {Promise<{ dirs: string[], refs: string[] }>} what was removed
 */
async function sweepWork(ctx, tasks) {
  const byId = indexTasks(tasks)
  const token = ctx.lock?.token ?? null
  const { keepFailedWorktrees, evidenceDays } = ctx.config.retention
  const now = ctx.clock.now().getTime()
  const live = (taskId, attempt) => {
    const task = byId.get(taskId)
    return task !== undefined && task.status === 'running' && token !== null && task.lease?.lockToken === token && task.lease.attempt === attempt
  }
  const keptFailure = (what) => {
    if (!keepFailedWorktrees || what.purpose !== 'worker' || what.taskId === null) return false
    const record = byId.get(what.taskId)?.attempts.find((entry) => entry.n === what.attempt)
    if (record === undefined || NOT_A_FAILURE.includes(record.outcome)) return false
    const ended = Date.parse(record.endedAt ?? '')
    return !Number.isFinite(ended) || now - ended <= evidenceDays * DAY_MS
  }
  const dirs = []
  for (const root of [ctx.paths.scratchRoot(), ctx.paths.ioRoot()]) {
    for (const name of listDir(root)) {
      const path = join(root, name)
      const what = ctx.paths.describeWorkDir(path)
      if (what !== null && what.taskId !== null && live(what.taskId, what.attempt)) continue
      if (what !== null && keptFailure(what)) continue
      removeRecursive(path)
      dirs.push(path)
    }
  }
  const refs = []
  for (const { ref, sha } of await ctx.git.listRefs(WIP_PREFIX)) {
    const parsed = parseWipRef(ref)
    const task = parsed === null ? undefined : byId.get(parsed.taskId)
    if (task !== undefined && wipInUse(task, parsed.attempt, token)) continue
    let deleted
    try {
      deleted = await ctx.git.deleteRef(ref, sha)
    } catch (error) {
      if (!isRatchetError(error, 'E_GIT')) throw error
      // Another git process holds the refs (packed-refs.lock): a later sweep removes the branch.
      ctx.log('warn', `${ref} could not be deleted now: ${error.message}`)
      continue
    }
    if (deleted.ok) refs.push(ref)
  }
  return { dirs, refs }
}

/**
 * The housekeeping sweep (tick step 5; `ratchet gc` runs it on demand, under the lock):
 *
 * - `accepted` tasks whose commit is reachable from `mainBranch` become `merged`;
 * - the budget day is rolled;
 * - a `ready` task whose dependency was rejected or withdrawn becomes `blocked` with one escalation, a
 *   `proposed` one `rejected` (section 6.2);
 * - every directory under the work root and every `ratchet/wip/*` branch that no live lease or gated
 *   task names is removed;
 * - `retention.evidenceDays` is applied.
 *
 * It starts no runner and no configured command except `notify.cmd` for an escalation it opens.
 *
 * @param {object} ctx the project context; the caller holds the supervisor lock
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ merged: string[], budgetRolled: boolean, blocked: string[], rejected: string[], escalations: object[],
 *   removedDirs: string[], removedRefs: string[], removedEvidence: string[] }>}
 */
export async function housekeeping(ctx, { state = null, signal = null } = {}) {
  // FLOW.md F11.3: results of days older than tests.results.keepDays go.
  if (catalogueOn(ctx.config)) pruneResults(ctx)
  const current = state ?? loadState(ctx)
  const report = { merged: [], budgetRolled: false, blocked: [], rejected: [], escalations: [], removedDirs: [], removedRefs: [], removedEvidence: [] }

  const main = await ctx.git.resolveRef(`refs/heads/${ctx.config.mainBranch}`)
  if (main !== null) {
    const queue = loadTasks(ctx).filter((task) => task.status === 'accepted' && typeof task.accepted?.commit === 'string')
    const included = await reachableAcceptances(ctx, queue.map((task) => task.accepted.commit), main)
    for (const task of queue) {
      if (!included.has(task.accepted.commit)) continue
      transitionTask(ctx, task.id, 'merged', { reason: 'reachable-from-main' })
      report.merged.push(task.id)
    }
  }

  report.budgetRolled = rollBudgetDay(ctx, { state: current }).rolled

  const changes = settleDeadDependencies(ctx)
  const afterSettlement = loadTasks(ctx)
  const byId = indexTasks(afterSettlement)
  for (const change of changes) {
    if (change.to !== 'blocked') {
      report.rejected.push(change.taskId)
      continue
    }
    report.blocked.push(change.taskId)
    report.escalations.push(await openEscalation(ctx, { ...dependencyEscalation(byId.get(change.taskId), byId), signal }))
  }
  // FLOW.md F15.3: tasks held for a check file that a sync or an accepted task has since brought.
  report.released = await releaseFoundChecks(ctx, { tip: current.integration, tasks: afterSettlement })

  // FLOW.md F22: parks whose time has come end.
  const tasks = unparkDue(ctx, loadTasks(ctx))
  const swept = await sweepWork(ctx, tasks)
  report.removedDirs = swept.dirs
  report.removedRefs = swept.refs
  report.removedEvidence = sweepEvidence(ctx, tasks)
  return report
}
