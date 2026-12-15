// Review finding gates-1: held-out verifier files written into the gate checkout for a verifier-origin
// extra check (section 7.2 step 6) are still there when `project.regression` runs in the same checkout
// (step 7). The regression result is then not a result of C' alone, while the baseline it is compared
// with was measured on B without them.
//
// Each test below fails against the current code because of that, and passes once the regression runs
// on C' alone (a separate scratch of the candidate, or the written held-out files removed first).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runDoneGate } from '../../src/gate.mjs'
import { runRegression } from '../../src/regression.mjs'
import { FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

// This file runs under `node --test`; a nested `node --test` started by the gate would otherwise report
// to this process instead of printing TAP.
delete process.env.NODE_TEST_CONTEXT

after(cleanup)

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}

/** One test per line of src/cases.txt: a passing test the worker can make disappear without failing the suite. */
const CASES_TEST = [
  "import { test } from 'node:test'",
  "import { readFileSync } from 'node:fs'",
  "for (const c of readFileSync(new URL('../src/cases.txt', import.meta.url), 'utf8').split('\\n').filter(Boolean)) test(`case ${c}`, () => {})",
  '',
].join('\n')

/** A test of src/other.txt, which an otherwise correct candidate can break. */
const OTHER_TEST = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { readFileSync } from 'node:fs'",
  "test('other stays keep', () => assert.equal(readFileSync(new URL('../src/other.txt', import.meta.url), 'utf8'), 'keep\\n'))",
  '',
].join('\n')

/** The verifier's adopted probe V1, following project conventions (a test file under test/). */
const PROBE_TEST = [
  "import { test } from 'node:test'",
  "import { readFileSync } from 'node:fs'",
  "test('probe-secret-edge-7f3', () => {",
  "  if (!readFileSync('src/value.txt', 'utf8').includes('edge')) {",
  "    console.log('RATCHET-VIOLATION: input=edge expected=handled observed=missing')",
  "    throw new Error('probe-assertion-msg-91c')",
  '  }',
  '})',
  '',
].join('\n')

const PROJECT_FILES = {
  ...FILES,
  'src/cases.txt': 'a\nb\nc\n',
  'src/other.txt': 'keep\n',
  'test/cases.test.mjs': CASES_TEST,
  'test/other.test.mjs': OTHER_TEST,
}

const COUNT = { cmd: 'node --test --test-reporter=tap', format: 'count', passCountRegex: '^# pass (\\d+)$', timeoutSec: 120 }

/**
 * A project whose task already carries the verifier-origin extra check V1 (as after a verify-fail),
 * with its file stored under heldout/T0001/V1/<probePath>, and one done-gate run on `edit`.
 */
async function gateWithHeldout({ regression, probePath, probe, probeCmd, edit }) {
  const project = await makeProject({ files: PROJECT_FILES, config: { project: { protected: ['test/**'], regression } } })
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), ...probePath.split('/')), probe)
  const task = project.task({
    id: 'T0001',
    acceptance: ['src/value.txt holds the line new', 'the edge case is handled'],
    extraChecks: [{ id: 'V1', acceptance: 1, cmd: probeCmd, timeoutSec: 60, origin: 'verifier' }],
  }, { status: 'running' })
  const dir = await project.workdir(project.head, edit)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, state: project.state() })
  return { project, ctx, gate }
}

/** Run project.regression on a fresh scratch repository of `commit`, nothing else in it. */
async function regressionAlone(ctx, commit, name) {
  const scratch = ctx.paths.scratch({ taskId: 'T0001', attempt: 1, purpose: `alone-${name}` })
  const outputFile = join(ctx.paths.io({ purpose: `alone-${name}` }), 'regression.out')
  mkdirSync(join(outputFile, '..'), { recursive: true })
  return ctx.git.withScratch({ commit, dir: scratch }, (cwd) => runRegression(ctx, { cwd, outputFile }))
}

