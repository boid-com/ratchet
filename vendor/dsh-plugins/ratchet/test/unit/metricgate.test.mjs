import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import {
  SUM_TOLERANCE, createCoin, lookPlan, measureMetric, pairEffect, parseMetricValue, permutationP, prepareMetricCheckout, runMetricGate,
} from '../../src/metricgate.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const collected = []
const test = (name, fn) => collected.push([name, fn])

const METRIC = { cmd: 'cat score.txt', direction: 'max', minEffect: 0, relative: false, minPairs: 5, maxPairs: 15, alpha: 0.05, timeoutSec: 20, heldout: false, files: ['score.txt'] }
const FILES = { 'score.txt': '10\n', 'src/algo.txt': 'v1\n' }

/** The p-value of section 7.3 by plain enumeration of every sign pattern. */
function bruteForceP(effects) {
  const n = effects.length
  const total = effects.reduce((sum, value) => sum + value, 0)
  const scale = effects.reduce((sum, value) => sum + Math.abs(value), 0)
  let count = 0
  for (let mask = 0; mask < 2 ** n; mask += 1) {
    let sum = 0
    for (let i = 0; i < n; i += 1) sum += (mask >> i) & 1 ? -effects[i] : effects[i]
    if (sum >= total - SUM_TOLERANCE * scale) count += 1
  }
  return count / 2 ** n
}

/** A project with an improve task and a candidate commit that changes the given files. */
async function metricProject({ files = FILES, metric = {}, candidate = { 'score.txt': '20\n' }, config = {} } = {}) {
  const project = await makeProject({ files, config: { project: { protected: ['bench/**'] }, ...config } })
  const task = project.task({ id: 'speed', kind: 'improve', metric: { ...METRIC, ...metric } }, { status: 'running' })
  const built = await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files: candidate, message: 'candidate' })
  const run = (options = {}) => runMetricGate(project.ctx, { task, attempt: 1, base: project.head, candidate: built.commit, ...options })
  const evidence = (name = 'metric.json') => project.readState('evidence', 'speed', '1', name)
  return { project, ctx: project.ctx, task, candidate: built.commit, run, evidence }
}

// ---------------------------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------------------------

test('a metric value is a finite decimal literal on the last non-empty line; anything else is no value', () => {
  for (const [text, value] of [['42\n', 42], ['warming up\n3.25\n', 3.25], ['-7', -7], ['+0.5\n\n  \n', 0.5], ['.5', 0.5], ['5.', 5], ['1e3', 1000], ['2.5E-2\r\n', 0.025], ['  12  \n', 12], ['0', 0]]) {
    assert.equal(parseMetricValue(text), value, JSON.stringify(text))
  }
  for (const text of ['', '\n\n', 'Infinity', '-Infinity', 'NaN', '0x10', '1_000', '1,5', '12 ms', 'score: 12', '1e999', '12\nnot a number\n', '--5', '1.2.3', 'e5', '.']) {
    assert.equal(parseMetricValue(text), null, JSON.stringify(text))
  }
})

test('looks: n0 is the smallest n >= minPairs with 2^-n <= alpha / (maxPairs - n + 1), and every look uses that threshold', () => {
  assert.deepEqual(lookPlan({ minPairs: 5, maxPairs: 15, alpha: 0.05 }), { n0: 8, threshold: 0.00625, looks: 8 }, 'the defaults of section 7.3')
  assert.equal(lookPlan({ minPairs: 3, maxPairs: 4, alpha: 0.05 }), null, 'no look can reach its threshold: metric-unreachable')
  assert.deepEqual(lookPlan({ minPairs: 10, maxPairs: 15, alpha: 0.05 }), { n0: 10, threshold: 0.05 / 6, looks: 6 }, 'minPairs above the natural first look')
  assert.deepEqual(lookPlan({ minPairs: 5, maxPairs: 5, alpha: 0.05 }), { n0: 5, threshold: 0.05, looks: 1 }, 'a single look: 2^-5 <= 0.05')
  assert.equal(lookPlan({ minPairs: 4, maxPairs: 4, alpha: 0.05 }), null, '2^-4 > 0.05')
  assert.deepEqual(lookPlan({ minPairs: 1, maxPairs: 1, alpha: 0.5 }), { n0: 1, threshold: 0.5, looks: 1 }, 'equality reaches the threshold')
  for (const metric of [{ minPairs: 5, maxPairs: 15, alpha: 0.05 }, { minPairs: 2, maxPairs: 30, alpha: 0.01 }, { minPairs: 1, maxPairs: 40, alpha: 0.2 }]) {
    const plan = lookPlan(metric)
    assert.ok(2 ** -plan.n0 <= plan.threshold, 'the first look can reach the threshold')
    assert.equal(plan.threshold, metric.alpha / (metric.maxPairs - plan.n0 + 1))
    if (plan.n0 > metric.minPairs) assert.ok(2 ** -(plan.n0 - 1) > metric.alpha / (metric.maxPairs - plan.n0 + 2), 'and no earlier one could')
  }
})

