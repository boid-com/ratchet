/**
 * Whole lines out of a byte span. A line ends at `\n` (byte 0x0A never occurs inside a UTF-8 multi-byte
 * sequence, so cutting there is safe); bytes after the last `\n` are left for the next call unless the
 * source is final. Invalid UTF-8 becomes U+FFFD and NUL becomes U+FFFD, so binary output cannot break the
 * text that follows it.
 */
const decoder = new TextDecoder('utf-8', { fatal: false })

export interface Line {
  text: string
  /** Byte offset of the line's first byte within the span. */
  start: number
  /** Byte offset just after the line's `\n` (or the span's end for a final partial line). */
  end: number
}

export function splitLines(bytes: Uint8Array, final = false): { lines: Line[]; consumed: number } {
  const lines: Line[] = []
  let start = 0
  for (;;) {
    const newline = bytes.indexOf(0x0a, start)
    if (newline < 0) break
    lines.push({ text: decodeLine(bytes.subarray(start, newline)), start, end: newline + 1 })
    start = newline + 1
  }
  if (final && start < bytes.length) {
    lines.push({ text: decodeLine(bytes.subarray(start)), start, end: bytes.length })
    start = bytes.length
  }
  return { lines, consumed: start }
}

export function decodeLine(bytes: Uint8Array): string {
  const text = decoder.decode(bytes)
  const trimmed = text.endsWith('\r') ? text.slice(0, -1) : text
  return trimmed.includes('\u0000') ? trimmed.replaceAll('\u0000', '�') : trimmed
}
