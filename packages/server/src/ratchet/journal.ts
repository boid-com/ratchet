/**
 * Follow a project's journal (ARCHITECTURE §4.1): by byte offset and inode, whole lines only, with `seq`
 * continuity and rotation handling.
 *
 * How Ratchet writes it (`integrity.mjs` journalAppend, `journal.mjs` rotateFiles): one `write` of one whole
 * line, then fsync; when the file grows past `journal.maxBytes` it is renamed to `journal.1.jsonl` (the same
 * inode), older rotated files move up one number and the oldest beyond `journal.keep` are deleted; the new
 * `journal.jsonl` appears with the next append. `seq` increases by one per event across rotations.
 *
 * So the tail remembers the inode it was reading. When `journal.jsonl` names another inode (or is gone), it
 * finds its inode among the rotated files, finishes it, and starts the new file at 0. When that is not
 * possible (several rotations at once with the old file deleted, a truncated file, a `seq` that jumps), it
 * resynchronises: it reads every retained file oldest first and takes the events after the last `seq` it
 * delivered. Events Ratchet deleted before they were read are reported as a gap. Every event is delivered
 * at most once, in `seq` order.
 */
import { type JournalEvent, JournalEventSchema, parseRecord } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../module.ts'
import { redactJournalEvent } from '../redact.ts'
import { ROTATED_JOURNAL } from './paths.ts'

export interface JournalBatch {
  /** New events, in `seq` order, each redacted. */
  events: JournalEvent[]
  /** The tail had to re-read every retained file. */
  resynced: boolean
  /** Events this tail will never see: Ratchet deleted them before they were read (`from`..`to`, inclusive). */
  gap: { from: number; to: number } | null
  /** Lines that were not a JSON object with a `seq` (tampering or a foreign writer), skipped. */
  malformed: number
  /**
   * The journal started over (the state directory was made again at the same path): `events` is the new
   * journal from its beginning, and everything delivered before belongs to the old one.
   */
  restarted: boolean
}

interface Position {
  ino: number
  offset: number
}

const NEWLINE = 0x0a
/** The inode recorded while `journal.jsonl` does not exist. */
const ABSENT = -1

/** Split bytes into complete lines; returns the lines and how many bytes they used. */
function completeLines(bytes: Buffer): { lines: string[]; used: number } {
  const end = bytes.lastIndexOf(NEWLINE)
  if (end < 0) return { lines: [], used: 0 }
  const lines = bytes
    .subarray(0, end)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
  return { lines, used: end + 1 }
}

function decodeEvent(line: string): JournalEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const event = parseRecord(JournalEventSchema, redactJournalEvent(raw as Record<string, unknown>))
  return Number.isInteger(event.seq) && event.seq >= 0 ? event : null
}

/** How much of a journal file is read to find its first event (a line is far shorter). */
const FIRST_LINE_BYTES = 256 * 1024

export class JournalTail {
  readonly #files: ReadonlyFiles
  readonly #dir: string
  readonly #current: string
  #position: Position | null = null
  #lastSeq: number
  /** Settles when the poll under way ends, whatever its outcome (its caller has the outcome). */
  #busy: Promise<void> | null = null
  #firstRetained: { seq: number; ts: string } | null = null

  /**
   * @param journalDir the state directory's `journal/`
   * @param afterSeq deliver only events after this `seq` (0: everything retained)
   */
  constructor(files: ReadonlyFiles, journalDir: string, afterSeq = 0) {
    this.#files = files
    this.#dir = journalDir
    this.#current = `${journalDir}/journal.jsonl`
    this.#lastSeq = afterSeq
  }

  /** The `seq` of the last event delivered. */
  get lastSeq(): number {
    return this.#lastSeq
  }

  /**
   * The oldest event Ratchet still keeps on disk, as last seen (after a full read or a rotation); null before.
   * What came before it was rotated away, and Ratchet's own `metrics` no longer counts it.
   */
  get firstRetained(): { seq: number; ts: string } | null {
    return this.#firstRetained
  }

