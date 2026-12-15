/**
 * Budget bounds (RULINGS 31). A test that measures how fast or how big something is reports the number
 * through `budget()`: in the landing gate the number is printed and never fails the test (the machine runs
 * ten lanes at once and the wall clock measures them); in `npm run test:budgets`, which runs alone under the
 * landing lock, the bound is enforced. Works in Vitest and Playwright alike (it throws, it does not use
 * either `expect`).
 *
 *   budget('A3.1 file change → delta', ms, { below: 2000 })
 *   budget('B2.4 frames a second while 1,000 deltas arrive', fps, { atLeast: 30, unit: 'fps' })
 *
 * Tests that only measure (nothing functional to check in the gate) go in a `*.budget.test.ts` file
 * (Vitest) or carry the `@budget` tag (Playwright); the gate skips them.
 */

/** True in `npm run test:budgets`: bounds are enforced. (Read without Node's types: web tests import this.) */
export function enforced(): boolean {
  return (
    (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.RATCHET_UI_BUDGETS === '1'
  )
}

export interface Bound {
  /** The measurement must be strictly below this. */
  below?: number
  /** The measurement must be at least this. */
  atLeast?: number
  unit?: string
}

export class OverBudget extends Error {}

/** Print `measured` against its bound; throw `OverBudget` when it misses it and bounds are enforced. */
export function budget(what: string, measured: number, bound: Bound): number {
  const unit = bound.unit ?? 'ms'
  const round = (n: number | undefined) => (n === undefined || Number.isInteger(n) ? n : Number(n.toFixed(1)))
  const limit =
    bound.below !== undefined ? `below ${round(bound.below)} ${unit}` : `at least ${round(bound.atLeast)} ${unit}`
  const met =
    (bound.below === undefined || measured < bound.below) && (bound.atLeast === undefined || measured >= bound.atLeast)
  const line = `${what}: ${Number.isInteger(measured) ? measured : measured.toFixed(1)} ${unit} (budget: ${limit})`
  const enforce = enforced()
  console.log(`budget: ${line}${met ? '' : enforce ? ' — OVER' : ' — over, not enforced in the gate'}`)
  if (!met && enforce) throw new OverBudget(`over budget: ${line}`)
  return measured
}
