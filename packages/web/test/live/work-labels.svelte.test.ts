import { afterEach, describe, expect, it, vi } from 'vitest'
import { useWorkLabels, type WorkLabels } from '../../src/lib/live/work-labels.svelte.ts'

/** Owner walk on the demo: a page left open after one failed read showed bare requirement ids for good. */
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const graph = { nodes: [{ kind: 'requirement', requirementId: 'R07', label: 'The player crosses rivers on logs' }] }

describe('words for requirement ids', () => {
  it('reads the graph again after a failed read, so the words arrive without a reload', async () => {
    vi.useFakeTimers()
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls++
      if (calls === 1) throw new TypeError('the server is restarting')
      return Response.json(graph)
    })
    let labels: WorkLabels | undefined
    const stop = $effect.root(() => {
      labels = useWorkLabels(() => 'p')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(labels?.label('R07')).toBeNull()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toBe(2)
    expect(labels?.label('R07')).toBe('The player crosses rivers on logs')
    stop()
  })

  it('stops asking once the page is gone', async () => {
    vi.useFakeTimers()
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls++
      throw new TypeError('down')
    })
    const stop = $effect.root(() => {
      useWorkLabels(() => 'p')
    })
    await vi.advanceTimersByTimeAsync(0)
    stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls).toBe(1)
  })

  it('does not keep asking for a graph the project does not have', async () => {
    vi.useFakeTimers()
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls++
      return Response.json({ error: { code: 'not_found', message: 'no graph' } }, { status: 404 })
    })
    const stop = $effect.root(() => {
      useWorkLabels(() => 'p')
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls).toBe(1)
    stop()
  })
})
