/** Bounded output storage, UTF-8 line decoding and capture. Process lifetime and exit classification live in exec.mjs. */
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/** Longest line handed to a line callback; the rest of a longer line is dropped. */
const MAX_LINE_CHARS = 8 * 1024 * 1024

/** Bytes reserved in a capped output file for the truncation marker. */
const MARKER_RESERVE = 80

/** Keeps the last `capacity` bytes of a byte stream. */
class ByteRing {
  /** @param {number} capacity */
  constructor(capacity) {
    this.capacity = capacity
    this.buffer = Buffer.allocUnsafe(0)
    this.start = 0
    this.length = 0
    this.total = 0
  }

  /** Whether bytes have been pushed out of the ring. */
  get dropped() {
    return this.total > this.length
  }

  /** @param {number} needed bytes the backing buffer must hold */
  grow(needed) {
    if (this.buffer.length >= needed) return
    const size = Math.min(this.capacity, Math.max(needed, this.buffer.length * 2, 4096))
    const grown = Buffer.allocUnsafe(size)
    this.copyTo(grown)
    this.buffer = grown
    this.start = 0
  }

  /** @param {Buffer} target receives the ring's content in order, from offset 0 */
  copyTo(target) {
    const size = this.buffer.length
    if (this.length === 0) return
    const first = Math.min(this.length, size - this.start)
    this.buffer.copy(target, 0, this.start, this.start + first)
    if (first < this.length) this.buffer.copy(target, first, 0, this.length - first)
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    this.total += chunk.length
    if (this.capacity <= 0 || chunk.length === 0) return
    if (chunk.length >= this.capacity) {
      this.grow(this.capacity)
      chunk.copy(this.buffer, 0, chunk.length - this.capacity)
      this.start = 0
      this.length = this.capacity
      return
    }
    this.grow(Math.min(this.capacity, this.length + chunk.length))
    const size = this.buffer.length
    const end = (this.start + this.length) % size
    const first = Math.min(chunk.length, size - end)
    chunk.copy(this.buffer, end, 0, first)
    if (first < chunk.length) chunk.copy(this.buffer, 0, first)
    const length = this.length + chunk.length
    if (length > size) {
      this.start = (this.start + (length - size)) % size
      this.length = size
    } else {
      this.length = length
    }
  }

  /** @returns {Buffer} a copy of the ring's content, oldest byte first */
  toBuffer() {
    const out = Buffer.allocUnsafe(this.length)
    this.copyTo(out)
    return out
  }
}

/**
 * Decode the last characters of a byte stream.
 * @param {ByteRing} ring the last bytes of the stream
 * @param {number} tailChars
 * @returns {string} at most `tailChars` characters
 */
function decodeTail(ring, tailChars) {
  if (tailChars <= 0) return ''
  let bytes = ring.toBuffer()
  if (ring.dropped) {
    let skip = 0
    while (skip < bytes.length && skip < 3 && (bytes[skip] & 0xc0) === 0x80) skip += 1
    bytes = bytes.subarray(skip)
  }
  let text = bytes.toString('utf8')
  if (text.length > tailChars) {
    text = text.slice(text.length - tailChars)
    const first = text.charCodeAt(0)
    if (first >= 0xdc00 && first <= 0xdfff) text = text.slice(1)
  }
  return text
}

/**
 * A sink for a process's output: an optional file capped at `maxBytes` with the head and the tail kept,
 * a bounded tail in memory, and the SHA-256 of what the file holds.
 *
 * While the process runs, the head is written to the file as it arrives and the most recent bytes are
 * held in memory; `finish` writes them. If the output fits in `maxBytes` the file is the exact output.
 * Otherwise the file is the head, a one-line marker saying how many bytes were omitted, and the tail,
 * and is never larger than `maxBytes` (a cap too small to hold the marker gets head and tail only).
 *
 * A file that cannot be opened or written does not throw: the failure is kept in `error` and reported by
 * `finish`, and hashing continues.
 *
 * @param {{ file?: string | null, maxBytes?: number, tailChars?: number }} [options] `file`: where to
 *   write (none when null); `maxBytes`: cap, `Infinity` for none; `tailChars`: size of the in-memory tail
 * @returns {{ write(chunk: Buffer): void, finish(): { bytes: number, fileBytes: number, truncated: boolean, sha256: string, tail: string, error: Error | null }, readonly error: Error | null }}
 *   `bytes` is everything the process wrote; `fileBytes` and `sha256` describe the stored content
 */