  /** Read what was appended since the last call. Calls never overlap: a second caller waits for the first. */
  poll(): Promise<JournalBatch> {
    const run = (this.#busy ?? Promise.resolve()).then(() => this.#poll())
    // A failed poll is its caller's to handle; the next caller only waits for it to end.
    const settled: Promise<void> = run.then(
      () => {
        if (this.#busy === settled) this.#busy = null
      },
      () => {
        if (this.#busy === settled) this.#busy = null
      },
    )
    this.#busy = settled
    return run
  }

  async #poll(): Promise<JournalBatch> {
    const batch: JournalBatch = { events: [], resynced: false, gap: null, malformed: 0, restarted: false }
    if (this.#position === null) return this.#resync(batch)
    const { ino, offset } = this.#position

    if (ino === ABSENT) {
      // Right after a rotation the current file does not exist until the next append.
      const read = await this.#files.readTail(this.#current, 0)
      if (read === null) return batch
      return this.#consume(batch, read.bytes, read.ino, 0) ? batch : this.#resync(batch)
    }

    const read = await this.#files.readTail(this.#current, offset)
    if (read !== null && read.ino === ino) {
      if (read.size < offset) return this.#resync(batch)
      return this.#consume(batch, read.bytes, read.ino, offset) ? batch : this.#resync(batch)
    }

    // Rotated (or removed): finish the file we were reading, then start the new one from its beginning.
    if (!(await this.#finishRotated(batch))) return this.#resync(batch)
    await this.#readFirstRetained()
    const fresh = await this.#files.readTail(this.#current, 0)
    if (fresh === null) {
      this.#position = { ino: ABSENT, offset: 0 }
      return batch
    }
    return this.#consume(batch, fresh.bytes, fresh.ino, 0) ? batch : this.#resync(batch)
  }

  /** Take the complete lines of `bytes` (read from `offset`); false when `seq` does not continue. */
  #consume(batch: JournalBatch, bytes: Buffer, ino: number, offset: number): boolean {
    const { lines, used } = completeLines(bytes)
    for (const line of lines) {
      const event = decodeEvent(line)
      if (event === null) {
        batch.malformed += 1
        continue
      }
      if (event.seq <= this.#lastSeq) continue
      if (this.#lastSeq > 0 && event.seq !== this.#lastSeq + 1) return false
      batch.events.push(event)
      this.#lastSeq = event.seq
    }
    this.#position = { ino, offset: offset + used }
    return true
  }

  /** The rotated files that exist, newest (lowest number) first. */
  async #rotated(): Promise<string[]> {
    const names = (await this.#files.list(this.#dir)) ?? []
    return names
      .map((name) => ({ name, n: Number(ROTATED_JOURNAL.exec(name)?.[1] ?? Number.NaN) }))
      .filter((entry) => Number.isInteger(entry.n))
      .sort((a, b) => a.n - b.n)
      .map((entry) => `${this.#dir}/${entry.name}`)
  }

  /** Finish the inode we were reading, now under a rotated name. False when it is gone. */
  async #finishRotated(batch: JournalBatch): Promise<boolean> {
    const position = this.#position
    if (position === null) return false
    for (const path of await this.#rotated()) {
      const read = await this.#files.readTail(path, position.offset)
      if (read === null || read.ino !== position.ino) continue
      if (read.size < position.offset) return false
      return this.#consume(batch, read.bytes, read.ino, position.offset)
    }
    return false
  }

  /** The first event of the oldest file Ratchet keeps (a rotation may have removed the one before). */
  async #readFirstRetained(): Promise<void> {
    const oldest = (await this.#rotated()).at(-1) ?? this.#current
    const head = await this.#files.readRange(oldest, 0, FIRST_LINE_BYTES)
    const line = head === null ? null : completeLines(head).lines[0]
    const event = line === undefined || line === null ? null : decodeEvent(line)
    if (event !== null) this.#firstRetained = { seq: event.seq, ts: event.ts }
  }

  /** Re-read every retained file, oldest first, delivering the events after `lastSeq`. */
  async #resync(batch: JournalBatch): Promise<JournalBatch> {
    batch.resynced = true
    const files = [...(await this.#rotated())].reverse()
    files.push(this.#current)
    const events: JournalEvent[] = []
    let current: Position = { ino: ABSENT, offset: 0 }
    for (const path of files) {
      const read = await this.#files.readTail(path, 0)
      if (read === null) continue
      const { lines, used } = completeLines(read.bytes)
      for (const line of lines) {
        const event = decodeEvent(line)
        if (event === null) batch.malformed += 1
        else events.push(event)
      }
      if (path === this.#current) current = { ino: read.ino, offset: used }
    }
    // A file can be rotated while we read the set: order by seq and drop repeats.
    events.sort((a, b) => a.seq - b.seq)
    const oldest = events[0]
    if (oldest !== undefined) this.#firstRetained = { seq: oldest.seq, ts: oldest.ts }
    // Every retained event is older than what was delivered: this is another journal, read from its start.
    const newest = events.at(-1)?.seq
    if (newest !== undefined && newest < this.#lastSeq) {
      batch.restarted = true
      this.#lastSeq = 0
    }
    for (const event of events) {
      if (event.seq <= this.#lastSeq) continue
      if (this.#lastSeq > 0 && event.seq !== this.#lastSeq + 1 && batch.gap === null) {
        batch.gap = { from: this.#lastSeq + 1, to: event.seq - 1 }
      }
      batch.events.push(event)
      this.#lastSeq = event.seq
    }
    this.#position = current
    return batch
  }
}
