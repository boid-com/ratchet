/**
 * What the guidance check and the composer need to know about a project and a task, read through the
 * project's read-only file reader and live index (never by running Ratchet).
 *
 * - The held-out files of the task's reviewer checks: their names only (`heldout/<task>/<check>/…`), never
 *   their content.
 * - The reviewer's checks and findings (`evidence/<task>/<n>/verify.json`), to warn about quoting them.
 * - The runner preset of the worker running the task now, to say whether it can read a message at its next
 *   step (CORE-3: `dsh` and `claude` workers can), decided from what Ratchet itself decides it from.
 * - The receipt the runner writes the moment it gives a message to that worker (`<io>/inbox/<G>.delivered`),
 *   so the composer can say "read" at once rather than when Ratchet collects the run (DESIGN §11.5).
 */
import { join } from 'node:path'
import type { GuidanceTarget } from '@ratchet-ui/shared'
import type { ProjectContext, ReadonlyFiles } from '../module.ts'
import { stateLayout, TASK_ID } from '../ratchet/paths.ts'
import { readConfig } from '../ratchet/read/config.ts'
import { receiptTime, workerInboxes } from '../ratchet/read/inbox.ts'
import { decodeJson } from '../ratchet/read/records.ts'
import { otherSpellings } from '../ratchet/spellings.ts'
import { type LintFacts, QUOTE_MIN_CHARS } from './lint.ts'

/** Fields of `verify.json` that name things rather than say what the reviewer found. */
const NOT_FINDINGS = new Set(['taskId', 'candidate', 'runner', 'at', 'decision', 'verdict', 'source'])
/** At most this many files of a check's held-out directory are named (they are a handful in practice). */
const HELDOUT_MAX_FILES = 500

export async function lintFacts(context: ProjectContext, target: GuidanceTarget): Promise<LintFacts> {
  const { repo, stateDir } = context.project
  // Ratchet's monitor also matches the real paths of a project reached through a symlink.
  const spellings = await otherSpellings(context.project)
  if (target.kind !== 'task' || !TASK_ID.test(target.taskId)) {
    return { repo, stateDir, spellings, heldout: [], reviewerChecks: [], reviewerOutputs: [] }
  }
  const view = context.index.task(target.taskId)
  const reviewerChecks = (view?.task.extraChecks ?? [])
    .filter((check) => check.origin === 'verifier')
    .map((check) => ({ id: check.id, cmd: check.cmd }))
  const heldout: string[] = []
  for (const check of reviewerChecks) {
    heldout.push(...(await filesUnder(context.files, join(stateDir, 'heldout', target.taskId, check.id))))
  }
  const layout = stateLayout(stateDir)
  const reviewerOutputs: string[] = []
  for (const attempt of view?.attempts ?? []) {
    const bytes = await context.files.read(join(layout.evidenceDir(target.taskId, attempt.n), 'verify.json'))
    if (bytes === null) continue
    const decoded = decodeJson(bytes)
    if (decoded.ok) reviewerOutputs.push(...findings(decoded.value))
  }
  return { repo, stateDir, spellings, heldout, reviewerChecks, reviewerOutputs }
}

/**
 * The runner preset of the worker running the task now (`dsh`, `claude`, `command`, …), or null. Decided as
 * Ratchet's `task tell` decides whether a message is live (DESIGN §11.5): the worker `activity.json` names, with
 * its I/O directory, on the try the task's lease is on, and its inbox there. Not the live view's activities:
 * while a try is being set up, before `activity.json` names its worker, the view stands one in for the leased
 * task, and a message sent then is not live for Ratchet (it goes into a brief, or waits for the next try).
 */
export async function runningPreset(context: ProjectContext, taskId: string): Promise<string | null> {
  const lease = context.index.task(taskId)?.task.lease ?? null
  if (lease === null) return null
  const layout = stateLayout(context.project.stateDir)
  const worker = workerInboxes(await context.files.read(layout.activity)).find(
    (entry) => entry.taskId === taskId && entry.attempt === lease.attempt,
  )
  if (worker === undefined || worker.runner === null) return null
  // Ratchet makes the inbox before it names the worker; one that is not there (or not readable) takes nothing.
  const inbox = await context.files.stat(worker.inbox).catch(() => null)
  if (inbox === null || !inbox.isDirectory) return null
  const config = readConfig(await context.files.read(layout.config))
  return config.facts.runners[worker.runner]?.preset ?? null
}

/** Paths of the files under `dir`, relative to it, depth first; empty when it does not exist. */
async function filesUnder(files: ReadonlyFiles, dir: string, prefix = ''): Promise<string[]> {
  const names = await files.list(dir)
  if (names === null) return []
  const out: string[] = []
  for (const name of [...names].sort()) {
    if (out.length >= HELDOUT_MAX_FILES) break
    const path = join(dir, name)
    const stat = await files.stat(path)
    if (stat?.isDirectory) out.push(...(await filesUnder(files, path, `${prefix}${name}/`)))
    else if (stat?.isFile) out.push(`${prefix}${name}`)
  }
  return out
}

/** The reviewer's own words in a `verify.json`: every string long enough to be quoted. */
function findings(value: unknown, key = ''): string[] {
  if (NOT_FINDINGS.has(key)) return []
  if (typeof value === 'string') return value.length >= QUOTE_MIN_CHARS ? [value] : []
  if (Array.isArray(value)) return value.flatMap((item) => findings(item))
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([name, inner]) => findings(inner, name))
  }
  return []
}

/**
 * The receipt of message `guidanceId` in the inbox of the worker running `taskId` now: the try it is in and when
 * the runner gave it the message. Null when no worker runs the task, the receipt is not there (yet), or it is not
 * one (another id, no time, too big). Ratchet records the same receipt as `guidance.delivered` when it collects
 * the run, so this only says it sooner.
 */
export async function liveReceipt(
  context: ProjectContext,
  taskId: string,
  guidanceId: string,
): Promise<{ attempt: number; deliveredAt: string } | null> {
  const activity = await context.files.read(stateLayout(context.project.stateDir).activity)
  const worker = workerInboxes(activity).find((entry) => entry.taskId === taskId)
  if (worker === undefined) return null
  const deliveredAt = await receiptTime(context.files, worker.inbox, guidanceId)
  return deliveredAt === null ? null : { attempt: worker.attempt, deliveredAt }
}
