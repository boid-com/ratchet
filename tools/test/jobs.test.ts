/**
 * The landing gate takes at most half the machine (STEERING 19 Nov 17:23, "LOAD"): one setting,
 * `RATCHET_UI_JOBS`, gives the unit run and the browser run their workers; the budget suite keeps its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserWorkers, DEFAULT_JOBS, jobs, unitWorkers } from '../jobs.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('how many tests run at once', () => {
  it('six unit workers and four browser workers, unless RATCHET_UI_JOBS says otherwise', () => {
    expect(DEFAULT_JOBS).toBe(6)
    expect([unitWorkers({}), browserWorkers({})]).toEqual([6, 4])
    expect([unitWorkers({ RATCHET_UI_JOBS: '9' }), browserWorkers({ RATCHET_UI_JOBS: '9' })]).toEqual([9, 6])
    expect([unitWorkers({ RATCHET_UI_JOBS: '1' }), browserWorkers({ RATCHET_UI_JOBS: '1' })]).toEqual([1, 1])
    for (const bad of ['0', '-2', 'x', '1.5', ' ', '6 ']) {
      expect(() => jobs({ RATCHET_UI_JOBS: bad }), bad).toThrow('RATCHET_UI_JOBS must be a whole number')
    }
  })

  it('the unit run and the browser run take their workers from it', async () => {
    vi.stubEnv('RATCHET_UI_JOBS', '3')
    vi.stubEnv('RATCHET_UI_BUDGETS', '')
    const vitest = (await import('../../vitest.config.ts')).default
    const playwright = (await import('../../playwright.config.ts')).default
    expect(vitest.test?.maxWorkers).toBe(3)
    expect(playwright.workers).toBe(2)
  })

  it('the budget suite keeps its two browser workers', async () => {
    vi.stubEnv('RATCHET_UI_JOBS', '9')
    vi.stubEnv('RATCHET_UI_BUDGETS', '1')
    const playwright = (await import('../../playwright.config.ts')).default
    expect(playwright.workers).toBe(2)
  })
})
