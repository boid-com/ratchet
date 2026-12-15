import { describe, expect, it } from 'vitest'
import { KEEP_MS, KeptReads } from '../../src/shell/kept-read.ts'

describe('the palette’s kept reads', () => {
  it('reads a path once within the window, again after it', async () => {
    let now = 1_000
    let reads = 0
    const kept = new KeptReads(() => now)
    const read = () => kept.read('/api/projects/p/runs', async () => ++reads)
    expect(await read()).toBe(1)
    now += KEEP_MS - 1
    expect(await read()).toBe(1)
    now += 1
    expect(await read()).toBe(2)
  })

  it('does not keep a failed read', async () => {
    let reads = 0
    const kept = new KeptReads(() => 0)
    await expect(kept.read('/x', async () => Promise.reject(new Error(`down ${++reads}`)))).rejects.toThrow('down 1')
    await Promise.resolve()
    expect(await kept.read('/x', async () => ++reads)).toBe(2)
  })
})
