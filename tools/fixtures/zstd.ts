/**
 * Zstandard frame chains, as DSH writes its session logs (`session.v4.jsonl.zstd`): a concatenation of
 * independent frames, frame 0 holding the header line and every later frame one durable batch of whole
 * JSON lines (docs/research/03 §2.1). A file being written can end in a torn frame.
 *
 * Frames are found by walking the format (RFC 8878 §3.1), not by searching for the magic number, which
 * can occur inside compressed data.
 */
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50

/** Byte length of the frame starting at `pos`, or null when the buffer ends before the frame does. */
export function frameLength(buf: Buffer, pos: number): number | null {
  if (pos + 4 > buf.length) return null
  const magic = buf.readUInt32LE(pos)
  if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
    if (pos + 8 > buf.length) return null
    const size = 8 + buf.readUInt32LE(pos + 4)
    return pos + size <= buf.length ? size : null
  }
  if (magic !== ZSTD_MAGIC) throw new Error(`not a zstd frame at byte ${pos}`)
  if (pos + 5 > buf.length) return null
  const fhd = buf[pos + 4] as number
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const didFlag = fhd & 3
  const fcsSize = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag] as number
  const didSize = [0, 1, 2, 4][didFlag] as number
  let at = pos + 5 + (singleSegment ? 0 : 1) + didSize + fcsSize
  for (;;) {
    if (at + 3 > buf.length) return null
    const header = buf.readUIntLE(at, 3)
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >> 3
    if (type === 3) throw new Error(`reserved zstd block type at byte ${at}`)
    at += 3 + (type === 1 ? 1 : size)
    if (at > buf.length) return null
    if (last) break
  }
  at += checksum ? 4 : 0
  return at <= buf.length ? at - pos : null
}

export interface FrameSplit {
  frames: Buffer[]
  /** Bytes after the last complete frame (a frame still being written, or a torn tail). */
  tail: number
}

/** Split a frame chain into its complete frames. */
export function splitFrames(buf: Buffer): FrameSplit {
  const frames: Buffer[] = []
  let pos = 0
  while (pos < buf.length) {
    const length = frameLength(buf, pos)
    if (length === null) break
    frames.push(buf.subarray(pos, pos + length))
    pos += length
  }
  return { frames, tail: buf.length - pos }
}

export function decompressFrame(frame: Buffer): string {
  return zstdDecompressSync(frame).toString('utf8')
}

/** One frame with a content checksum, as DSH writes them. */
export function compressFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_compressionLevel]: 3 },
  })
}

/** Decompress every complete frame of a chain; the texts of the frames, in order. */
export function readFrames(buf: Buffer): { texts: string[]; tail: number } {
  const { frames, tail } = splitFrames(buf)
  return { texts: frames.map(decompressFrame), tail }
}

/** Re-frame texts into a chain: one frame per text, so frame boundaries survive a rewrite. */
export function writeFrames(texts: readonly string[]): Buffer {
  return Buffer.concat(texts.map(compressFrame))
}
