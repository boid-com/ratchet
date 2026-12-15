/**
 * A line diff (longest common subsequence) for comparing two versions of a text (DIR-2). Texts here are a
 * few hundred lines at most, so the quadratic table is fine; larger inputs fall back to "everything
 * changed" rather than take seconds.
 */

export type DiffLine = { op: 'same' | 'add' | 'del'; text: string; a: number | null; b: number | null }

const MAX_CELLS = 4_000_000

export function diffLines(before: string, after: string): DiffLine[] {
  // A final newline ends the last line; it is not a line of its own.
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n')
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n')
  return diffLinePairs(a, b)
}

/** Compare complete lines. The caller decides whether a final newline counts as an empty line. */
export function diffLinePairs(a: readonly string[], b: readonly string[]): DiffLine[] {
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...a.map((text, i) => ({ op: 'del' as const, text, a: i + 1, b: null })),
      ...b.map((text, j) => ({ op: 'add' as const, text, a: null, b: j + 1 })),
    ]
  }
  // lcs[i][j] = length of the LCS of a[i..] and b[j..], flattened.
  const width = b.length + 1
  const lcs = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: 'same', text: a[i] as string, a: i + 1, b: j + 1 })
      i++
      j++
    } else if ((lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0)) {
      out.push({ op: 'del', text: a[i] as string, a: i + 1, b: null })
      i++
    } else {
      out.push({ op: 'add', text: b[j] as string, a: null, b: j + 1 })
      j++
    }
  }
  for (; i < a.length; i++) out.push({ op: 'del', text: a[i] as string, a: i + 1, b: null })
  for (; j < b.length; j++) out.push({ op: 'add', text: b[j] as string, a: null, b: j + 1 })
  return out
}

/** How many lines were added and removed. */
export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.op === 'add') added++
    else if (line.op === 'del') removed++
  }
  return { added, removed }
}