test('the order generator is seeded: the same seed gives the same coin flips, and both sides come up', () => {
  const flips = (seed, n = 64) => {
    const coin = createCoin(seed)
    return Array.from({ length: n }, () => coin())
  }
  assert.deepEqual(flips(12345), flips(12345))
  assert.notDeepEqual(flips(12345), flips(12346))
  for (const seed of [0, 1, 7, 0xffffffff]) {
    const heads = flips(seed, 2000).filter(Boolean).length
    assert.ok(heads > 880 && heads < 1120, `seed ${seed}: ${heads} of 2000 is not a fair coin`)
  }
})

test('e_i = d_i - delta_i, with d oriented so that positive means better', () => {
  assert.deepEqual(pairEffect({ base: 10, candidate: 13, direction: 'max', minEffect: 0, relative: false }), { d: 3, delta: 0, e: 3 })
  assert.deepEqual(pairEffect({ base: 10, candidate: 13, direction: 'min', minEffect: 0, relative: false }), { d: -3, delta: 0, e: -3 })
  assert.deepEqual(pairEffect({ base: 10, candidate: 7, direction: 'min', minEffect: 2, relative: false }), { d: 3, delta: 2, e: 1 })
  assert.deepEqual(pairEffect({ base: -200, candidate: -150, direction: 'max', minEffect: 0.1, relative: true }), { d: 50, delta: 20, e: 30 }, 'relative: minEffect x |base_i|')
  assert.equal(pairEffect({ base: 100, candidate: 105, direction: 'max', minEffect: 0.1, relative: true }).e, -5, 'better, but by less than the required effect')
})

test('the exact sign-flip p-value, the identity included', () => {
  assert.equal(permutationP([]), 1)
  assert.equal(permutationP([5]), 0.5)
  assert.equal(permutationP([-5]), 1)
  assert.equal(permutationP([0, 0, 0]), 1, 'no difference at all: every pattern ties')
  assert.equal(permutationP([1, -1]), 0.75, 'sums 2, 0, 0, -2 against 0')
  assert.equal(permutationP([1, 2, 3, 4, 5, 6, 7, 8]), 1 / 256, 'every pair favours the candidate: only the identity reaches the sum')
  assert.equal(permutationP([3, 3, 3, 3, 3, 3, 3]), 1 / 128)
  assert.equal(permutationP([1, 1, 1, 1, 1, 1, 1, -1]), 9 / 256, 'the sum is 6: reached with no -1 term (1 pattern) or exactly one (8 patterns)')
  assert.throws(() => permutationP([1, Number.NaN]), TypeError)
})

test('the p-value equals plain enumeration, ties and rounding included', () => {
  // Sums that are equal in exact arithmetic but not in floating point: 0.1 + 0.2 + 0.3 has two orders.
  for (const effects of [[0.1, 0.2, 0.3], [0.1, 0.2, -0.3], [0.3, -0.1, -0.2, 0.6], [1e-12, 1, -1], [2, 2, -2, -2, 1], [7, 7, 7, 7, 7, 7, 7, 7, 7, -63]]) {
    assert.equal(permutationP(effects), bruteForceP(effects), JSON.stringify(effects))
  }
  assert.equal(permutationP([0.1, 0.2, -0.3]), 5 / 8, 'the two patterns whose sum is 0 up to rounding count, with 0.6, 0.4 and 0.2')
  let seed = 99
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  for (let round = 0; round < 60; round += 1) {
    const n = 1 + Math.floor(random() * 13)
    const integers = round % 2 === 0
    const effects = Array.from({ length: n }, () => (integers ? Math.round(random() * 8 - 3) : random() * 4 - 1.5))
    assert.equal(permutationP(effects), bruteForceP(effects), JSON.stringify(effects))
  }
})

