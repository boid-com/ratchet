/**
 * The project's goal as Ratchet holds it (DESIGN §6.1 step 3, `goal.mjs` goalStatus), read from its files
 * without running anything: `goal.lock.json` pins the sha256 of the approved text, kept as `sealed/GOAL.md`;
 * `GOAL.md` that differs from it is an edit nobody approved, and work goes on under the approved text. Pure.
 */
import type { GoalState } from '@ratchet-ui/shared'
import { type Bytes, decodeJson, textOf } from '../ratchet/read/records.ts'
import { directiveRevision } from '../ratchet/revision.ts'
import { redactText } from '../redact.ts'

export interface GoalFiles {
  goal: Bytes | null
  lock: Bytes | null
  /** `sealed/GOAL.md`, the approved copy. */
  sealed: Bytes | null
}

/** The hash and time `goal.lock.json` pins, or null when it pins none. */
function lockOf(bytes: Bytes | null): { sha256: string; approvedAt: string | null } | null {
  if (bytes === null) return null
  const decoded = decodeJson(bytes)
  if (!decoded.ok || decoded.value === null || typeof decoded.value !== 'object') return null
  const { sha256, approvedAt } = decoded.value as { sha256?: unknown; approvedAt?: unknown }
  if (typeof sha256 !== 'string') return null
  return { sha256, approvedAt: typeof approvedAt === 'string' ? approvedAt : null }
}

export function readGoal(files: GoalFiles, limit: number): GoalState {
  const lock = lockOf(files.lock)
  const revision = directiveRevision(files.goal)
  const text = (bytes: Bytes) => redactText(textOf(bytes))
  const pending = files.goal === null ? null : { text: text(files.goal) }
  if (lock !== null && files.goal !== null && revision === lock.sha256)
    return { approved: { text: text(files.goal), approvedAt: lock.approvedAt }, pending: null, limit, revision }
  if (lock !== null && files.sealed !== null && directiveRevision(files.sealed) === lock.sha256)
    return { approved: { text: text(files.sealed), approvedAt: lock.approvedAt }, pending, limit, revision }
  return { approved: null, pending, limit, revision }
}
