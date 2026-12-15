/**
 * What the page shows of a text preview (a log, a JSON or text file): its tile's first lines, and the text
 * the viewer opens. Both are bounded and masked like every other text this server sends (SEC-5); the file as
 * written is only ever a download from the preview origin. The tile's first lines are the first 8 KB, at
 * most 12 lines of at most 160 characters; the viewer's text the first 512 KB. The bytes are read as the
 * preview origin reads them: a project file only while it has the size and hash its receipt named; a file
 * outside every project only when it is a regular file reached without a symlink.
 */
import { lstat, open } from 'node:fs/promises'
import type { ReadonlyFiles } from '../../module.ts'
import { redactText } from '../../redact.ts'
import type { IntegrityCheck } from './integrity.ts'
import type { PreviewRecord } from './types.ts'

export const EXCERPT_LIMITS = { bytes: 8 * 1024, lines: 12, width: 160 } as const
/** The most of a text preview the viewer shows; the rest is in the download. */
export const TEXT_LIMIT = 512 * 1024

export interface Excerpt {
  lines: string[]
  /** The file goes on after these lines. */
  more: boolean
}

/** Terminal colour codes, and control characters other than tab: a tile cannot show them. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')
const CONTROL = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  'g',
)

export interface ShownText {
  text: string
  /** The size of the file as written. */
  bytes: number
  /** How many of its bytes `text` shows (whole lines only). */
  shownBytes: number
}

/**
 * The masked lines of the first `head` bytes of a file of `size` bytes. A line cut in half at the end of
 * what was read is left out, unless it is the only one. Masked before anything is shortened: a key is
 * recognised whole.
 */
function maskedLines(head: Buffer, size: number): { lines: string[]; cut: boolean; shownBytes: number } {
  const cut = size > head.length
  let text = head.toString('utf8')
  if (cut) {
    const end = text.lastIndexOf('\n')
    if (end > 0) text = text.slice(0, end + 1)
  }
  const lines = redactText(text)
    .split(/\r?\n/)
    .map((raw) => raw.replace(ANSI, '').replace(CONTROL, '').trimEnd())
  if (lines.at(-1) === '') lines.pop()
  return { lines, cut, shownBytes: Math.min(Buffer.byteLength(text), size) }
}

/** The lines a tile shows of the first `head` bytes of a file of `size` bytes. */
export function excerptOf(head: Buffer, size: number): Excerpt {
  const { lines: all, cut } = maskedLines(head, size)
  const { lines: count, width } = EXCERPT_LIMITS
  const lines = all.slice(0, count).map((raw) => {
    const line = raw.replace(/\t/g, '  ')
    return line.length > width ? `${line.slice(0, width - 1)}…` : line
  })
  return { lines, more: cut || all.length > count }
}

/** The text the viewer shows of the first `head` bytes of a file of `size` bytes: whole lines, masked. */
export function shownTextOf(head: Buffer, size: number): ShownText {
  const { lines, shownBytes } = maskedLines(head, size)
  return { text: lines.join('\n'), bytes: size, shownBytes }
}

async function headOfFile(path: string, limit: number): Promise<{ head: Buffer; size: number } | null> {
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const handle = await open(path, 'r')
    try {
      const head = Buffer.alloc(Math.min(stat.size, limit))
      const { bytesRead } = await handle.read(head, 0, head.length, 0)
      return { head: head.subarray(0, bytesRead), size: stat.size }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** The first `limit` bytes of a text preview, or null when it is not text or its file changed or is gone. */
async function readHead(
  record: PreviewRecord,
  files: ReadonlyFiles,
  intact: IntegrityCheck,
  limit: number,
): Promise<{ head: Buffer; size: number } | null> {
  if (record.preview.kind !== 'text') return null
  const { locator } = record
  if (locator.kind === 'project-file') {
    if (!(await intact(files, locator.path, locator.sha256, locator.bytes))) return null
    const head = await files.readRange(locator.path, 0, Math.min(locator.bytes, limit))
    return head === null ? null : { head, size: locator.bytes }
  }
  if (locator.kind === 'file') return headOfFile(locator.path, limit)
  return null // an exported site is opened as a site, never as text
}

/** The first lines of a text preview, for its tile. */
export async function readExcerpt(
  record: PreviewRecord,
  files: ReadonlyFiles,
  intact: IntegrityCheck,
): Promise<Excerpt | null> {
  const read = await readHead(record, files, intact, EXCERPT_LIMITS.bytes)
  return read === null ? null : excerptOf(read.head, read.size)
}

/** The text of a text preview the viewer shows. */
export async function readShownText(
  record: PreviewRecord,
  files: ReadonlyFiles,
  intact: IntegrityCheck,
): Promise<ShownText | null> {
  const read = await readHead(record, files, intact, TEXT_LIMIT)
  return read === null ? null : shownTextOf(read.head, read.size)
}