test('the p-value stays exact and fast at the largest number of pairs', () => {
  const started = performance.now()
  assert.equal(permutationP(Array.from({ length: 40 }, (_, i) => i + 1)), 2 ** -40)
  assert.equal(permutationP(Array.from({ length: 31 }, () => 1)), 2 ** -31)
  assert.ok(performance.now() - started < 10_000)
})

// ---------------------------------------------------------------------------------------------
// One measurement
// ---------------------------------------------------------------------------------------------

test('measureMetric: the value, or undetermined when the run is not pass or prints no finite number', async () => {
  const { ctx, root } = await makeProject()
  const measure = (cmd) => measureMetric(ctx, { metric: { ...METRIC, cmd, timeoutSec: cmd.includes('sleep') ? 1 : 10 }, cwd: root, outputFile: join(root, 'm.out') })
  assert.deepEqual([(await measure('echo warming up; echo 12.5')).value, (await measure('echo 12.5')).state], [12.5, 'pass'])
  for (const cmd of ['echo Infinity', 'echo NaN', 'echo 12; echo done', 'true', 'echo 12; exit 1', 'echo 12; exit 127', 'ratchet-no-such-metric-1f', 'echo 12; sleep 30']) {
    const measured = await measure(cmd)
    assert.equal(measured.value, null, cmd)
    assert.equal(measured.state, 'undetermined', cmd)
    assert.notEqual(measured.detail, '', cmd)
  }
  // A long output: only its end is read.
  const long = await measure(`i=0; while [ $i -lt 4000 ]; do echo "line $i of the benchmark log, padded padded padded"; i=$((i+1)); done; echo 77`)
  assert.equal(long.value, 77)
})

// ---------------------------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------------------------

test('improved: every pair favours the candidate, so sampling stops at the first look (8 pairs with the defaults)', async () => {
  const { project, ctx, run, evidence, candidate } = await metricProject()
  const gate = await run()
  assert.deepEqual([gate.result, gate.outcome, gate.pairs, gate.n0, gate.threshold, gate.p], ['improved', null, 8, 8, 0.00625, 1 / 256])
  assert.deepEqual([gate.baseMean, gate.candidateMean], [10, 20])
  assert.equal(gate.feedback, null)

  const record = evidence()
  assert.equal(gate.file, join(ctx.stateDir, 'evidence', 'speed', '1', 'metric.json'))
  assert.deepEqual([record.taskId, record.attempt, record.base, record.candidate, record.result], ['speed', 1, project.head, candidate, 'improved'])
  assert.equal(record.seed, gate.seed)
  assert.ok(Number.isInteger(record.seed))
  assert.equal(record.pairs.length, 8)
  for (const pair of record.pairs) {
    assert.ok(pair.order === 'base-first' || pair.order === 'candidate-first')
    assert.deepEqual([pair.base, pair.candidate, pair.d, pair.e], [10, 20, 10, 10])
  }
  assert.deepEqual(record.looks, [{ n: 8, p: 1 / 256 }], 'no look before n0')
  assert.deepEqual([record.n0, record.threshold], [8, 0.00625])
  assert.deepEqual(project.journal('metric.result').map((e) => [e.taskId, e.attempt, e.result, e.pairs]), [['speed', 1, 'improved', 8]])
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [], 'the scratch repositories are removed')
  assert.ok(!existsSync(ctx.paths.ioRoot()) || readdirSync(ctx.paths.ioRoot()).length === 0)
})

test('the order within each pair comes from the seed: the same seed replays the same orders, and both orders occur', async () => {
  const { run, evidence } = await metricProject({ candidate: { 'src/algo.txt': 'v2\n' }, metric: { minPairs: 5, maxPairs: 15 } })
  const first = await run({ seed: 4242 })
  assert.deepEqual([first.result, first.pairs, first.seed], ['not-improved', 15, 4242])
  const orders = evidence().pairs.map((pair) => pair.order)
  assert.equal(orders.length, 15)
  assert.equal(new Set(orders).size, 2, 'base first and candidate first both occur')
  await run({ seed: 4242 })
  assert.deepEqual(evidence().pairs.map((pair) => pair.order), orders)
  await run({ seed: 4243 })
  assert.notDeepEqual(evidence().pairs.map((pair) => pair.order), orders)
})

