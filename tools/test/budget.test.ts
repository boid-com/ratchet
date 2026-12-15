/** RULINGS 31: `budget()` prints a measurement in the gate and enforces its bound only in the budget suite. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { budget, OverBudget } from '../budgets/budget.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('budget() (RULINGS 31)', () => {
  it('in the gate, prints the number and its bound and never fails, even when over', () => {
    vi.stubEnv('RATCHET_UI_BUDGETS', '')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(budget('a slow thing', 2500, { below: 2000 })).toBe(2500)
    expect(log).toHaveBeenCalledWith(
      'budget: a slow thing: 2500 ms (budget: below 2000 ms) — over, not enforced in the gate',
    )
  })

  it('in npm run test:budgets, a number over its bound fails with the measurement; one within passes', () => {
    vi.stubEnv('RATCHET_UI_BUDGETS', '1')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => budget('a slow thing', 2500, { below: 2000 })).toThrow(OverBudget)
    expect(() => budget('a slow thing', 2500, { below: 2000 })).toThrow('over budget: a slow thing: 2500 ms')
    expect(() => budget('exactly the bound', 2000, { below: 2000 })).toThrow(OverBudget)
    expect(budget('a quick thing', 120, { below: 2000 })).toBe(120)
  })

  it('a floor ("at least") is enforced the same way, in its own unit', () => {
    vi.stubEnv('RATCHET_UI_BUDGETS', '1')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => budget('frame rate', 24.5, { atLeast: 30, unit: 'fps' })).toThrow('24.5 fps (budget: at least 30 fps)')
    expect(budget('frame rate', 30, { atLeast: 30, unit: 'fps' })).toBe(30)
  })
})
