import { render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LastDay from '../../src/routes/now/LastDay.svelte'
import { daySummary, hourBars } from '../../src/routes/now/last-day.ts'

const HOUR = 3_600_000
const now = Date.UTC(2026, 10, 19, 3, 20, 0)
const hourIso = (hoursAgo: number) => new Date(Math.floor(now / HOUR) * HOUR - hoursAgo * HOUR).toISOString()

describe('Last 24 hours (UX §5.2)', () => {
  it('gives 24 hours ending with the current one, tries grouped by how they ended', () => {
    const bars = hourBars(
      {
        coveredFrom: hourIso(40),
        hours: [
          { hour: hourIso(0), workerBusyShare: 0.5, tries: { accepted: 2, 'verify-fail': 1 } },
          { hour: hourIso(5), workerBusyShare: 0.1, tries: { aborted: 1, 'gate-fail': 2, satisfied: 1 } },
          { hour: hourIso(30), workerBusyShare: 1, tries: { accepted: 9 } },
        ],
      },
      now,
    )
    expect(bars).toHaveLength(24)
    expect(bars.at(-1)).toMatchObject({ kept: 2, notKept: 1, stopped: 0 })
    expect(bars.at(-6)).toMatchObject({ kept: 1, notKept: 2, stopped: 1 })
    expect(bars.reduce((sum, bar) => sum + bar.kept, 0)).toBe(3)
    expect(daySummary(bars)).toBe('7 tries ended in the last 24 hours: 3 kept, 3 not kept, 1 interrupted.')
    expect(daySummary(hourBars({ hours: [], coveredFrom: hourIso(40) }, now))).toBe(
      'No try ended in the last 24 hours.',
    )
    // History that started 3 hours ago: the hours before it are not known, and the sentence says so.
    const recent = hourBars({ hours: [], coveredFrom: hourIso(2) }, now)
    expect(recent.filter((bar) => !bar.known)).toHaveLength(21)
    expect(daySummary(recent)).toBe('No try ended in the 3 hours this server has watched.')
    expect(daySummary(hourBars({ hours: [], coveredFrom: hourIso(0) }, now))).toBe(
      'No try ended in the one hour this server has watched.',
    )
    expect(daySummary(hourBars({ hours: [], coveredFrom: null }, now))).toBe(
      'This server has not watched this project in the last 24 hours.',
    )
  })
})

describe('the Last 24 hours panel', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('draws the day and says it in words', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        from: hourIso(24),
        to: hourIso(0),
        coveredFrom: hourIso(30),
        budget: [],
        days: [],
        hours: [
          {
            hour: new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString(),
            workerBusyShare: 0.4,
            tries: { accepted: 1 },
          },
        ],
        distributions: {
          trySeconds: dist(),
          toolCallsPerTry: dist(),
          reviewSeconds: dist(),
          suiteSeconds: dist(),
          commandWaitSeconds: dist(),
        },
      }),
    )
    render(LastDay, { props: { projectId: 'p', ended: 0 } })
    expect(await screen.findByTestId('last-day-summary')).toHaveProperty(
      'textContent',
      '1 try ended in the last 24 hours: 1 kept, 0 not kept.',
    )
    expect(screen.getByTestId('last-day-chart').getAttribute('aria-label')).toContain('1 kept')
  })

  it('says so when the server keeps no history of the project', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code: 'not_found', message: 'no history' } }, { status: 404 }),
    )
    render(LastDay, { props: { projectId: 'p', ended: 0 } })
    expect(await screen.findByText('This server keeps no history of this project yet.')).toBeTruthy()
  })

  it('with no try in the window, says so without an empty chart', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        from: hourIso(24),
        to: hourIso(0),
        coveredFrom: new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString(),
        budget: [],
        days: [],
        hours: [],
        distributions: {
          trySeconds: dist(),
          toolCallsPerTry: dist(),
          reviewSeconds: dist(),
          suiteSeconds: dist(),
          commandWaitSeconds: dist(),
        },
      }),
    )
    render(LastDay, { props: { projectId: 'p', ended: 0 } })
    expect((await screen.findByTestId('last-day-summary')).textContent).toBe(
      'No try ended in the one hour this server has watched.',
    )
    expect(screen.queryByTestId('last-day-chart')).toBeNull()
  })
})

function dist() {
  return { count: 0, min: null, p50: null, p90: null, p99: null, max: null, mean: null }
}
