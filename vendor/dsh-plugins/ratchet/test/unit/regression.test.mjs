import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import {
  BASELINE_KEEP, baselineAcceptable, baselineKey, cachedBaseline, changeState, compareRegression, ensureBaseline, judgeRerun,
  measureBaseline, measureRun, parseCount, parseTap, parseTapLine, regressionReceipt, regressionStep, runStep, stepReceipt,
} from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const TAP_BASE = ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry', '1..4', ''].join('\n')

/** A command result as the executor returns it. */
const result = (state, extra = {}) => ({
  state,
  reason: state === 'undetermined' ? 'timeout' : 'exit',
  detail: state === 'pass' ? 'exit code 0' : state === 'fail' ? 'exit code 1' : 'timed out after 5 s',
  exitCode: state === 'pass' ? 0 : state === 'fail' ? 1 : null,
  truncated: false,
  ...extra,
})

const tapRun = (text, state = 'pass', extra = {}) => measureRun({ format: 'tap', result: result(state, extra), output: text })
const countRun = (text, state = 'pass', extra = {}) => measureRun({ format: 'count', result: result(state, extra), output: text, passCountRegex: '^# pass (\\d+)$' })
const exitRun = (state) => measureRun({ format: 'exit', result: result(state), output: '' })
/** A baseline entry as `measureBaseline` stores it. */
const baselineOf = (measurement) => ({
  state: measurement.state, exitCode: measurement.exitCode, passCount: measurement.passCount, passed: measurement.passed, failed: measurement.failed,
  at: '2026-11-14T00:00:00.000Z', format: measurement.format, run: measurement.run, detail: measurement.detail,
})

describe('regression: tap parsing (section 4)', () => {
  test('result lines are ok / not ok lines; the description excludes the number', () => {
    assert.deepEqual(parseTapLine('ok 1 - alpha'), { ok: true, directive: null, description: 'alpha' })
    assert.deepEqual(parseTapLine('not ok 12 - beta gamma'), { ok: false, directive: null, description: 'beta gamma' })
    assert.deepEqual(parseTapLine('ok'), { ok: true, directive: null, description: '' })
    assert.deepEqual(parseTapLine('ok 3'), { ok: true, directive: null, description: '' })
    assert.deepEqual(parseTapLine('ok - no number'), { ok: true, directive: null, description: 'no number' })
    assert.deepEqual(parseTapLine('ok 7 issue #12 is fixed'), { ok: true, directive: null, description: 'issue #12 is fixed' })
    for (const line of ['okay then', 'not okay', '# ok 1 - comment', '1..4', 'TAP version 13', 'ok: true', '']) {
      assert.equal(parseTapLine(line), null, JSON.stringify(line))
    }
  })

  test('a # SKIP or # TODO directive is recognised in any case and removed from the description', () => {
    assert.deepEqual(parseTapLine('ok 2 - beta # SKIP not on this machine'), { ok: true, directive: 'SKIP', description: 'beta' })
    assert.deepEqual(parseTapLine('not ok 2 - beta # TODO later'), { ok: false, directive: 'TODO', description: 'beta' })
    assert.deepEqual(parseTapLine('ok 5 # skip'), { ok: true, directive: 'SKIP', description: '' })
    assert.deepEqual(parseTapLine('ok 5 - x #todo'), { ok: true, directive: 'TODO', description: 'x' })
    assert.equal(parseTapLine('ok 5 - write the # todos page').directive, null, 'a word that merely starts with todo is not a directive')
  })

  test('subtests count, directives are not passes, and descriptions are counted by occurrence', () => {
    const tap = parseTap(`${TAP_BASE}\nnot ok 5 - broken\nok 6 - later # TODO\nok 7 - skipped # SKIP\r\n`)
    assert.equal(tap.resultLines, 8)
    assert.equal(tap.passCount, 5)
    assert.deepEqual(tap.passed, { alpha: 1, beta: 1, 'nested gamma': 1, retry: 2 })
    assert.deepEqual(tap.failed, { broken: 1 })
    assert.deepEqual(tap.present.sort(), ['alpha', 'beta', 'broken', 'later', 'nested gamma', 'retry', 'skipped'])
    assert.deepEqual(parseTap('no results here\n'), { resultLines: 0, passCount: 0, passed: {}, failed: {}, present: [] })
    assert.deepEqual(Object.keys(parseTap('ok 1 - __proto__\n').passed), ['__proto__'], 'any description is just a key')
  })

  test('a comment after a free-standing # is not part of the description, so timings do not change a test identity', () => {
    // node-tap / tapjs print a duration comment on every file-level and subtest result line.
    assert.deepEqual(parseTapLine('ok 1 - test/a.js # time=123.4ms'), { ok: true, directive: null, description: 'test/a.js' })
    assert.deepEqual(parseTapLine('not ok 2 - adds numbers\t# time=3s'), { ok: false, directive: null, description: 'adds numbers' })
    assert.deepEqual(parseTapLine('ok 3 - gamma # any other comment'), { ok: true, directive: null, description: 'gamma' })
    assert.deepEqual(parseTapLine('ok 4 - delta #'), { ok: true, directive: null, description: 'delta' })
    // A # inside a word, or escaped, belongs to the description.
    assert.equal(parseTapLine('ok 5 - issue #12 is fixed').description, 'issue #12 is fixed')
    assert.equal(parseTapLine('ok 6 - a \\# b').description, 'a \\# b')
    assert.deepEqual(parseTapLine('ok 7 - beta # SKIP not here # time=1ms'), { ok: true, directive: 'SKIP', description: 'beta' })

    const run = (a, b) => tapRun([
      'TAP version 13',
      '# Subtest: test/a.js',
      `    ok 1 - adds numbers # time=${a}ms`,
      '    1..1',
      `ok 1 - test/a.js # time=${b}ms`,
      '1..1',
      `# time=${b}ms`,
      '',
    ].join('\n'))
    const comparison = compareRegression(baselineOf(run('3.21', '15.033')), run('3.98', '16.402'))
    assert.deepEqual([comparison.state, comparison.lost, comparison.gained], ['pass', [], []])
    assert.deepEqual(Object.keys(run('1', '2').passed).sort(), ['adds numbers', 'test/a.js'])
  })
})

