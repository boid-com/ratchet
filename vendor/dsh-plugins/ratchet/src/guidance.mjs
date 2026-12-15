/**
 * Guidance to a task (DESIGN.md section 11.5): the check of a message's text before it is stored, its
 * delivery to the inbox of a worker that runs now, and what the supervisor collects from that inbox after
 * the run. The task record (`task.guidance`, `ledger.addGuidance`) is the truth; the inbox only carries.
 */
import { realpathSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { writeAtomic } from './fsx.mjs'
import { heldoutPaths } from './gate.mjs'
import { GUIDANCE_CODE, pendingMessages, receipts, withdrawMessage, writeMessage } from './inbox.mjs'
import { loadTask, markGuidance } from './ledger.mjs'
import { isInside } from './paths.mjs'
import { readActivity } from './serve.mjs'

/** Runner presets whose running worker reads its inbox (section 11.5). */
export const LIVE_PRESETS = Object.freeze(['dsh', 'claude'])

/**
 * The preset of a runner whose running worker reads its inbox, or null (section 11.5). Such a try gets a
 * code when it is leased, and its brief announces guidance during the try.
 * @param {object} ctx
 * @param {string} runner a runner's name
 * @returns {string | null}
 */
export function livePreset(ctx, runner) {
  const preset = ctx.config.runners?.[runner]?.preset
  return LIVE_PRESETS.includes(preset) ? preset : null
}

/** A held-out file's name shorter than this is matched only by its whole path (`a.js` is too common a word). */
const NAME_MIN_CHARS = 6

/**
 * Why a guidance text may not be stored (section 11.5): it names what gets a worker killed by the
 * trespass monitor (the repository, the state directory, `/.ratchet`, `heldout`), or carries the
 * reviewer's evidence (a held-out file of this task, the command of one of its reviewer-added checks).
 * Compared without regard to case.
 * @param {object} ctx
 * @param {object | null} task the task record; null for guidance to the planner or the manager (section
 *   11.6), which has no held-out files or reviewer checks of its own
 * @param {string} text
 * @returns {string[]} empty when the text may be stored
 */
export function guidanceRefusals(ctx, task, text) {
  const folded = text.toLowerCase()
  const has = (needle) => needle !== '' && folded.includes(needle.toLowerCase())
  const out = []
  if (has(ctx.repo)) out.push('it names the repository’s path')
  if (has(ctx.stateDir)) out.push('it names the state directory’s path')
  if (has('/.ratchet')) out.push('it names the path component /.ratchet')
  if (has('heldout')) out.push('it contains the word "heldout"')
  if (task === null) return out
  for (const path of heldoutPaths(ctx, task)) {
    const name = basename(path)
    if (has(path) || (name.length >= NAME_MIN_CHARS && has(name))) {
      out.push('it names a held-out file of this task')
      break
    }
  }
  for (const check of task.extraChecks) {
    if (check.origin === 'verifier' && has(check.cmd.trim())) out.push(`it quotes the command of the reviewer's check ${check.id}`)
  }
  return out
}

/**
 * Put a guidance entry in the inbox of the try that runs the task now, when its runner reads one, with
 * the try's code from the task's lease: the code its brief announced, without which the runner does not
 * give the message.
 * @param {object} ctx
 * @param {object} task the task record as `addGuidance` wrote it
 * @param {{ id: string, text: string, at: string, by: string }} entry
 * @returns {boolean} whether a running worker will read it at its next step (`live`)
 */
export function deliverLive(ctx, task, entry) {
  const inbox = liveInbox(ctx, task)
  return inbox !== null && writeMessage(inbox, { ...entry, code: task.lease.guidanceCode })
}

/**
 * The inbox of the worker running the task now, when its runner reads one; else null.
 * @param {object} ctx
 * @param {object} task the task record
 * @returns {string | null}
 */
function liveInbox(ctx, task) {
  if (task.status !== 'running' || task.lease === null || !GUIDANCE_CODE.test(task.lease.guidanceCode ?? '')) return null
  const worker = readActivity(ctx)?.activities.find((activity) =>
    activity.kind === 'worker' && activity.taskId === task.id && activity.attempt === task.lease.attempt && typeof activity.io === 'string')
  if (worker === undefined) return null
  // activity.json is not sealed: the inbox must be where ratchet puts I/O directories, reached without a
  // link below the work root (the worker owns its I/O directory and could put a link in its place).
  if (!isInside(ctx.workRoot, worker.io)) return null
  if (livePreset(ctx, worker.runner) === null) return null
  const inbox = join(worker.io, 'inbox')
  return noLinkBelow(ctx.workRoot, inbox) ? inbox : null
}

/** Whether `path`, inside `root`, is reached without following a link below `root` (and exists). */
function noLinkBelow(root, path) {
  try {
    return realpathSync(path) === join(realpathSync(root), relative(root, path))
  } catch {
    return false
  }
}

/**
 * Take cleared entries out of the inbox of the worker running the task now, before its runner gives them
 * to the agent (`task tell --clear`, section 11.5).
 * @param {object} ctx
 * @param {object} task the task record
 * @param {readonly string[]} ids the entries just cleared
 * @returns {{ withdrawn: string[], tooLate: string[] }} `tooLate`: the agent already has them
 */
export function withdrawLive(ctx, task, ids) {
  const inbox = liveInbox(ctx, task)
  const out = { withdrawn: [], tooLate: [] }
  if (inbox === null) return out
  for (const id of ids) {
    const result = withdrawMessage(inbox, id)
    if (result === 'withdrawn') out.withdrawn.push(id)
    else if (result === 'delivered') out.tooLate.push(id)
  }
  return out
}

/**
 * After a worker's run, before anything else is decided about the attempt: record what the worker was
 * given from its inbox (section 11.5). Delivered entries become `delivered` in the task record; messages
 * and receipts are copied to `steer.jsonl`; `guidance.delivered` is journaled for each.
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number, inbox: string | null, code?: string | null, file: string }} options
 *   `code`: the try's code, which every message the worker was given carried; `file`: the attempt's
 *   `steer.jsonl`
 * @returns {number} how many messages the worker was given
 */
export function collectGuidance(ctx, { taskId, attempt, inbox, code = null, file }) {
  if (typeof inbox !== 'string') return 0
  const found = receipts(inbox)
  const waiting = pendingMessages(inbox)
  if (found.length === 0 && waiting.length === 0) return 0
  const entries = new Map((loadTask(ctx, taskId).guidance ?? []).map((entry) => [entry.id, entry]))
  // Only receipts for this task's own entries count; a time the receipt does not give is the collector's.
  const now = ctx.clock.iso()
  const delivered = found.filter((receipt) => entries.has(receipt.id)).map((receipt) => ({ ...receipt, deliveredAt: receipt.deliveredAt ?? now }))
  const line = (id, receipt) => {
    const entry = entries.get(id)
    return JSON.stringify({ id, text: entry?.text ?? null, by: entry?.by ?? null, at: entry?.at ?? null, deliveredAt: receipt?.deliveredAt ?? null, via: receipt?.via ?? null, toolUseId: receipt?.toolUseId ?? null, code: receipt === null ? null : code })
  }
  writeAtomic(file, `${[...delivered.map((receipt) => line(receipt.id, receipt)), ...waiting.map((message) => line(message.id, null))].join('\n')}\n`)
  if (delivered.length === 0) return 0
  const changed = markGuidance(ctx, taskId, delivered.map((receipt) => receipt.id), {
    state: 'delivered',
    from: ['pending', 'cleared'],
    attempt,
    deliveredAt: Object.fromEntries(delivered.map((receipt) => [receipt.id, receipt.deliveredAt])),
  })
  // An entry already in a brief, or already delivered, is not delivered again whatever a receipt says.
  for (const receipt of delivered.filter((one) => changed.includes(one.id))) {
    const call = receipt.toolUseId === undefined ? {} : { toolUseId: receipt.toolUseId }
    ctx.journal.append('guidance.delivered', { taskId, attempt, guidanceId: receipt.id, at: receipt.deliveredAt, via: receipt.via, ...call })
  }
  return changed.length
}