test('gates-1 (a): under count, the held-out probe tests are counted for the candidate and hide a dropped passing test', async () => {
  const { ctx, gate } = await gateWithHeldout({
    regression: COUNT,
    probePath: 'test/clamp-edge.test.mjs',
    probe: PROBE_TEST,
    probeCmd: 'node --test --test-reporter=tap test/clamp-edge.test.mjs',
    // Passes the check and V1, and drops one passing test (case c) without failing the suite.
    edit: (dir) => { set(dir, 'src/value.txt', 'new\nedge\n'); set(dir, 'src/cases.txt', 'a\nb\n') },
  })
  assert.equal(gate.receipt.check.state, 'pass')
  assert.deepEqual(gate.receipt.extraChecks.map((check) => [check.id, check.state]), [['V1', 'pass']])
  assert.equal(gate.receipt.regression.baselinePassCount, 4, 'baseline B: cases a, b, c and "other stays keep"')

  // C' on its own: the suite passes 3 tests, fewer than the baseline's 4.
  const alone = await regressionAlone(ctx, gate.candidate, 'count')
  assert.equal(alone.measurement.passCount, 3, "the candidate C' alone passes 3 tests")

  // The receipt's regression entry should be a measurement of C', and the lower count a regression failure.
  assert.equal(gate.receipt.regression.passCount, alone.measurement.passCount,
    `the receipt's regression count (${gate.receipt.regression.passCount}) is not the count of C' (${alone.measurement.passCount}): the held-out probe's test was counted; gate result ${gate.result}`)
  assert.equal(gate.result, 'gate-fail', `a candidate whose pass count dropped from 4 to 3 was given result ${gate.result}`)
})

test('gates-1 (b): under exit, a probe script that the suite also picks up fails the regression of a correct candidate', async () => {
  // A plain probe script the verifier runs with an argument; node --test discovers every .mjs under test/.
  const script = [
    "import { readFileSync } from 'node:fs'",
    'const input = process.argv[2]',
    "if (input === undefined) throw new Error('usage: node test/edge-probe.mjs <input>')",
    "if (!readFileSync('src/value.txt', 'utf8').includes(input)) { console.log(`RATCHET-VIOLATION: input=${input} expected=handled observed=missing`); process.exit(1) }",
    '',
  ].join('\n')
  const { ctx, gate } = await gateWithHeldout({
    regression: { cmd: 'node --test --test-reporter=tap', format: 'exit', timeoutSec: 120 },
    probePath: 'test/edge-probe.mjs',
    probe: script,
    probeCmd: 'node test/edge-probe.mjs edge',
    edit: (dir) => set(dir, 'src/value.txt', 'new\nedge\n'),
  })
  assert.equal(gate.receipt.check.state, 'pass')
  assert.deepEqual(gate.receipt.extraChecks.map((check) => [check.id, check.state]), [['V1', 'pass']])

  const alone = await regressionAlone(ctx, gate.candidate, 'exit')
  assert.equal(alone.result.state, 'pass', "the regression suite passes on C' alone")

  assert.equal(gate.receipt.regression.state, alone.result.state,
    `the receipt's regression state (${gate.receipt.regression.state}) is not that of C' (${alone.result.state}): the suite ran the held-out probe; gate result ${gate.result} at step ${gate.step}`)
  assert.equal(gate.result, 'pass', `a correct candidate was given result ${gate.result} (step ${gate.step}), charged to the worker`)
})

test('gates-1 (c): a regression failure feeds the held-out probe\'s own test text back into the next brief', async () => {
  const { gate } = await gateWithHeldout({
    regression: COUNT,
    probePath: 'test/clamp-edge.test.mjs',
    probe: PROBE_TEST,
    probeCmd: 'node --test --test-reporter=tap test/clamp-edge.test.mjs',
    // Passes the check and V1, and breaks an unrelated test, so the regression fails for a real reason.
    edit: (dir) => { set(dir, 'src/value.txt', 'new\nedge\n'); set(dir, 'src/other.txt', 'changed\n') },
  })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'regression')
  assert.ok(gate.feedback.includes('other stays keep'), 'the feedback carries the regression output tail')
  assert.ok(!gate.feedback.includes('probe-secret-edge-7f3'),
    `the feedback for the next brief contains the test name written in the held-out verifier file (sections 7.4, 8.1):\n${gate.feedback.split('\n').filter((line) => line.includes('probe-secret')).join('\n')}`)
})