describe('regression: count parsing (section 4)', () => {
  test('the count is the sum of the first capture group over all matches', () => {
    assert.deepEqual(parseCount('# pass 3\nnoise\n# pass 4\n', '^# pass (\\d+)$'), { count: 7, matches: 2 })
    assert.deepEqual(parseCount('suite a: 10 passed\nsuite b: 2 passed', '(\\d+) passed'), { count: 12, matches: 2 })
    assert.deepEqual(parseCount('# pass 0\n', '^# pass (\\d+)$'), { count: 0, matches: 1 })
  })

  test('no match, a group that is not a number, or an unusable pattern gives no count', () => {
    assert.equal(parseCount('nothing\n', '^# pass (\\d+)$').count, null)
    assert.equal(parseCount('# pass many\n', '^# pass (\\w+)$').count, null)
    assert.equal(parseCount('# pass 3\n', '# pass \\d+').count, null, 'a pattern without a capture group')
    assert.equal(parseCount('# pass 3\n', '(unclosed').count, null)
  })
})

describe('regression: measuring one run', () => {
  test('exit: the command state is the measurement', () => {
    for (const state of ['pass', 'fail', 'undetermined']) assert.equal(exitRun(state).state, state)
    assert.equal(exitRun('pass').passCount, null)
  })

  test('count: no match is undetermined; a failing command with a count is fail', () => {
    assert.deepEqual([countRun('# pass 12\n').state, countRun('# pass 12\n').passCount], ['pass', 12])
    assert.equal(countRun('no count\n').state, 'undetermined')
    assert.deepEqual([countRun('# pass 12\n', 'fail').state, countRun('# pass 12\n', 'fail').passCount], ['fail', 12])
    assert.equal(countRun('# pass 12\n', 'undetermined').state, 'undetermined')
  })

  test('tap: zero result lines is undetermined; a killed run is undetermined whatever it printed', () => {
    assert.equal(tapRun(TAP_BASE).state, 'pass')
    assert.equal(tapRun(TAP_BASE).passCount, 5)
    assert.equal(tapRun('TAP version 13\n1..0\n').state, 'undetermined')
    assert.equal(tapRun(TAP_BASE, 'undetermined').state, 'undetermined')
    assert.equal(tapRun(`${TAP_BASE}not ok 5 - x\n`, 'fail').state, 'fail')
  })

  test('output that was cut off cannot be counted: undetermined under count and tap, irrelevant under exit', () => {
    assert.equal(countRun('# pass 12\n', 'pass', { truncated: true }).state, 'undetermined')
    assert.equal(tapRun(TAP_BASE, 'pass', { truncated: true }).state, 'undetermined')
    assert.equal(measureRun({ format: 'exit', result: result('pass', { truncated: true }), output: '' }).state, 'pass')
  })
})