test('not-improved: no difference means maxPairs is reached without a look at or below the threshold', async () => {
  const { project, run, evidence } = await metricProject({ candidate: { 'src/algo.txt': 'v2\n' }, metric: { minPairs: 5, maxPairs: 8 } })
  const gate = await run()
  assert.deepEqual([gate.result, gate.outcome, gate.pairs, gate.n0, gate.p], ['not-improved', 'not-improved', 8, 6, 1])
  assert.match(gate.feedback, /^not-improved/)
  assert.ok(gate.feedback.includes('10'), 'the feedback names the measured means')
  assert.deepEqual(evidence().looks.map((look) => look.n), [6, 7, 8], 'a look at every n from n0 to maxPairs')
  assert.deepEqual(project.journal('metric.result').map((e) => [e.result, e.pairs]), [['not-improved', 8]])
})

test('the effect size is inside the test: better by less than minEffect is not improved; direction min orients the difference', async () => {
  const small = await metricProject({ metric: { minEffect: 15, minPairs: 5, maxPairs: 6 } })
  assert.equal((await small.run()).result, 'not-improved', 'better by 10, required 15')
  const enough = await metricProject({ metric: { minEffect: 9, minPairs: 5, maxPairs: 8 } })
  assert.equal((await enough.run()).result, 'improved')
  const relative = await metricProject({ metric: { minEffect: 1.5, relative: true, minPairs: 5, maxPairs: 6 } })
  assert.equal((await relative.run()).result, 'not-improved', 'better by 10, required 1.5 x |10|')
  assert.deepEqual(relative.evidence().pairs[0].e, -5)

  const lowerIsBetter = await metricProject({ metric: { direction: 'min', minPairs: 5, maxPairs: 6 } })
  assert.equal((await lowerIsBetter.run()).result, 'not-improved', 'the candidate scores higher, and lower is better')
  const faster = await metricProject({ metric: { direction: 'min', minPairs: 5, maxPairs: 8 }, candidate: { 'score.txt': '4\n' } })
  const gate = await faster.run()
  assert.deepEqual([gate.result, gate.pairs], ['improved', 6])
})

test('undetermined on the candidate while the base gives a value is attributed to the candidate: outcome not-improved', async () => {
  const { project, run, evidence } = await metricProject({ candidate: { 'score.txt': 'Infinity\n' } })
  const gate = await run()
  assert.deepEqual([gate.result, gate.outcome, gate.cause, gate.pairs], ['undetermined', 'not-improved', null, 0])
  assert.match(gate.feedback, /^not-improved/)
  const [pair] = evidence().pairs
  assert.deepEqual([pair.base, pair.candidate, pair.undetermined], [10, null, 'candidate'], 'the base of that pair was measured to know whose fault it is')
  assert.deepEqual(project.journal('metric.result').map((e) => [e.result, e.pairs]), [['undetermined', 0]])
})

test('undetermined on the base is not the candidate\'s doing: outcome infra with cause gate', async () => {
  const brokenBase = await metricProject({ files: { ...FILES, 'score.txt': 'not a number\n' } })
  const gate = await brokenBase.run()
  assert.deepEqual([gate.result, gate.outcome, gate.cause], ['undetermined', 'infra', 'gate'])
  assert.equal(gate.feedback, null)

  const failing = await metricProject({ metric: { cmd: 'cat score.txt; exit 1' } })
  assert.deepEqual([(await failing.run()).result, (await failing.run()).outcome], ['undetermined', 'infra'], 'a metric run that is not pass')
})

test('setup that does not pass in a metric checkout is infra with cause setup; a missing commit is infra with cause git', async () => {
  const setup = await metricProject({ config: { project: { protected: ['bench/**'], setup: { cmd: 'exit 1' } } } })
  assert.deepEqual(await setup.run().then((gate) => [gate.result, gate.outcome, gate.cause]), ['undetermined', 'infra', 'setup'])
  const { ctx, task, project } = await metricProject()
  const gone = await runMetricGate(ctx, { task, attempt: 1, base: project.head, candidate: 'f'.repeat(40) })
  assert.deepEqual([gone.result, gone.outcome, gone.cause], ['undetermined', 'infra', 'git'])
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
})

test('a metric that cannot reach its threshold never reports an improvement', async () => {
  const { run } = await metricProject({ metric: { minPairs: 3, maxPairs: 4 } })
  const gate = await run()
  assert.deepEqual([gate.result, gate.outcome, gate.pairs], ['undetermined', 'infra', 0])
})