export function createOutputSink({ file = null, maxBytes = Infinity, tailChars = 0 } = {}) {
  if (!(maxBytes === Infinity || (Number.isInteger(maxBytes) && maxBytes >= 1))) {
    throw new TypeError('createOutputSink: maxBytes must be a positive integer or Infinity')
  }
  if (!Number.isInteger(tailChars) || tailChars < 0) throw new TypeError('createOutputSink: tailChars must be a non-negative integer')
  const capped = maxBytes !== Infinity
  const useMarker = capped && maxBytes >= MARKER_RESERVE + 2
  const headCap = capped ? Math.floor((useMarker ? maxBytes - MARKER_RESERVE : maxBytes) / 2) : Infinity
  const recentCap = capped ? maxBytes - headCap : 0
  const recent = new ByteRing(recentCap)
  const memoryTail = new ByteRing(tailChars * 4)
  const hash = createHash('sha256')
  let fd = null
  let error = null
  let total = 0
  let headWritten = 0
  let fileBytes = 0
  let summary = null

  if (file !== null) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      fd = openSync(file, 'w')
    } catch (openError) {
      error = openError
    }
  }

  /** Append bytes to the stored content. */
  const store = (bytes) => {
    if (bytes.length === 0) return
    hash.update(bytes)
    fileBytes += bytes.length
    if (fd === null || error !== null) return
    try {
      let offset = 0
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    } catch (writeError) {
      error = writeError
    }
  }

  return {
    get error() {
      return error
    },
    write(chunk) {
      if (summary !== null) throw new Error('createOutputSink: write after finish')
      total += chunk.length
      memoryTail.push(chunk)
      if (!capped) return store(chunk)
      let rest = chunk
      if (headWritten < headCap) {
        const take = Math.min(rest.length, headCap - headWritten)
        store(rest.subarray(0, take))
        headWritten += take
        rest = rest.subarray(take)
      }
      if (rest.length > 0) recent.push(rest)
    },
    finish() {
      if (summary !== null) return summary
      let truncated = false
      if (capped) {
        const kept = recent.toBuffer()
        if (!recent.dropped) {
          store(kept)
        } else {
          truncated = true
          const tailKeep = useMarker ? recentCap - MARKER_RESERVE : recentCap
          if (useMarker) {
            const omitted = total - headWritten - tailKeep
            store(Buffer.from(`\n[ratchet: output truncated, ${omitted} bytes omitted]\n`, 'utf8'))
          }
          store(kept.subarray(kept.length - tailKeep))
        }
      }
      if (fd !== null) {
        try {
          if (error === null) fsyncSync(fd)
        } catch (syncError) {
          error = syncError
        }
        try {
          closeSync(fd)
        } catch (closeError) {
          error ??= closeError
        }
        fd = null
      }
      summary = { bytes: total, fileBytes, truncated, sha256: hash.digest('hex'), tail: decodeTail(memoryTail, tailChars), error }
      return summary
    },
  }
}

/**
 * Split a byte stream into lines for a callback. Lines are decoded as UTF-8 (sequences split across
 * chunks are handled) and passed without their `\n`. A line longer than `maxChars` is cut there and the
 * callback gets `{ truncated: true }`. `end` flushes a final line that has no newline.
 * @param {(line: string, info: { truncated: boolean }) => void} onLine
 * @param {number} [maxChars]
 * @returns {{ push(chunk: Buffer): void, end(): void }}
 */
function createLineSplitter(onLine, maxChars = MAX_LINE_CHARS) {
  const decoder = new StringDecoder('utf8')
  let line = ''
  let truncated = false
  const add = (piece) => {
    if (truncated) return
    line += piece
    if (line.length > maxChars) {
      line = line.slice(0, maxChars)
      truncated = true
    }
  }
  const flush = () => {
    const text = line
    const info = { truncated }
    line = ''
    truncated = false
    onLine(text, info)
  }
  const feed = (text) => {
    let from = 0
    for (;;) {
      const newline = text.indexOf('\n', from)
      if (newline === -1) break
      add(text.slice(from, newline))
      flush()
      from = newline + 1
    }
    if (from < text.length) add(text.slice(from))
  }
  return {
    push: (chunk) => feed(decoder.write(chunk)),
    end: () => {
      feed(decoder.end())
      if (line !== '' || truncated) flush()
    },
  }
}

/**
 * Collect up to `maxBytes` of a byte stream in memory.
 * @param {number} maxBytes
 * @returns {{ push(chunk: Buffer): void, take(): { data: Buffer, truncated: boolean } }}
 */
function createCapture(maxBytes) {
  let buffer = Buffer.allocUnsafe(0)
  let length = 0
  let truncated = false
  return {
    push(chunk) {
      let take = chunk.length
      if (length + take > maxBytes) {
        take = maxBytes - length
        truncated = true
      }
      if (take <= 0) return
      if (length + take > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(4096, (length + take) * 2)))
        buffer.copy(grown, 0, 0, length)
        buffer = grown
      }
      chunk.copy(buffer, length, 0, take)
      length += take
    },
    take: () => ({ data: buffer.subarray(0, length), truncated }),
  }
}

/**
 * Wire one output stream of a process: an optional file, an optional line callback, an optional
 * in-memory capture and the activity callback.
 * @param {object} tap
 * @param {'stdout' | 'stderr'} tap.name
 * @param {string | null} tap.file
 * @param {number} tap.maxBytes
 * @param {((line: string, info: { truncated: boolean }) => void) | null} tap.onLine
 * @param {number | null} tap.captureBytes
 * @param {((stream: string, bytes: number) => void) | null} tap.onOutput
 * @returns {{ sink: ReturnType<typeof createOutputSink> | null, push(chunk: Buffer): void, finish(): object }}
 */
export function createTap({ name, file, maxBytes, onLine, captureBytes, onOutput }) {
  const sink = file === null ? null : createOutputSink({ file, maxBytes })
  const lines = onLine ? createLineSplitter(onLine) : null
  const capture = captureBytes === null ? null : createCapture(captureBytes)
  let bytes = 0
  let ended = false
  return {
    sink,
    push(chunk) {
      bytes += chunk.length
      if (onOutput) onOutput(name, chunk.length)
      sink?.write(chunk)
      capture?.push(chunk)
      lines?.push(chunk)
    },
    finish({ flushLines = true } = {}) {
      const stored = sink?.finish() ?? null
      if (!ended && flushLines) {
        ended = true
        lines?.end()
      }
      const captured = capture?.take() ?? null
      return {
        bytes,
        truncated: stored?.truncated ?? false,
        error: stored?.error ?? null,
        data: captured?.data ?? null,
        captureTruncated: captured?.truncated ?? false,
      }
    },
  }
}
