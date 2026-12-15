/**
 * The approved goal (DESIGN.md section 6.1 step 3).
 *
 * `ratchet goal approve` pins the SHA-256 of `GOAL.md` in `goal.lock.json` and keeps the approved text
 * as `sealed/GOAL.md`. The copy needs no manifest entry: it counts only while its hash is the lock's.
 *
 * With `goal.onEdit: "keep-approved"` a `GOAL.md` edited after approval is not an integrity violation
 * while the copy is valid: work goes on under the approved text, which every prompt reads, and the notice
 * `goal-edited` is set until the human approves the new text or puts the old one back.
 */
import { isObject } from './records.mjs'
import { readFileSync } from 'node:fs'
import { isRatchetError } from './errors.mjs'
import { fileType, readJsonIfExists, sha256, writeAtomic } from './fsx.mjs'

/** @returns {Buffer | null} the bytes of a regular file, or null */
function bytesOf(file) {
  return fileType(file) === 'file' ? readFileSync(file) : null
}

/**
 * Where the goal stands.
 *
 * | `state` | Meaning |
 * |---|---|
 * | `approved` | `GOAL.md` is the approved text |
 * | `edited` | `GOAL.md` differs from the approved text, and the approved copy is valid; `text` is the copy |
 * | `problem` | no usable approved goal: `reason` says why (the tick halts on it) |
 *
 * `edited` is reported only with `goal.onEdit: "keep-approved"`; with `"halt"` an edit is a `problem`.
 *
 * @param {object} ctx
 * @returns {{ state: 'approved' | 'edited' | 'problem', reason: string, text: string | null, sha256: string | null }}
 *   `text`: the approved goal (null for `problem`); `sha256`: the approved hash, when the lock names one
 */
export function goalStatus(ctx) {
  let lock
  try {
    lock = readJsonIfExists(ctx.paths.goalLock(), null)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    return { state: 'problem', reason: 'goal.lock.json is not valid JSON', text: null, sha256: null }
  }
  if (!isObject(lock) || typeof lock.sha256 !== 'string') return { state: 'problem', reason: 'goal.lock.json does not pin a hash', text: null, sha256: null }
  const approved = lock.sha256
  const current = bytesOf(ctx.paths.goal())
  if (current !== null && sha256(current) === approved) return { state: 'approved', reason: '', text: current.toString('utf8'), sha256: approved }
  const changed = current === null ? 'GOAL.md is missing' : 'GOAL.md was changed after "ratchet goal approve"'
  if (ctx.config.goal.onEdit !== 'keep-approved') return { state: 'problem', reason: changed, text: null, sha256: approved }
  const copy = bytesOf(ctx.paths.sealedCopy('GOAL.md'))
  if (copy === null || sha256(copy) !== approved) {
    return { state: 'problem', reason: `${changed}, and there is no approved copy to keep working from`, text: null, sha256: approved }
  }
  return { state: 'edited', reason: `${changed}; work goes on under the approved goal until "ratchet goal approve"`, text: copy.toString('utf8'), sha256: approved }
}

/**
 * The text every prompt uses as the goal: the approved goal when there is one, else `GOAL.md` as it is
 * (a project whose goal was never approved; the tick refuses to run then).
 * @param {object} ctx
 * @returns {string}
 */
export function approvedGoalText(ctx) {
  const status = goalStatus(ctx)
  if (status.text !== null) return status.text
  return bytesOf(ctx.paths.goal())?.toString('utf8') ?? ''
}

/**
 * Keep `bytes` as the approved copy (`goal approve`, and tick step 3 for a goal approved before copies
 * existed). Writes nothing when the copy already holds them.
 * @param {object} ctx
 * @param {Buffer} bytes the approved text
 * @returns {boolean} whether the copy was written
 */
export function keepApprovedCopy(ctx, bytes) {
  const file = ctx.paths.sealedCopy('GOAL.md')
  const existing = bytesOf(file)
  if (existing !== null && existing.equals(bytes)) return false
  writeAtomic(file, bytes)
  return true
}

/**
 * Tick step 3: when `GOAL.md` is the approved text, make sure the approved copy holds it.
 * @param {object} ctx
 * @returns {boolean} whether the copy was written
 */
export function refreshApprovedCopy(ctx) {
  const status = goalStatus(ctx)
  if (status.state !== 'approved') return false
  const bytes = bytesOf(ctx.paths.goal())
  return bytes !== null && sha256(bytes) === status.sha256 ? keepApprovedCopy(ctx, bytes) : false
}