test('the re-run after a replay writes metric-replay.json and marks its journal event', async () => {
  const { project, run, evidence } = await metricProject()
  await run()
  const replay = await run({ replay: true })
  assert.equal(replay.result, 'improved')
  assert.equal(evidence('metric-replay.json').replay, true)
  assert.equal(evidence().replay, undefined, 'the first evidence is kept')
  assert.deepEqual(project.journal('metric.result').map((e) => e.replay === true), [false, true])
})

test('a held-out metric: its files come from .ratchet/heldout into the supervisor\'s checkouts only', async () => {
  const { project, ctx, run, task } = await metricProject({
    files: { 'src/algo.txt': 'v1\n' },
    candidate: { 'src/algo.txt': 'v2\n' },
    metric: { cmd: 'sh bench/score.sh', heldout: true, files: ['bench/score.sh'], minPairs: 5, maxPairs: 8 },
  })
  ctx.integrity.write(join(ctx.paths.heldoutDir(), 'bench', 'score.sh'), 'if grep -q v2 src/algo.txt; then echo 30; else echo 10; fi\n')
  const gate = await run()
  assert.deepEqual([gate.result, gate.baseMean, gate.candidateMean], ['improved', 10, 30])
  assert.equal(project.show(project.head, 'bench/score.sh'), null, 'the metric is not in the repository')

  // A candidate that puts its own file where the held-out metric goes is measured by the held-out one.
  const cheat = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'bench/score.sh': 'echo 9999\n' }, message: 'cheat' })
  const cheated = await runMetricGate(ctx, { task, attempt: 2, base: project.head, candidate: cheat.commit })
  assert.deepEqual([cheated.result, cheated.candidateMean], ['not-improved', 10])

  const checkout = join(project.root, 'checkout')
  assert.deepEqual(prepareMetricCheckout(ctx, { metric: { ...METRIC, heldout: true, files: ['bench/missing.sh'] }, cwd: checkout }).ok, false)
  assert.deepEqual(prepareMetricCheckout(ctx, { metric: METRIC, cwd: checkout }), { ok: true, problem: null }, 'nothing to write for a metric in the repository')
})

test('an interrupted metric gate is aborted', async () => {
  const { run } = await metricProject({ metric: { cmd: 'sleep 20; cat score.txt' } })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 400)
  const gate = await run({ signal: controller.signal })
  assert.deepEqual([gate.result, gate.outcome], ['aborted', 'aborted'])
})

test('noise without a real difference is not accepted, although the candidate scored higher in the first pair', async () => {
  // The metric reads its value from a list outside the repository, one line per run, chosen by which
  // checkout it runs in; the candidate wins the first pair and most pairs, but not beyond noise.
  const project = await makeProject({ files: FILES })
  const values = { base: [10, 12, 9, 11, 13, 10, 12, 9, 11, 10, 13, 9, 12, 11, 10], candidate: [14, 11, 12, 10, 15, 9, 13, 12, 10, 12, 11, 12, 13, 9, 12] }
  for (const side of ['base', 'candidate']) writeFileSync(join(project.root, `${side}.txt`), `${values[side].join('\n')}\n`)
  const cmd = `side=base; grep -q v2 src/algo.txt && side=candidate; n=$(cat '${project.root}'/$side.count 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${project.root}'/$side.count; sed -n "\${n}p" '${project.root}'/$side.txt`
  const task = project.task({ id: 'speed', kind: 'improve', metric: { ...METRIC, cmd } }, { status: 'running' })
  const candidate = await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/algo.txt': 'v2\n' }, message: 'candidate' })
  const gate = await runMetricGate(project.ctx, { task, attempt: 1, base: project.head, candidate: candidate.commit })
  assert.deepEqual([gate.result, gate.pairs], ['not-improved', 15], 'decided only when maxPairs is reached')
  assert.ok(gate.candidateMean > gate.baseMean, 'the candidate has the higher mean, and is still not kept')
  const record = project.readState('evidence', 'speed', '1', 'metric.json')
  assert.ok(record.pairs[0].candidate > record.pairs[0].base)
  assert.ok(record.looks.every((look) => look.p > record.threshold))
  assert.equal(readFileSync(join(project.root, 'base.count'), 'utf8').trim(), '15')
  assert.equal(readFileSync(join(project.root, 'candidate.count'), 'utf8').trim(), '15')
})

describe('metricgate', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
