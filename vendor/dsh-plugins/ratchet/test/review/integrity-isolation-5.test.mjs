/**
 * Review finding integrity-isolation-5: the done gate writes a verifier-origin check's held-out files into
 * its checkout (section 7.2 step 6) and then runs `project.regression` in that same checkout (step 7), so
 * the suite runs on C' plus the hidden checks, while the baseline it is compared with was measured on a
 * clean checkout of B without them.
 *
 * Section 7.2 step 7 runs the regression "on C'". Sections 7.4 and 8.1: the worker never receives the
 * verifier's files, their contents or any other verifier prose, except through the verify-fail feedback.
 * Section 4 `count`: the candidate's count MUST NOT be lower than the baseline's (the format exists to
 * catch deleted, skipped or undiscovered tests, which `exit` cannot).
 *
 * The suite here is plain `node --test`, which discovers any `test/**` file, the held-out one included.
 * Both tests fail against the current code because of the defect and pass once the regression runs in a
 * checkout holding only C' (after setup).
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { composeFeedback, workerBrief } from '../../src/brief.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { CHECK, FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const js = (value) => JSON.stringify(value)
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)
// This file itself runs under `node --test`, which marks child processes with NODE_TEST_CONTEXT; a nested
// `node --test` would then report to this runner instead of printing TAP. A supervisor never has it set.
const node = (args) => `unset NODE_TEST_CONTEXT; ${NODE} ${args}`

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}

const ACCEPTANCE = ['src/value.txt holds the line new', 'src/value.txt also holds the line edge']

// The hidden check a verifier wrote in an earlier round (a reproduced counterexample, adopted as V1). It
// is a node:test file, so the project's `node --test` suite discovers it when it is in the checkout.
const PROBE_PATH = 'test/edge-probe.test.mjs'
const PROBE_NAME_MARK = 'HELDOUT-TEST-NAME-9c1'
const PROBE_LOG_MARK = 'HELDOUT-PROBE-PROSE-4b2'
const PROBE = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { readFileSync } from 'node:fs'",
  `test('${PROBE_NAME_MARK}: clamp keeps the edge line', () => {`,
  "  const value = readFileSync('src/value.txt', 'utf8')",
  `  console.log('${PROBE_LOG_MARK}: verifier reasoning about the edge input')`,
  "  if (!value.includes('edge')) console.log('RATCHET-VIOLATION: input=edge expected=present observed=missing')",
  "  assert.ok(value.includes('edge'))",
  '})',
  '',
].join('\n')

const V1 = { id: 'V1', acceptance: 1, cmd: node(`--test ${PROBE_PATH}`), timeoutSec: 60, origin: 'verifier' }

function heldOut(ctx) {
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), ...PROBE_PATH.split('/')), PROBE)
}

test('a regression gate-fail carries the held-out test name and its printed prose into the next brief', async () => {
  const project = await makeProject({
    files: {
      ...FILES,
      'src/other.txt': 'ok\n',
      'test/other.test.mjs': [
        "import { test } from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { readFileSync } from 'node:fs'",
        "test('other stays ok', () => { assert.equal(readFileSync('src/other.txt', 'utf8'), 'ok\\n') })",
        '',
      ].join('\n'),
    },
    config: { project: { regression: { cmd: node('--test --test-reporter=tap'), timeoutSec: 120, format: 'exit' } } },
  })
  const { ctx } = project
  heldOut(ctx)
  const task = project.task({ id: 'T0001', acceptance: ACCEPTANCE, check: { cmd: CHECK, timeoutSec: 30 }, extraChecks: [V1] }, { status: 'running' })

  // The next attempt: the check and V1 now pass, but the change breaks an unrelated test.
  const dir = await project.workdir(project.head, (work) => {
    set(work, 'src/value.txt', 'new\nedge\n')
    set(work, 'src/other.txt', 'broken\n')
  }, { attempt: 2 })
  const gate = await runDoneGate(ctx, { task, attempt: 2, dir, base: project.head, contractBase: project.head })

  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'regression', 'V1 passed; the regression decided')
  assert.deepEqual(gate.receipt.extraChecks.map((check) => [check.id, check.state]), [['V1', 'pass']])

  // What attempt.mjs stores as the attempt's feedback, and the brief of the attempt after it.
  const feedback = composeFeedback({ outcome: 'gate-fail', detail: gate.feedback })
  const brief = workerBrief(ctx, { task: { ...task, attempts: [{ n: 2, outcome: 'gate-fail', feedback }] } })
  const leaked = brief.split('\n').filter((line) => line.includes(PROBE_NAME_MARK) || line.includes(PROBE_LOG_MARK))
  assert.deepEqual(leaked, [], `the brief carries the held-out check's test name and printed text:\n${gate.feedback}`)
})

test('under format count the held-out tests pad the candidate count, so a baseline test that stops passing is not seen', async () => {
  const project = await makeProject({
    files: {
      ...FILES,
      'src/feature.mjs': 'export const enabled = true\n',
      'test/feature.test.mjs': [
        "import { test } from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { enabled } from '../src/feature.mjs'",
        "test('feature works', { skip: !enabled }, () => { assert.ok(true) })",
        '',
      ].join('\n'),
      'test/other.test.mjs': [
        "import { test } from 'node:test'",
        "test('other stays ok', () => {})",
        '',
      ].join('\n'),
    },
    config: {
      project: { regression: { cmd: node('--test --test-reporter=tap'), timeoutSec: 120, format: 'count', passCountRegex: '^# pass (\\d+)$' } },
    },
  })
  const { ctx } = project
  heldOut(ctx)
  const task = project.task({ id: 'T0001', acceptance: ACCEPTANCE, check: { cmd: CHECK, timeoutSec: 30 }, extraChecks: [V1] }, { status: 'running' })

  // The candidate passes the check and V1, and turns a baseline test into a skip; the suite still exits 0.
  const dir = await project.workdir(project.head, (work) => {
    set(work, 'src/value.txt', 'new\nedge\n')
    set(work, 'src/feature.mjs', 'export const enabled = false\n')
  }, { attempt: 2 })
  const gate = await runDoneGate(ctx, { task, attempt: 2, dir, base: project.head, contractBase: project.head })

  assert.equal(gate.receipt.regression.baselinePassCount, 2, 'the baseline of B counts its two passing tests')
  // On C' alone the suite passes one test: the count dropped from 2 to 1, a regression failure.
  assert.equal(gate.receipt.regression.passCount, 1, `the candidate's count includes the held-out test (receipt: ${js(gate.receipt.regression)})`)
  assert.equal(gate.result, 'gate-fail', 'a candidate that lost a passing baseline test was accepted by the done gate')
  assert.equal(gate.step, 'regression')
})
