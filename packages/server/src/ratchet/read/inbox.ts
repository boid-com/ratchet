/**
 * A running worker's inbox (DESIGN §11.5), read through the project's read-only reader: where it is (in the
 * worker's I/O directory, which `activity.json` names and the interface's `Activity` does not carry) and the
 * receipt its runner writes the moment it gives the worker a message (`<inbox>/<G>.delivered`). Ratchet
 * journals the same receipt as `guidance.delivered` only when it collects the run, which on a long try is up
 * to an hour later; these say it at once.
 */
import { join } from 'node:path'
import type { JournalEvent } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../../module.ts'
import { type Bytes, decodeJson } from './records.ts'

export interface WorkerInbox {
  taskId: string
  attempt: number
  /** The runner's name in the configuration; null when the entry gives none. */
  runner: string | null
  /** `<io>/inbox`: under the work root, owned by the worker. */
  inbox: string
}

/** The longest receipt read (a few fields; anything bigger is not one). */
const RECEIPT_MAX_BYTES = 4096
const ISO_TIME_MAX_CHARS = 40

/** The inboxes of the workers `activity.json` names (its raw bytes); none when it cannot be read. */
export function workerInboxes(activity: Bytes | null): WorkerInbox[] {
  if (activity === null) return []
  const decoded = decodeJson(activity)
  if (!decoded.ok || decoded.value === null || typeof decoded.value !== 'object') return []
  const entries = (decoded.value as { activities?: unknown }).activities
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') return []
    const { kind, taskId, attempt, runner, io } = entry as Record<string, unknown>
    if (kind !== 'worker' || typeof taskId !== 'string' || typeof io !== 'string') return []
    if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) return []
    return [
      {
        taskId,
        attempt,
        runner: typeof runner === 'string' && runner !== '' ? runner : null,
        inbox: join(io, 'inbox'),
      },
    ]
  })
}

/**
 * When the runner gave the worker message `guidanceId`, from its receipt in `inbox`; null when there is no
 * receipt (yet), it is not one (another id, no time, too big), or the inbox is outside what this server may
 * read (Ratchet's own record says it later).
 */
export async function receiptTime(files: ReadonlyFiles, inbox: string, guidanceId: string): Promise<string | null> {
  let bytes: Buffer | null
  try {
    bytes = await files.read(join(inbox, `${guidanceId}.delivered`))
  } catch {
    return null
  }
  if (bytes === null || bytes.length > RECEIPT_MAX_BYTES) return null
  const receipt = decodeJson(bytes)
  if (!receipt.ok || receipt.value === null || typeof receipt.value !== 'object') return null
  const { id, deliveredAt } = receipt.value as { id?: unknown; deliveredAt?: unknown }
  if (id !== guidanceId || typeof deliveredAt !== 'string' || deliveredAt.length > ISO_TIME_MAX_CHARS) return null
  return Number.isFinite(Date.parse(deliveredAt)) ? deliveredAt : null
}

/**
 * Add a journal event to `told`: per task, the guidance ids `task tell` wrote to the inbox of a worker running
 * it (`task.told` with `live: true`). Only these messages' receipts count, as Ratchet counts only receipts of
 * the task's own entries: the worker owns its inbox and can write a receipt itself.
 */
export function noteLiveTold(told: Map<string, Set<string>>, event: JournalEvent): void {
  if (event.type !== 'task.told' || event.live !== true) return
  if (typeof event.taskId !== 'string' || typeof event.guidanceId !== 'string') return
  told.set(event.taskId, (told.get(event.taskId) ?? new Set<string>()).add(event.guidanceId))
}

/**
 * Of `inboxes`, those whose runner has already given the worker one of its task's live messages (`told`, see
 * `noteLiveTold`): the tries that are guided now (GDN-5), before Ratchet collects their run.
 */
export async function guidedInboxes(
  files: ReadonlyFiles,
  inboxes: readonly WorkerInbox[],
  told: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<WorkerInbox[]> {
  const guided: WorkerInbox[] = []
  for (const worker of inboxes) {
    for (const id of told.get(worker.taskId) ?? []) {
      if ((await receiptTime(files, worker.inbox, id)) === null) continue
      guided.push(worker)
      break
    }
  }
  return guided
}
