import { render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Duration from '../../src/lib/ui/Duration.svelte'
import RelativeTime from '../../src/lib/ui/RelativeTime.svelte'

afterEach(() => vi.useRealTimers())

describe('the shared clock drives relative times and live durations', () => {
  it('a live duration counts up once a second', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 19, 1, 0, 0) })
    const from = Date.now() - 50_000
    render(Duration, { props: { from, seconds: true } })
    expect(document.body.textContent).toContain('50 s')
    vi.advanceTimersByTime(3000)
    flushSync()
    expect(document.body.textContent).toContain('53 s')
  })

  it('a relative time moves on and carries its absolute time for hover', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 19, 1, 0, 0) })
    render(RelativeTime, { props: { at: new Date(Date.now() - 59 * 60_000).toISOString() } })
    const time = document.querySelector('time') as HTMLTimeElement
    expect(time.textContent).toBe('59 min ago')
    expect(time.getAttribute('datetime')).toBe('2026-11-19T00:01:00.000Z')
    expect(time.title).toMatch(/2026/)
    vi.advanceTimersByTime(60_000)
    flushSync()
    expect(time.textContent).toBe('1 h ago')
  })

  it('a fixed duration does not tick and an unknown time says so', () => {
    render(Duration, { props: { ms: 3_900_000 } })
    expect(document.body.textContent).toContain('1 h 5 min')
    render(RelativeTime, { props: { at: null } })
    expect(screen.getByText('unknown time')).toBeTruthy()
  })
})