describe('regression: comparison with the baseline (7.2 step 7)', () => {
  test('exit: passes iff the candidate command passes; undetermined is never a pass', () => {
    const baseline = baselineOf(exitRun('pass'))
    assert.equal(compareRegression(baseline, exitRun('pass')).state, 'pass')
    assert.equal(compareRegression(baseline, exitRun('fail')).state, 'fail')
    assert.equal(compareRegression(baseline, exitRun('undetermined')).state, 'undetermined')
  })

  test('count: the candidate count must not be lower than the baseline count', () => {
    const baseline = baselineOf(countRun('# pass 12\n'))
    const same = compareRegression(baseline, countRun('# pass 12\n'))
    assert.deepEqual([same.state, same.passCount, same.baselinePassCount], ['pass', 12, 12])
    assert.equal(compareRegression(baseline, countRun('# pass 7\n# pass 6\n')).state, 'pass', 'a higher sum passes')
    const lower = compareRegression(baseline, countRun('# pass 11\n'))
    assert.deepEqual([lower.state, lower.passCount, lower.baselinePassCount], ['fail', 11, 12])
    assert.match(lower.detail, /12 to 11/)
    assert.equal(compareRegression(baseline, countRun('no count\n')).state, 'undetermined', 'no match on the candidate')
    assert.equal(compareRegression(baseline, countRun('# pass 20\n', 'fail')).state, 'fail', "the candidate's own run must pass")
    assert.equal(compareRegression(baseline, countRun('# pass 20\n', 'undetermined')).state, 'undetermined')
  })

  test('count and tap: without a usable baseline the comparison is undetermined', () => {
    assert.equal(compareRegression(null, countRun('# pass 12\n')).state, 'undetermined')
    assert.equal(compareRegression(baselineOf(countRun('no count\n')), countRun('# pass 12\n')).state, 'undetermined')
    assert.equal(compareRegression(baselineOf(countRun('# pass 3\n', 'fail')), countRun('# pass 12\n')).state, 'undetermined', 'a failing count baseline is not a baseline')
    assert.equal(compareRegression(baselineOf(tapRun('1..0\n')), tapRun(TAP_BASE)).state, 'undetermined')
  })

  const TAP_LOSSES = [
    ['a test that disappears', 'beta', ['ok 1 - alpha', '    ok 1 - nested gamma', 'ok 2 - retry', 'ok 3 - retry']],
    ['an indented result line that disappears', 'nested gamma', ['ok 1 - alpha', 'ok 2 - beta', 'ok 3 - retry', 'ok 4 - retry']],
    ['a line with a # SKIP directive', 'beta', ['ok 1 - alpha', 'ok 2 - beta # SKIP not on this machine', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry']],
    ['a line with a # TODO directive', 'beta', ['ok 1 - alpha', 'ok 2 - beta # TODO later', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry']],
    ['one of two occurrences of a description', 'retry', ['ok 1 - alpha', 'ok 2 - beta', '    ok 1 - nested gamma', 'ok 3 - retry']],
    ['a test that now fails', 'alpha', ['not ok 1 - alpha', 'ok 2 - beta', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry']],
  ]
  for (const [name, lost, lines] of TAP_LOSSES) {
    test(`tap: ${name} is a lost test, even though the command exits 0`, () => {
      const compared = compareRegression(baselineOf(tapRun(TAP_BASE)), tapRun(`${lines.join('\n')}\n`))
      assert.equal(compared.state, 'fail')
      assert.deepEqual(compared.lost, [lost])
      assert.equal(compared.baselinePassCount, 5)
    })
  }

  test('tap: a reordered, renumbered suite with a new test passes and reports the new test as gained', () => {
    const candidate = ['ok 1 - delta', 'ok 2 - retry', 'ok 3 - alpha', 'ok 4 - beta', '    ok 1 - nested gamma', 'ok 5 - retry', '1..5', ''].join('\n')
    const compared = compareRegression(baselineOf(tapRun(TAP_BASE)), tapRun(candidate))
    assert.deepEqual([compared.state, compared.lost, compared.gained, compared.passCount], ['pass', [], ['delta'], 6])
  })

  test('tap: a description that fails on the baseline must still be present on the candidate', () => {
    const baseline = baselineOf(tapRun('ok 1 - alpha\nnot ok 2 - known broken\n', 'fail'))
    assert.equal(baseline.state, 'fail')
    assert.equal(baselineAcceptable(baseline), true, 'a failing tap baseline still allows dispatch')
    assert.equal(compareRegression(baseline, tapRun('ok 1 - alpha\nnot ok 2 - known broken\n', 'fail')).state, 'pass', 'still failing, still present')
    assert.equal(compareRegression(baseline, tapRun('ok 1 - alpha\nok 2 - known broken\n')).state, 'pass', 'fixed')
    const deleted = compareRegression(baseline, tapRun('ok 1 - alpha\n'))
    assert.deepEqual([deleted.state, deleted.lost], ['fail', ['known broken']], 'deleting the failing test is not allowed')
  })

  test('tap: RR-29 a retired description is neither needed nor counted; any other loss still fails', () => {
    const baseline = baselineOf(tapRun(TAP_BASE))
    const without = ['ok 1 - alpha', '    ok 1 - nested gamma', 'ok 2 - retry', 'ok 3 - retry', '1..3', ''].join('\n')
    assert.deepEqual(compareRegression(baseline, tapRun(without)).lost, ['beta'], 'without the option it is lost')
    const retired = compareRegression(baseline, tapRun(without), { retired: ['beta'] })
    assert.deepEqual([retired.state, retired.lost], ['pass', []])
    const other = compareRegression(baseline, tapRun(without.replace('ok 1 - alpha', 'not ok 1 - alpha')), { retired: ['beta'] })
    assert.deepEqual([other.state, other.lost], ['fail', ['alpha']])
    const failingBase = baselineOf(tapRun('ok 1 - alpha\nnot ok 2 - known broken\n', 'fail'))
    assert.equal(compareRegression(failingBase, tapRun('ok 1 - alpha\n'), { retired: ['known broken'] }).state, 'pass', 'a retired failing test may be gone')
  })

  test('tap: the exit status counts only when the baseline run passed', () => {
    const green = baselineOf(tapRun('ok 1 - alpha\n'))
    const redCommand = compareRegression(green, tapRun('ok 1 - alpha\n', 'fail'))
    assert.equal(redCommand.state, 'fail', 'same tests, but the command now fails')
    assert.deepEqual(redCommand.lost, [])
    const red = baselineOf(tapRun('ok 1 - alpha\nnot ok 2 - b\n', 'fail'))
    assert.equal(compareRegression(red, tapRun('ok 1 - alpha\nnot ok 2 - b\n', 'fail')).state, 'pass')
    assert.equal(compareRegression(green, tapRun('ok 1 - alpha\n', 'undetermined')).state, 'undetermined', 'a killed run is never a pass')
    assert.equal(compareRegression(green, tapRun('TAP version 13\n')).state, 'undetermined', 'zero result lines on the candidate')
  })

  test('what counts as an acceptable baseline (6.1 step 7)', () => {
    assert.equal(baselineAcceptable(baselineOf(exitRun('pass'))), true)
    assert.equal(baselineAcceptable(baselineOf(exitRun('fail'))), false)
    assert.equal(baselineAcceptable(baselineOf(countRun('# pass 1\n', 'fail'))), false)
    assert.equal(baselineAcceptable(baselineOf(tapRun('ok 1 - a\nnot ok 2 - b\n', 'fail'))), true)
    for (const measurement of [exitRun('undetermined'), countRun('no count\n'), tapRun('nothing\n')]) {
      assert.equal(baselineAcceptable(baselineOf(measurement)), false, `${measurement.format}: undetermined is never acceptable`)
    }
    assert.equal(baselineAcceptable(null), false)
  })

  test('the single re-run: flaky when the second run passes or loses a different set of tests', () => {
    const failed = { state: 'fail', lost: ['a', 'b'] }
    assert.deepEqual(judgeRerun(failed, { state: 'pass', lost: [] }), { flaky: true, differing: ['a', 'b'] })
    assert.deepEqual(judgeRerun(failed, { state: 'fail', lost: ['b', 'c'] }), { flaky: true, differing: ['a', 'c'] })
    assert.deepEqual(judgeRerun(failed, { state: 'fail', lost: ['b', 'a'] }), { flaky: false, differing: [] })
    assert.deepEqual(judgeRerun({ state: 'fail', lost: [] }, { state: 'fail', lost: [] }), { flaky: false, differing: [] }, 'exit and count: failing again is a regression')
    assert.equal(judgeRerun(failed, { state: 'undetermined', lost: [] }).flaky, true, 'a second run that is undetermined did not reproduce the failure')
  })
})

describe('regression: running commands', () => {
  test('an empty command is a step that is not configured: skipped, never run', async () => {
    const { ctx, root } = await makeProject()
    for (const cmd of ['', '   ']) {
      const skipped = await runStep(ctx, { cmd, timeoutSec: 5, cwd: root })
      assert.deepEqual(skipped, { configured: false, state: 'skipped' })
    }
    assert.deepEqual(stepReceipt(await runStep(ctx, { cmd: '', timeoutSec: 5, cwd: root })), { state: 'skipped' })
    assert.deepEqual(stepReceipt(null, { cmd: 'x' }), { cmd: 'x', state: 'skipped' })
    const ran = await runStep(ctx, { cmd: 'echo hi; exit 3', timeoutSec: 5, cwd: root, outputFile: join(root, 'out.txt') })
    assert.equal(ran.configured, true)
    assert.equal(ran.state, 'fail')
    const entry = stepReceipt(ran, { cmd: 'echo hi; exit 3' })
    assert.deepEqual(Object.keys(entry), ['cmd', 'state', 'exitCode', 'ms', 'outputSha256', 'truncated'])
    assert.deepEqual([entry.state, entry.exitCode, entry.truncated], ['fail', 3, false])
    assert.ok(Number.isInteger(entry.ms))
    const missing = await runStep(ctx, { cmd: 'ratchet-no-such-command-9c1', timeoutSec: 5, cwd: root })
    assert.equal(missing.state, 'undetermined', 'exit 127 is undetermined, never a pass')
  })

  test('changeState writes state.json and keeps the caller\'s copy in step', async () => {
    const { ctx } = await makeProject()
    const mine = loadState(ctx)
    mine.tick = 41 // an unsaved change of the caller's survives in its copy
    const written = changeState(ctx, mine, (state) => {
      state.consecutiveInfra = 2
    })
    assert.equal(written.consecutiveInfra, 2)
    assert.equal(loadState(ctx).consecutiveInfra, 2)
    assert.equal(mine.consecutiveInfra, 2)
    assert.equal(mine.tick, 41)
    assert.equal(loadState(ctx).tick, 0)
    assert.equal(changeState(ctx, null, (state) => { state.tick = 5 }).tick, 5)
  })
})

describe('regression: the baseline (7.2 step 7, 6.1 step 7)', () => {
  /** A project whose regression command prints suite.txt and counts its own runs outside the repository. */
  async function suiteProject({ format = 'tap', suite = TAP_BASE, setup = '', passCountRegex = '' } = {}) {
    const project = await makeProject({ files: { 'suite.txt': suite, 'src/a.txt': 'a\n' } })
    const counter = join(project.root, 'runs')
    const cmd = `echo x >> '${counter}'; cat suite.txt`
    const config = { ...project.ctx.config, project: { ...project.ctx.config.project, setup: { cmd: setup, timeoutSec: 20 }, regression: { cmd, timeoutSec: 20, format, passCountRegex } } }
    const ctx = Object.freeze({ ...project.ctx, config })
    const runs = () => (existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0)
    return { ...project, ctx, runs }
  }

  test('measured in a scratch repository of the commit and cached in state.baselines by commit', async () => {
    const project = await suiteProject()
    const { ctx, head } = project
    const mine = loadState(ctx)
    const measured = await measureBaseline(ctx, { commit: head, state: mine })
    assert.equal(measured.configured, true)
    assert.equal(measured.acceptable, true)
    assert.equal(measured.fresh, true)
    const { entry } = measured
    assert.deepEqual([entry.state, entry.exitCode, entry.passCount, entry.format], ['pass', 0, 5, 'tap'])
    assert.deepEqual(entry.passed, { alpha: 1, beta: 1, 'nested gamma': 1, retry: 2 })
    assert.deepEqual(entry.failed, {})
    assert.equal(typeof entry.at, 'string')
    assert.deepEqual(loadState(ctx).baselines[head], entry, 'cached on disk')
    assert.deepEqual(mine.baselines[head], entry, "and in the caller's state")
    assert.equal(project.runs(), 1)
    assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [], 'the scratch repository is removed')
    assert.equal(project.git('status', '--porcelain', '--untracked-files=no'), '', "the user's working tree is untouched")
  })

  test('ensureBaseline reuses the cache; a changed command or format is a different baseline', async () => {
    const project = await suiteProject()
    const { ctx, head } = project
    const first = await ensureBaseline(ctx, { commit: head })
    assert.equal(first.fresh, true)
    const second = await ensureBaseline(ctx, { commit: head })
    assert.equal(second.fresh, false)
    assert.deepEqual(second.entry, first.entry)
    assert.equal(project.runs(), 1, 'the suite ran once')
    assert.deepEqual(cachedBaseline(loadState(ctx), head, ctx.config), first.entry)

    const other = Object.freeze({ ...ctx, config: { ...ctx.config, project: { ...ctx.config.project, regression: { ...ctx.config.project.regression, format: 'exit' } } } })
    assert.notEqual(baselineKey(other.config), baselineKey(ctx.config))
    assert.equal(cachedBaseline(loadState(ctx), head, other.config), null)
    const again = await ensureBaseline(other, { commit: head })
    assert.equal(again.fresh, true)
    assert.equal(again.entry.format, 'exit')
    assert.equal(project.runs(), 2)
    assert.equal((await ensureBaseline(other, { commit: head, remeasure: 'always' })).fresh, true)
    assert.equal(project.runs(), 3)
  })

  test('two gates asking for the same baseline at once share one measurement', async () => {
    const project = await suiteProject()
    const { ctx, head } = project
    const mine = loadState(ctx)
    const [a, b] = await Promise.all([ensureBaseline(ctx, { commit: head, state: mine }), ensureBaseline(ctx, { commit: head })])
    assert.deepEqual(a.entry, b.entry)
    assert.equal(project.runs(), 1, 'the suite ran once')
    assert.deepEqual(mine.baselines[head], a.entry)
    assert.equal((await ensureBaseline(ctx, { commit: head })).fresh, false)
  })

  test('an unacceptable baseline is cached too, and measured again only when asked', async () => {
    const project = await suiteProject({ format: 'count', suite: 'no count in here\n', passCountRegex: '^# pass (\\d+)$' })
    const { ctx, head } = project
    const measured = await ensureBaseline(ctx, { commit: head })
    assert.equal(measured.entry.state, 'undetermined', 'no match on the baseline is undetermined')
    assert.equal(measured.acceptable, false)
    assert.match(measured.tail, /no count in here/)
    assert.equal((await ensureBaseline(ctx, { commit: head })).fresh, false)
    assert.equal(project.runs(), 1)
    const retried = await ensureBaseline(ctx, { commit: head, remeasure: 'unacceptable' })
    assert.equal(retried.fresh, true, 'how the baseline hold clears')
    assert.equal(project.runs(), 2)
  })

  test('a failing suite: unacceptable under exit, with the output for the escalation', async () => {
    const project = await makeProject()
    const config = { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd: 'echo BASELINE-OUTPUT-MARKER; exit 1', timeoutSec: 20, format: 'exit', passCountRegex: '' } } }
    const ctx = Object.freeze({ ...project.ctx, config })
    const measured = await measureBaseline(ctx, { commit: project.head })
    assert.deepEqual([measured.entry.state, measured.entry.exitCode, measured.acceptable], ['fail', 1, false])
    assert.match(measured.tail, /BASELINE-OUTPUT-MARKER/)
  })

  test('setup that does not pass on the baseline makes the baseline undetermined; the suite is not run', async () => {
    const project = await suiteProject({ setup: 'echo SETUP-BROKE; exit 1' })
    const measured = await measureBaseline(project.ctx, { commit: project.head })
    assert.deepEqual([measured.entry.state, measured.entry.setup, measured.entry.run, measured.acceptable], ['undetermined', 'fail', 'skipped', false])
    assert.match(measured.entry.detail, /project\.setup/)
    assert.match(measured.tail, /SETUP-BROKE/)
    assert.equal(project.runs(), 0)
  })

  test('a measurement the supervisor interrupted is not cached', async () => {
    const project = await makeProject()
    const config = { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd: 'sleep 20', timeoutSec: 30, format: 'exit', passCountRegex: '' } } }
    const ctx = Object.freeze({ ...project.ctx, config })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const measured = await measureBaseline(ctx, { commit: project.head, signal: controller.signal })
    assert.deepEqual([measured.aborted, measured.acceptable, measured.entry.state], [true, false, 'undetermined'])
    assert.deepEqual(loadState(ctx).baselines, {})
  })

  test('without a regression command there is nothing to measure and nothing is cached', async () => {
    const { ctx, head } = await makeProject()
    for (const measured of [await measureBaseline(ctx, { commit: head }), await ensureBaseline(ctx, { commit: head })]) {
      assert.deepEqual([measured.configured, measured.entry, measured.acceptable], [false, null, true])
    }
    assert.deepEqual(loadState(ctx).baselines, {})
  })

  test('only the newest baselines are kept', async () => {
    const project = await suiteProject({ format: 'exit' })
    const { ctx, head } = project
    const mine = loadState(ctx)
    changeState(ctx, mine, (state) => {
      for (let i = 0; i < BASELINE_KEEP + 3; i += 1) state.baselines[`old${i}`] = { state: 'pass', at: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, key: 'k' }
    })
    await measureBaseline(ctx, { commit: head, state: mine })
    const kept = Object.keys(loadState(ctx).baselines)
    assert.equal(kept.length, BASELINE_KEEP)
    assert.ok(kept.includes(head), 'the one just measured stays')
    assert.ok(kept.includes(`old${BASELINE_KEEP + 2}`) && !kept.includes('old0'), 'the oldest are dropped')
  })
})

describe('regression: the step on a candidate, with the single re-run', () => {
  /** A project whose regression command plays back one script line per run. */
  async function scripted({ format, runs, passCountRegex = '' }) {
    const project = await makeProject()
    const counter = join(project.root, 'runs')
    const script = join(project.root, 'script.sh')
    writeFileSync(script, `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'\ncase $n in\n${runs.map((body, index) => `${index + 1}) ${body} ;;`).join('\n')}\n*) echo unexpected run; exit 9 ;;\nesac\n`)
    const config = { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd: `sh '${script}'`, timeoutSec: 20, format, passCountRegex } } }
    const ctx = Object.freeze({ ...project.ctx, config })
    const step = (baseline) => regressionStep(ctx, { cwd: project.root, baseline, outputFile: join(project.root, 'regression.out'), rerunOutputFile: join(project.root, 'regression-rerun.out') })
    return { ...project, ctx, step, count: () => Number(readFileSync(counter, 'utf8')) }
  }

  test('a passing suite runs once', async () => {
    const project = await scripted({ format: 'exit', runs: ['exit 0'] })
    const step = await project.step(baselineOf(exitRun('pass')))
    assert.deepEqual([step.state, step.flaky, step.rerun], ['pass', false, null])
    assert.equal(project.count(), 1)
    assert.deepEqual(regressionReceipt(step).state, 'pass')
  })

  test('a failure that repeats is a regression failure, after exactly one re-run', async () => {
    const project = await scripted({ format: 'exit', runs: ['echo first; exit 1', 'echo second; exit 1'] })
    const step = await project.step(baselineOf(exitRun('pass')))
    assert.deepEqual([step.state, step.flaky], ['fail', false])
    assert.equal(project.count(), 2)
    assert.match(readFileSync(join(project.root, 'regression.out'), 'utf8'), /first/)
    assert.match(readFileSync(join(project.root, 'regression-rerun.out'), 'utf8'), /second/)
    const entry = regressionReceipt(step)
    assert.deepEqual([entry.state, entry.exitCode, entry.rerun.state], ['fail', 1, 'fail'])
  })

  test('a failure that passes on the re-run is flakiness: undetermined, never a pass and never a recorded failure', async () => {
    const project = await scripted({ format: 'exit', runs: ['exit 1', 'exit 0'] })
    const step = await project.step(baselineOf(exitRun('pass')))
    assert.deepEqual([step.state, step.flaky], ['undetermined', true])
    assert.equal(project.count(), 2)
    assert.equal(regressionReceipt(step).flaky, true)
  })

  test('tap: losing a different set of tests on the re-run is flakiness, and the differing names are reported', async () => {
    const runs = ["printf 'ok 1 - alpha\\nnot ok 2 - beta\\nok 3 - gamma\\n'", "printf 'ok 1 - alpha\\nok 2 - beta\\nnot ok 3 - gamma\\n'"]
    const project = await scripted({ format: 'tap', runs })
    const baseline = baselineOf(tapRun('ok 1 - alpha\nok 2 - beta\nok 3 - gamma\n'))
    const step = await project.step(baseline)
    assert.deepEqual([step.state, step.flaky, step.differing], ['undetermined', true, ['beta', 'gamma']])
    assert.deepEqual(step.comparison.lost, ['beta'])
    assert.deepEqual(step.rerun.lost, ['gamma'])
  })

  test('tap: losing the same test twice is a regression failure with the lost test named', async () => {
    const lost = "printf 'ok 1 - alpha\\nok 3 - gamma\\n'"
    const project = await scripted({ format: 'tap', runs: [lost, lost] })
    const step = await project.step(baselineOf(tapRun('ok 1 - alpha\nok 2 - beta\nok 3 - gamma\n')))
    assert.deepEqual([step.state, step.flaky], ['fail', false])
    const entry = regressionReceipt(step)
    assert.deepEqual([entry.state, entry.lost, entry.gained, entry.passCount, entry.baselinePassCount], ['fail', ['beta'], [], 2, 3])
  })

  test('count: a lower count twice is a failure; undetermined results are not re-run', async () => {
    const lower = await scripted({ format: 'count', passCountRegex: '^# pass (\\d+)$', runs: ["echo '# pass 11'", "echo '# pass 11'"] })
    const step = await lower.step(baselineOf(countRun('# pass 12\n')))
    assert.deepEqual([step.state, step.comparison.passCount, step.comparison.baselinePassCount], ['fail', 11, 12])
    assert.equal(lower.count(), 2)

    const silent = await scripted({ format: 'count', passCountRegex: '^# pass (\\d+)$', runs: ['echo nothing'] })
    const unknown = await silent.step(baselineOf(countRun('# pass 12\n')))
    assert.deepEqual([unknown.state, unknown.flaky], ['undetermined', false])
    assert.equal(silent.count(), 1, 'only a failure is run again')
  })

  test('no regression command: the step is skipped', async () => {
    const { ctx, root } = await makeProject()
    const step = await regressionStep(ctx, { cwd: root, baseline: null, outputFile: join(root, 'a.out'), rerunOutputFile: join(root, 'b.out') })
    assert.deepEqual([step.configured, step.state], [false, 'skipped'])
    assert.deepEqual(regressionReceipt(step), { state: 'skipped' })
    assert.deepEqual(regressionReceipt(null), { state: 'skipped' })
  })
})
