/**
 * Review finding gates-2: under `regression.format: "tap"` a test is identified by its description
 * (DESIGN.md section 4). In TAP the description is the text before the `#` that starts the directive /
 * comment section; `parseTapLine` (src/regression.mjs) strips only a `# SKIP` / `# TODO` directive, so a
 * `# time=...` trailer stays part of the test's identity.
 *
 * node-tap / tapjs (`tap -R tap`) prints every subtest's result line with such a trailer:
 *
 *     ok 1 - test/a.js # time=123.4ms
 *
 * The timing differs on every run, so every subtest that passed on the baseline is "lost" on every
 * candidate, including one identical to the baseline. The re-run loses exactly the baseline's stale keys
 * again, so `judgeRerun` does not call it flaky and the step is a regression `fail` (gate-fail in
 * `attributeGate`). Nothing can be accepted on such a project.
 *
 * These tests fail on the current code and pass once the comment is cut from the description.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { compareRegression, judgeRerun, measureRun, parseTap, parseTapLine, regressionStep } from '../../src/regression.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

/** What `tap -R tap` (node-tap v16 / tapjs) prints for two test files, with the given timings. */
function nodeTapOutput([a1, a2, b1, top]) {
  return [
    'TAP version 13',
    '# Subtest: test/a.js',
    '    # Subtest: adds numbers',
    '        ok 1 - should be equal',
    '        1..1',
    `    ok 1 - adds numbers # time=${a1}ms`,
    '    1..1',
    `    # time=${a2}ms`,
    `ok 1 - test/a.js # time=${a2}ms`,
    '',
    '# Subtest: test/b.js',
    '    ok 1 - should be truthy',
    '    1..1',
    `    # time=${b1}ms`,
    `ok 2 - test/b.js # time=${b1}ms`,
    '',
    '1..2',
    `# time=${top}ms`,
    '',
  ].join('\n')
}

const result = { state: 'pass', reason: 'exit', detail: 'exit code 0', exitCode: 0, truncated: false }
const tapRun = (output) => measureRun({ format: 'tap', result, output })
/** A `state.baselines` entry as `measureBaseline` stores it. */
const baselineOf = (m) => ({
  state: m.state, exitCode: m.exitCode, passCount: m.passCount, passed: m.passed, failed: m.failed,
  at: '2026-11-14T00:00:00.000Z', format: m.format, run: m.run, detail: m.detail,
})

const BASELINE_OUT = nodeTapOutput(['3.21', '15.033', '8.5', '432.555'])
const CANDIDATE_OUT = nodeTapOutput(['3.98', '16.402', '9.1', '440.017'])
const RERUN_OUT = nodeTapOutput(['3.55', '15.871', '8.7', '437.902'])

describe('gates-2: a TAP comment after # is not part of the test identity', () => {
  test('a "# time=" trailer is not part of the description', () => {
    assert.deepEqual(parseTapLine('ok 1 - test/a.js # time=123.4ms'), { ok: true, directive: null, description: 'test/a.js' })
    const tap = parseTap(BASELINE_OUT)
    assert.deepEqual(Object.keys(tap.passed).sort(), ['adds numbers', 'should be equal', 'should be truthy', 'test/a.js', 'test/b.js'])
  })

  test('the same suite with different timings loses no test', () => {
    const comparison = compareRegression(baselineOf(tapRun(BASELINE_OUT)), tapRun(CANDIDATE_OUT))
    assert.deepEqual(comparison.lost, [], `an unchanged suite lost: ${comparison.lost.join('; ')}`)
    assert.equal(comparison.state, 'pass')
  })

  test('the re-run loses the same stale keys, so it is not even judged flaky: a recorded regression failure', () => {
    const baseline = baselineOf(tapRun(BASELINE_OUT))
    const first = compareRegression(baseline, tapRun(CANDIDATE_OUT))
    const second = compareRegression(baseline, tapRun(RERUN_OUT))
    // On the current code both runs fail with the identical lost set, and judgeRerun says "not flaky".
    if (first.state === 'fail') {
      assert.deepEqual(judgeRerun(first, second), { flaky: false, differing: [] })
    }
    assert.equal(first.state, 'pass', `a correct candidate is rejected: ${first.detail}`)
  })

  test('end to end: the regression step on an unchanged node-tap suite passes', async () => {
    const project = await makeProject()
    const counter = join(project.root, 'runs')
    const script = join(project.root, 'suite.sh')
    const outs = [CANDIDATE_OUT, RERUN_OUT]
    outs.forEach((text, index) => writeFileSync(join(project.root, `run${index + 1}.tap`), text))
    writeFileSync(script, `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'\ncat '${project.root}/run'$n'.tap'\n`)
    const config = { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd: `sh '${script}'`, timeoutSec: 20, format: 'tap', passCountRegex: '' } } }
    const ctx = Object.freeze({ ...project.ctx, config })
    const step = await regressionStep(ctx, {
      cwd: project.root,
      baseline: baselineOf(tapRun(BASELINE_OUT)),
      outputFile: join(project.root, 'regression.out'),
      rerunOutputFile: join(project.root, 'regression-rerun.out'),
    })
    assert.equal(
      step.state,
      'pass',
      `state ${step.state}, flaky ${step.flaky}, runs ${readFileSync(counter, 'utf8').trim()}, lost: ${step.comparison.lost.join('; ')}`,
    )
  })

  test('guard for the fix: a "#" inside a description that is not a trailer comment is kept (existing unit test)', () => {
    assert.equal(parseTapLine('ok 7 issue #12 is fixed').description, 'issue #12 is fixed')
    assert.deepEqual(parseTapLine('ok 2 - beta # SKIP not on this machine'), { ok: true, directive: 'SKIP', description: 'beta' })
  })
})
