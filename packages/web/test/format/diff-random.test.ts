/**
 * The kit's line diff on random pairs of directive-like texts (moved from lane G's own diff when Steer
 * switched to the kit's `DiffView`): it rebuilds both texts exactly, and the lines it keeps are a longest
 * common subsequence, so nothing reads as changed that did not change.
 */
import { describe, expect, it } from 'vitest'
import { diffLines } from '../../src/lib/format/diff.ts'

/** Length of a longest common subsequence, by dynamic programming. */
function lcs(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0)
  for (const x of a) {
    let diagonal = 0
    for (let j = 1; j <= b.length; j++) {
      const up = row[j] as number
      row[j] = x === b[j - 1] ? diagonal + 1 : Math.max(up, row[j - 1] as number)
      diagonal = up
    }
  }
  return row[b.length] as number
}

const linesOf = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))

describe('diffLines on random texts (DIR-2)', () => {
  it('rebuilds both texts and keeps a longest common subsequence', () => {
    let seed = 7
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const words = ['- keep', '- jungle', '# Decisions', '', '- small tasks', '- no deps', 'prose line']
    const text = () =>
      Array.from({ length: Math.floor(random() * 30) }, () => words[Math.floor(random() * words.length)]).join('\n')
    for (let i = 0; i < 200; i++) {
      const a = text()
      const b = text()
      const lines = diffLines(a, b)
      expect(
        lines.filter((l) => l.op !== 'add').map((l) => l.text),
        `case ${i}`,
      ).toEqual(linesOf(a))
      expect(
        lines.filter((l) => l.op !== 'del').map((l) => l.text),
        `case ${i}`,
      ).toEqual(linesOf(b))
      expect(lines.filter((l) => l.op === 'same').length, `case ${i}`).toBe(lcs(linesOf(a), linesOf(b)))
    }
  })
})
