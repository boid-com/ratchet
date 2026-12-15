import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock } from '../../src/lib/format/clock.svelte.ts'
import { nav } from '../../src/lib/nav/location.svelte.ts'
import HistoryScrubber from '../../src/routes/history/HistoryScrubber.svelte'

/** The Look back control (REV-8) in the present and in the past (lane R pass 3, item 12). */
const NOW = Date.UTC(2026, 10, 19, 9, 0, 0)
const STARTS = NOW - 6 * 3_600_000
const SHOWN = NOW - 2 * 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  const info = {
    startsAt: iso(STARTS),
    lastAt: iso(NOW),
    journal: { firstSeq: 1, firstAt: iso(STARTS), lastSeq: 40, lastAt: iso(NOW), events: 40 },
    watched: [{ from: iso(STARTS), to: iso(NOW) }],
    versions: 12,
    bytes: 4096,
  }
  vi.stubGlobal(
    'fetch',
    async () => new Response(JSON.stringify(info), { status: 200, headers: { 'content-type': 'application/json' } }),
  )
})
afterEach(() => {
  clock.freezeAt(null)
  nav.navigate('/', { replace: true })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const range = () => screen.getByTestId('history-range') as HTMLInputElement
const sixHours = String(6 * 3_600)

describe('the Look back control', () => {
  it('in the present it starts at now', async () => {
    nav.navigate('/p/demo/activity', { replace: true })
    render(HistoryScrubber, { props: { projectId: 'demo' } })
    await waitFor(() => expect(screen.getByTestId('history-moment').textContent).toContain('now'))
    expect(range().max).toBe(sixHours)
    expect(range().value).toBe(sixHours)
    // Six hours in steps of 30 s: a key press moves the moment visibly.
    expect(range().step).toBe('30')
    // At now the button goes to the present, not to a past view of it.
    expect(screen.getByTestId('history-go').getAttribute('href')).toBe('/p/demo/now')
    expect(screen.getByTestId('history-go').textContent).toContain('View the project now')
  })

  it('in the past it is still offered, starts at the moment shown and reaches to the real present', async () => {
    nav.navigate(`/p/demo/activity?at=${encodeURIComponent(iso(SHOWN))}`, { replace: true })
    // The page's clock stands still at the moment shown (App does this for `?at=`).
    clock.freezeAt(SHOWN)
    render(HistoryScrubber, { props: { projectId: 'demo' } })
    await waitFor(() => expect(screen.getByTestId('history-moment').textContent).toContain('2 h ago'))
    expect(screen.getByTestId('history-moment').textContent).not.toContain('GMT')
    expect(range().max).toBe(sixHours)
    expect(range().value).toBe(String(4 * 3_600))
    expect(screen.getByTestId('history-go').getAttribute('href')).toBe(
      `/p/demo/now?at=${encodeURIComponent(iso(SHOWN))}`,
    )
  })
})
