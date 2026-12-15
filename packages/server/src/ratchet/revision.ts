import { createHash } from 'node:crypto'
import type { Bytes } from './read/records.ts'

/**
 * The revision of `DECISIONS.md` or `LESSONS.md`: the sha256 of its bytes, a missing file read as empty. The
 * Steer editor sends the revision its edit started from as the command's `seen`, and the queue refuses the
 * save when the file has changed since (another operator, an answer's ruling), as it does for tasks (NOW-3).
 */
export function directiveRevision(bytes: Bytes | null): string {
  return createHash('sha256')
    .update(bytes ?? new Uint8Array())
    .digest('hex')
}
