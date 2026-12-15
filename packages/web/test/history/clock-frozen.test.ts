import { render } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Clock, clock } from '../../src/lib/format/clock.svelte.ts'
import Duration from '../../src/lib/ui/Duration.svelte'
import LocalTime from '../../src/lib/ui/LocalTime.svelte'
import RelativeTime from '../../src/lib/ui/RelativeTime.svelte'

afterEach(() => {
  clock.freezeAt(null)
  vi.useRealTimers()
})

describe('in the past the clock stands still at the moment shown (REV-8; lane R pass 3, item 2)', () => {
  it('a relative time and a running duration are measured from that moment, and do not move', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 19, 9, 0, 0) })
    const moment = Date.UTC(2026, 10, 19, 1, 0, 0)
    clock.freezeAt(moment)
    // A heartbeat 20 s before the moment shown, a try that had run 2 minutes then.
    render(RelativeTime, { props: { at: new Date(moment - 20_000).toISOString() } })
    render(Duration, { props: { from: moment - 120_000, seconds: true } })
    const text = () => document.body.textContent ?? ''
    expect(text()).toContain('under a minute ago')
    expect(text()).toContain('2 min')
    expect(text()).not.toContain('8 h')
    vi.advanceTimersByTime(90_000)
    flushSync()
    expect(text()).toContain('2 min')
    expect(text()).not.toContain('3 min')
  })

  it('which day a time falls on is judged against the real today, not the moment shown', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 10, 19, 9, 0, 0) })
    // Shown: a moment two days back; the last cycle a few minutes before it. Judged against the moment, it
    // would read as a bare "today" clock time.
    const moment = Date.UTC(2026, 10, 17, 9, 0, 0)
    clock.freezeAt(moment)
    render(LocalTime, { props: { at: moment - 300_000 } })
    expect(document.body.textContent).toContain('17 Nov')
  })

  it('back in the present it runs again', () => {
    const moment = Date.UTC(2026, 10, 19, 1, 0, 0)
    clock.freezeAt(moment)
    expect(clock.now).toBe(moment)
    clock.freezeAt(null)
    expect(clock.now).not.toBe(moment)
  })

  it('the history control still reads the real present while the page stands still (item 12)', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 10, 19, 9, 0, 0) })
    const page = new Clock()
    page.freezeAt(Date.UTC(2026, 10, 19, 1, 0, 0))
    expect(page.now).toBe(Date.UTC(2026, 10, 19, 1, 0, 0))
    expect(page.present).toBe(Date.UTC(2026, 10, 19, 9, 0, 0))
  })
})
