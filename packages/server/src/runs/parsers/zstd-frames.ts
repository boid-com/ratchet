/**
 * DSH session logs are a chain of independent Zstandard frames, each holding whole JSON lines, appended
 * as the session runs (research 03 §2.1). Node's `zstdDecompressSync` decodes only the first frame of a
 * buffer and ends without error (onboarding finding), so the chain is walked here: each frame's exact
 * length comes from its header and block headers, never from scanning for the magic number, and each
 * complete frame is decoded on its own. A torn tail (a frame still being written) is left for later.
 */
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
const RESERVED_BLOCK = 3

/** Bytes of one frame starting at `offset`: its length, `incomplete` when the span ends inside it, or `invalid`. */
export type FrameLength = number | 'incomplete' | 'invalid'

export function frameLength(bytes: Uint8Array, offset: number): FrameLength {
  if (offset + 4 > bytes.length) return 'incomplete'
  const magic = readU32(bytes, offset)
  if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
    if (offset + 8 > bytes.length) return 'incomplete'
    const length = 8 + readU32(bytes, offset + 4)
    return offset + length <= bytes.length ? length : 'incomplete'
  }
  if (magic !== ZSTD_MAGIC) return 'invalid'
  let p = offset + 4
  if (p >= bytes.length) return 'incomplete'
  const descriptor = bytes[p] as number
  p += 1
  const contentSizeFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const hasChecksum = (descriptor >> 2) & 1
  const dictionaryFlag = descriptor & 3
  if (!singleSegment) p += 1
  p += [0, 1, 2, 4][dictionaryFlag] as number
  p += [singleSegment ? 1 : 0, 2, 4, 8][contentSizeFlag] as number
  for (;;) {
    if (p + 3 > bytes.length) return 'incomplete'
    const header = (bytes[p] as number) | ((bytes[p + 1] as number) << 8) | ((bytes[p + 2] as number) << 16)
    p += 3
    const last = header & 1
    const type = (header >> 1) & 3
    if (type === RESERVED_BLOCK) return 'invalid'
    p += type === 1 ? 1 : header >>> 3
    if (p > bytes.length) return 'incomplete'
    if (last) break
  }
  if (hasChecksum) p += 4
  return p <= bytes.length ? p - offset : 'incomplete'
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  )
}

export type FrameItem =
  | { kind: 'frame'; start: number; end: number; text: string }
  | { kind: 'skipped'; start: number; end: number }
  | { kind: 'bad'; start: number; end: number; reason: string }

/**
 * Decode every complete frame of `bytes`. `consumed` is the offset just after the last complete frame;
 * bytes from there on are an unfinished frame (or nothing). Garbage between frames is reported as `bad`
 * and skipped up to the next frame start, so one damaged frame never hides the rest of the log.
 */
export function readFrames(bytes: Uint8Array): { items: FrameItem[]; consumed: number } {
  const items: FrameItem[] = []
  let consumed = 0
  for (const item of frames(bytes)) {
    items.push(item)
    consumed = item.end
  }
  return { items, consumed }
}

/** A frame's decoded bytes (or why it has none), before they become text. */
export type FrameBytes =
  | { kind: 'frame'; start: number; end: number; data: Buffer }
  | { kind: 'skipped'; start: number; end: number }
  | { kind: 'bad'; start: number; end: number; reason: string }

/**
 * The frames of `bytes` one at a time, each decoded only when it is reached: a reader looking for one line
 * stops there instead of decoding (and holding) the whole span.
 */
export function* frames(bytes: Uint8Array): Generator<FrameItem> {
  for (const item of frameBytes(bytes)) {
    yield item.kind === 'frame'
      ? { kind: 'frame', start: item.start, end: item.end, text: item.data.toString('utf8') }
      : item
  }
}

/** As `frames`, with each frame's decoded bytes, for a reader that searches them without making text. */
export function* frameBytes(bytes: Uint8Array): Generator<FrameBytes> {
  let offset = 0
  while (offset < bytes.length) {
    const length = frameLength(bytes, offset)
    if (length === 'incomplete') return
    if (length === 'invalid') {
      // Skip to the next frame start; keep the last three bytes, which may begin a frame still arriving.
      const next = nextMagic(bytes, offset + 1)
      const end = next < 0 ? Math.max(offset + 1, bytes.length - 3) : next
      yield { kind: 'bad', start: offset, end, reason: 'not a zstd frame' }
      offset = end
      continue
    }
    const end = offset + length
    const frame = bytes.subarray(offset, end)
    if ((readU32(frame, 0) & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
      yield { kind: 'skipped', start: offset, end }
    } else {
      try {
        yield { kind: 'frame', start: offset, end, data: zstdDecompressSync(frame) }
      } catch (error) {
        yield { kind: 'bad', start: offset, end, reason: `frame does not decode: ${(error as Error).message}` }
      }
    }
    offset = end
  }
}

function nextMagic(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x28 && bytes[i + 1] === 0xb5 && bytes[i + 2] === 0x2f && bytes[i + 3] === 0xfd) return i
  }
  return -1
}
