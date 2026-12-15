/**
 * Unit tests for the duration of the full suite (docs/QUALITY.md section Q4): the `suite.measured`
 * journal event and the `suiteTime` metric.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { computeMetrics, metricsLines, suiteTime } from '../../src/metrics.mjs'
import { measureBaseline } from '../../src/regression.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const run = (ms, extra = {}) => ({ type: 'suite.measured', ts: `2026-11-19T00:00:${String(extra.at ?? 0).padStart(2, '0')}.000Z`, commit: 'c', state: 'pass', ms, passCount: null, ...extra })

test('suiteTime: nothing measured yet', () => {
  assert.deepEqual(suiteTime([]), { runs: 0, lastMs: null, lastAt: null, lastPassCount: null, firstMs: null, medianMs: null, growth: null })
  assert.equal(suiteTime([{ type: 'tick.start' }, run(null)]).runs, 0, 'an event without a duration is not a run')
})

test('suiteTime: the newest run, the first, the median of the newest five and the growth', () => {
  const events = [run(6000, { at: 1 }), { type: 'attempt.end' }, run(70000, { at: 2 }), run(190000, { at: 3 }), run(540000, { at: 4 }), run(600000, { at: 5 }), run(744000, { at: 6, passCount: 48 })]
  assert.deepEqual(suiteTime(events), {
    runs: 6, lastMs: 744000, lastAt: '2026-11-19T00:00:06.000Z', lastPassCount: 48, firstMs: 6000, medianMs: 540000, growth: 124,
  })
  assert.equal(suiteTime([run(100), run(300)]).medianMs, 200, 'an even number of runs: the mean of the middle two')
})

test('suiteTime: a run that decided nothing is not a measurement of the suite', () => {
  const events = [run(5000), run(600000, { state: 'undetermined' })]
  assert.equal(suiteTime(events).lastMs, 5000, 'a timeout says how long the limit is, not how long the suite takes')
  assert.equal(suiteTime([run(5000), run(9000, { state: 'fail' })]).lastMs, 9000, 'a failing run still ran the suite')
})

const withSuite = (project, cmd) => Object.freeze({
  ...project.ctx,
  config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { ...project.ctx.config.project.regression, cmd, timeoutSec: 20, format: 'exit', passCountRegex: '' } } },
})

test('measuring a baseline journals suite.measured with the commit, the result and the duration', async () => {
  const project = await makeProject()
  const ctx = withSuite(project, 'exit 0')
  await measureBaseline(ctx, { commit: project.head })
  const [event] = project.journal('suite.measured')
  assert.equal(event.commit, project.head)
  assert.equal(event.state, 'pass')
  assert.ok(Number.isInteger(event.ms) && event.ms >= 0, String(event.ms))
  assert.equal(event.passCount, null, 'the exit format has no count')

  await measureBaseline(withSuite(project, 'exit 1'), { commit: project.head })
  assert.deepEqual(project.journal('suite.measured').map((e) => e.state), ['pass', 'fail'])
})

test('a baseline cut short by the supervisor journals no measurement', async () => {
  const project = await makeProject()
  const controller = new AbortController()
  controller.abort()
  await measureBaseline(withSuite(project, 'sleep 5'), { commit: project.head, signal: controller.signal })
  assert.deepEqual(project.journal('suite.measured'), [])
})

test('metrics carry suiteTime once the suite was measured, and the text shows it', async () => {
  const project = await makeProject()
  const before = await computeMetrics(project.ctx)
  assert.equal(Object.hasOwn(before, 'suiteTime'), false, 'no key before the first measurement')
  await measureBaseline(withSuite(project, 'exit 0'), { commit: project.head })
  const metrics = await computeMetrics(project.ctx)
  assert.equal(metrics.suiteTime.runs, 1)
  assert.equal(metrics.suiteTime.growth === null || metrics.suiteTime.growth === 1, true)
  assert.match(metricsLines(metrics).join('\n'), /suiteTime: the full suite took/)
})
