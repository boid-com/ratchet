import type { LastLook, RunHealth, SpendPricing } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { aboutCost, formatCost, formatDollars } from '../../src/lib/format/time.ts'
import { usageLine } from '../../src/lib/transcript/format.ts'
import { figureWords } from '../../src/lib/usage/words.ts'
import SinceLastLook from '../../src/routes/history/SinceLastLook.svelte'
import HealthPanel from '../../src/routes/now/HealthPanel.svelte'
import { health } from '../fixtures/project-view.ts'

/**
 * F-FU2 items 4 and 5: money the page shows is true. Calls of a scripted or a local agent, which Ratchet
 * charges when its runner is marked "frontier", are never priced as cloud calls (the demo sandbox's Health
 * said "187 cloud-model calls, about $93.50"); and a small amount is "under $0.01", never "$0.00" (a Haiku
 * run of $0.004).
 */
const CLOUD: SpendPricing = { priced: 'cloud', notCloud: [] }
const SCRIPTED: SpendPricing = { priced: 'none', notCloud: [{ runner: 'reviewer', kind: 'scripted' }] }
const today = (over: Partial<RunHealth['frontierToday']>) => ({
  health: health({ frontierToday: { ...health().frontierToday, ...over } }),
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Health’s money', () => {
  it('shows the demo’s scripted reviewer as calls against the limit, with no money', () => {
    render(HealthPanel, {
      props: today({ calls: 187, usd: 93.5, maxCalls: 100_000, maxUsd: 100_000, usdPerHour: 15.6, pricing: SCRIPTED }),
    })
    const spend = screen.getByTestId('health-spend')
    expect(spend.textContent).toContain('187 of 100,000 calls')
    expect(spend.textContent).not.toContain('$')
    expect(spend.textContent).not.toContain('Cloud models')
    expect(screen.getByTestId('health-not-cloud').textContent).toContain('reviewer (a scripted agent)')
    expect(screen.getByTestId('health-not-cloud').textContent).toContain('cost nothing')
  })

  it('says when Ratchet’s estimate also prices calls that cost nothing', () => {
    render(HealthPanel, {
      props: today({
        calls: 10,
        usd: 5,
        pricing: { priced: 'mixed', notCloud: [{ runner: 'helper', kind: 'local' }] },
      }),
    })
    expect(screen.getByTestId('health-spend').textContent).toContain('$5 of $150')
    expect(screen.getByTestId('health-not-cloud').textContent).toContain('helper (a local agent)')
  })

  it('a cloud spend of a fraction of a cent is "under $0.01", not "$0.00" or "$0"', () => {
    render(HealthPanel, { props: today({ calls: 1, usd: 0.004, maxUsd: 20, usdPerHour: 0, pricing: CLOUD }) })
    const spend = screen.getByTestId('health-spend').textContent ?? ''
    expect(spend).toContain('under $0.01 of $20')
    expect(spend).not.toContain('$0.00')
    expect(spend).not.toMatch(/\$0 of/)
    expect(screen.queryByTestId('health-not-cloud')).toBeNull()
  })
})

describe('small amounts', () => {
  it('are "under $0.01" wherever the page writes a cost', () => {
    expect(formatCost(0.004)).toBe('under $0.01')
    expect(formatCost(0)).toBe('$0.00')
    expect(formatCost(0.42)).toBe('$0.42')
    expect(aboutCost(0.004)).toBe('under $0.01')
    expect(aboutCost(3.5)).toBe('about $3.50')
    expect(formatDollars(0.004)).toBe('under $0.01')
    expect(formatDollars(150)).toBe('$150')
    // The run header's usage line (a Haiku run of $0.004).
    const usage = {
      inputTokens: 12,
      outputTokens: 194,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      usd: 0.004,
    }
    expect(usageLine(usage as never)).toBe('12 in · 194 out tokens · under $0.01')
    // The usage card.
    const totals = {
      runs: 1,
      sums: { usd: 0.004 },
      reportedBy: { usd: 1 },
      usdEstimated: false,
    }
    expect(figureWords(totals as never, 'usd').text).toBe('under $0.01')
  })
})

describe('"Since you last looked" spend', () => {
  function serve(spend: NonNullable<NonNullable<LastLook['summary']>['spend']>) {
    const at = '2026-11-19T00:00:00.000Z'
    const look = {
      at,
      summary: {
        from: at,
        to: '2026-11-19T06:00:00.000Z',
        coveredFrom: at,
        counts: { tries: 1, accepted: 1, failed: 0, asked: 0, answered: 0, operatorActions: 0, rollbacks: 0 },
        accepted: [{ seq: 3, at, taskId: 'T1', title: 'Add', commit: null, satisfied: false }],
        failed: [],
        asked: [],
        answered: [],
        operatorActions: [],
        rollbacks: [],
        stops: [],
        spend,
      },
    }
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(look), { status: 200 }))
  }

  it('leaves out calls that cost nothing; writes a small cloud spend as "under $0.01"', async () => {
    serve({ calls: 187, usd: 93.5, complete: true, pricing: SCRIPTED })
    const first = render(SinceLastLook, { props: { projectId: 'demo' } })
    await screen.findByTestId('since-last-look')
    expect(screen.queryByTestId('since-spend')).toBeNull()
    first.unmount()

    serve({ calls: 1, usd: 0.004, complete: true, pricing: CLOUD })
    render(SinceLastLook, { props: { projectId: 'demo' } })
    expect((await screen.findByTestId('since-spend')).textContent?.trim()).toBe('1 cloud-model call, under $0.01')
  })
})
