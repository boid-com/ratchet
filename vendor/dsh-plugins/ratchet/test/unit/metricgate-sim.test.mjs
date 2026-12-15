// Simulation of the metric gate's sequential test (DESIGN 7.3) using its exported pure functions.
// The gate's own loop over real commands is covered in metricgate.test.mjs; this file checks the
// statistics: with no real difference the procedure accepts at most about alpha of the time, and with
// a real difference it accepts most of the time.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lookPlan, pairEffect, permutationP } from '../../src/metricgate.mjs'

/** Seeded uniform generator in [0, 1) (mulberry32). */
function uniform(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Measurement noise generators: each returns one noisy measurement around 0. */
const NOISE = {
  normal: (u) => () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u()),
  // Timing-like noise: skewed with a long right tail.
  exponential: (u) => () => -Math.log(1 - u()),
  // Occasional huge outliers.
  heavy: (u) => () => (u() < 0.05 ? 50 : 1) * (u() - 0.5),
}

/**
 * Run the sequential procedure of section 7.3 once.
 * @returns {boolean} true when some look reached the threshold (the gate's "improved")
 */
function trial({ metric, plan, base, candidate }) {
  const effects = []
  for (let n = 1; n <= metric.maxPairs; n += 1) {
    const b = base()
    const c = candidate()
    effects.push(pairEffect({ base: b, candidate: c, direction: metric.direction, minEffect: metric.minEffect, relative: metric.relative }).e)
    if (n >= plan.n0 && permutationP(effects) <= plan.threshold) return true
  }
  return false
}

function acceptRate({ metric, noise, shift, trials, seed }) {
  const plan = lookPlan(metric)
  assert.ok(plan, 'the metric must be reachable')
  const u = uniform(seed)
  const draw = NOISE[noise](u)
  let accepted = 0
  for (let i = 0; i < trials; i += 1) {
    const base = () => 100 + draw()
    // "max" direction: a positive shift is an improvement.
    const candidate = () => 100 + shift + draw()
    if (trial({ metric, plan, base, candidate })) accepted += 1
  }
  return accepted / trials
}

const DEFAULTS = { direction: 'max', minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05 }

test('7.3 with no real difference the sequential test accepts at most about alpha (3,000 trials per noise shape)', () => {
  for (const noise of Object.keys(NOISE)) {
    const rate = acceptRate({ metric: DEFAULTS, noise, shift: 0, trials: 3000, seed: 17 })
    // alpha = 0.05 bounds the false-accept rate; allow for sampling error (3 standard errors is about 0.012).
    assert.ok(rate <= 0.062, `${noise}: accepted ${rate} of no-difference trials`)
  }
})

test('7.3 a greedy "keep it if the score went up" rule would accept about half of the same no-difference trials', () => {
  const u = uniform(23)
  const draw = NOISE.normal(u)
  let greedy = 0
  for (let i = 0; i < 3000; i += 1) if (100 + draw() > 100 + draw()) greedy += 1
  const rate = greedy / 3000
  assert.ok(rate > 0.45 && rate < 0.55, `greedy accepted ${rate}`)
})

test('7.3 power: about half of one-standard-deviation improvements and nearly all two-standard-deviation ones are accepted', () => {
  // The price of the corrected repeated looks: small real gains are often not kept within 15 pairs.
  const one = acceptRate({ metric: DEFAULTS, noise: 'normal', shift: 1, trials: 1000, seed: 5 })
  assert.ok(one >= 0.45, `accepted ${one} of one-SD improvements`)
  const two = acceptRate({ metric: DEFAULTS, noise: 'normal', shift: 2, trials: 1000, seed: 7 })
  assert.ok(two >= 0.95, `accepted ${two} of two-SD improvements`)
})

test('7.3 minEffect: a true difference exactly equal to minEffect is accepted at most about alpha', () => {
  const metric = { ...DEFAULTS, minEffect: 2 }
  const rate = acceptRate({ metric, noise: 'normal', shift: 2, trials: 3000, seed: 41 })
  assert.ok(rate <= 0.062, `accepted ${rate} with an effect equal to minEffect`)
  const bigger = acceptRate({ metric, noise: 'normal', shift: 4, trials: 1000, seed: 43 })
  assert.ok(bigger >= 0.6, `accepted ${bigger} with an effect of twice minEffect`)
})

test('7.3 the default look plan: first look at 8 pairs, threshold 0.05 / 8', () => {
  assert.deepEqual(lookPlan(DEFAULTS), { n0: 8, threshold: 0.00625, looks: 8 })
  assert.equal(lookPlan({ minPairs: 3, maxPairs: 4, alpha: 0.05 }), null)
})
