import { describe, expect, it } from 'vitest'
import { diffLines, diffStats } from '../../src/lib/format/diff.ts'

describe('diffLines', () => {
  it('finds added, removed and unchanged lines', () => {
    const lines = diffLines('a\nb\nc\nd', 'a\nc\nd\ne')
    expect(lines.map((l) => `${l.op}:${l.text}`)).toEqual(['same:a', 'del:b', 'same:c', 'same:d', 'add:e'])
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1 })
  })
  it('handles empty texts on either side', () => {
    expect(diffLines('', 'x\ny').map((l) => l.op)).toEqual(['add', 'add'])
    expect(diffLines('x', '').map((l) => l.op)).toEqual(['del'])
    expect(diffLines('', '')).toEqual([])
  })
  it('numbers lines of each side', () => {
    const lines = diffLines('one\ntwo', 'zero\none\ntwo')
    expect(lines[0]).toEqual({ op: 'add', text: 'zero', a: null, b: 1 })
    expect(lines[1]).toEqual({ op: 'same', text: 'one', a: 1, b: 2 })
  })
})
