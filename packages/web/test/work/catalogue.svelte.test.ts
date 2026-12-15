import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCatalogue } from '../../src/routes/work/catalogue.svelte.ts'

const ACTIONS = {
  actions: [
    {
      name: 'task.hold',
      label: 'Hold',
      lock: 'lock',
      capability: null,
      consequence: 'The task will not start until released.',
      confirm: false,
      available: true,
      unavailableReason: null,
    },
  ],
}

describe('the action catalogue (lane R pass 3, item 1)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('offers the project’s actions now, and none at all while the page shows the past', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(ACTIONS), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    let past = $state(false)
    const holder: { catalogue: ReturnType<typeof useCatalogue> | null } = { catalogue: null }
    const stop = $effect.root(() => {
      holder.catalogue = useCatalogue(
        () => 'p',
        () => past,
      )
    })
    const current = () => holder.catalogue?.current
    try {
      flushSync()
      await vi.waitFor(() => expect(current()?.status).toBe('ready'))
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(current()?.available('task.hold')).toBe(true)

      past = true
      flushSync()
      expect(current()?.status).toBe('ready')
      expect(current()?.available('task.hold')).toBe(false)
      expect(fetch).toHaveBeenCalledTimes(1) // nothing is asked of the server for the past
    } finally {
      stop()
    }
  })
})
