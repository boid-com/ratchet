// Task sizing (DESIGN.md section 7.8): rule 4b's import detection, the work budget, capacity kills and the
// needs-split decision, the distinct-task no-progress rule.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initConfig, validateConfig } from '../../src/config.mjs'
import { decideOutcome } from '../../src/ledger.mjs'
import { brokenImports, budgetText, capacityKills, checkOutputTail, failureSignature, workBudget } from '../../src/sizing.mjs'
import { deniedCommands } from '../../src/brief.mjs'

const CWD = '/work/scratch/T0003'
const PROTECTED = new Set(['tests/contract/_util.ts', 'tests/contract/pause-menu.spec.ts', 'lib/helpers/index.js', 'tests/fixtures.py'])
const isProtected = (path) => PROTECTED.has(path)

test('7.8 rule 4b: a protected module the check cannot load is found, whatever tool reported it', () => {
  // Playwright / Node with an absolute path inside the check's directory.
  assert.deepEqual(brokenImports({ output: `Error: Cannot find module '${CWD}/tests/contract/_util'\nRequire stack:`, cwd: CWD, isProtected }).map((e) => e.path), ['tests/contract/_util.ts'])
  const driver = (path) => `ERROR: Attempt to open script '${CWD}/${path}' resulted in error 'File not found'.`
  const protectedTests = (path) => path.startsWith('test/contracts/')
  assert.deepEqual(brokenImports({ output: driver('test/contracts/missing.gd'), cwd: CWD, isProtected: protectedTests }).map((e) => e.path), ['test/contracts/missing.gd'])
  assert.deepEqual(brokenImports({ output: driver('game/player.gd'), cwd: CWD, isProtected: protectedTests }), [])
  // Node ESM, relative specifier resolved against the importing file.
  assert.deepEqual(brokenImports({ output: `Error [ERR_MODULE_NOT_FOUND]: Cannot find module './_util' imported from ${CWD}/tests/contract/pause-menu.spec.ts`, cwd: CWD, isProtected }).map((e) => e.path), ['tests/contract/_util.ts'])
  // Vite, relative to a repository-relative importer.
  assert.deepEqual(brokenImports({ output: 'Failed to resolve import "./_util" from "tests/contract/pause-menu.spec.ts". Does the file exist?', cwd: CWD, isProtected }).map((e) => e.path), ['tests/contract/_util.ts'])
  // webpack, a directory module.
  assert.deepEqual(brokenImports({ output: `Module not found: Error: Can't resolve './helpers' in '${CWD}/lib'`, cwd: CWD, isProtected }).map((e) => e.path), ['lib/helpers/index.js'])
  // Python, dotted module.
  assert.deepEqual(brokenImports({ output: "ModuleNotFoundError: No module named 'tests.fixtures'", cwd: CWD, isProtected }).map((e) => e.path), ['tests/fixtures.py'])
})

test('7.8 rule 4b: a missing module the worker may write, a package, or a path outside the checkout does not count', () => {
  assert.deepEqual(brokenImports({ output: `Cannot find module '${CWD}/src/save' imported from ${CWD}/tests/contract/save.spec.ts`, cwd: CWD, isProtected }), [], 'src/save is the feature the task asks for')
  assert.deepEqual(brokenImports({ output: "Cannot find module 'left-pad'", cwd: CWD, isProtected }), [], 'a package')
  assert.deepEqual(brokenImports({ output: "Cannot find module '@scope/pkg/sub'", cwd: CWD, isProtected }), [], 'a scoped package')
  assert.deepEqual(brokenImports({ output: "Cannot find module '/usr/lib/node/tests/contract/_util'", cwd: CWD, isProtected }), [], 'outside the checkout')
  assert.deepEqual(brokenImports({ output: 'AssertionError: expected 1 to equal 2', cwd: CWD, isProtected }), [])
  const twice = brokenImports({ output: `Cannot find module '${CWD}/tests/contract/_util'\nCannot find module '${CWD}/tests/contract/_util'`, cwd: CWD, isProtected })
  assert.equal(twice.length, 1, 'each module once')
})

function ctxWith({ events = [], sizing = {}, attemptSeconds = 2700 } = {}) {
  const config = initConfig()
  config.limits.attemptSeconds = attemptSeconds
  config.sizing = { ...config.sizing, ...sizing, budget: { ...config.sizing.budget, ...(sizing.budget ?? {}) } }
  return { config, paths: null, _events: events }
}
const end = (fields) => ({ type: 'attempt.end', runner: 'local', ms: 2700000, toolCalls: 120, outputTokens: 30000, ...fields })

test('7.8 work budget: the median throughput of the runner\'s recent long attempts, times the attempt window', () => {
  const events = [end({ toolCalls: 100 }), end({ toolCalls: 120 }), end({ toolCalls: 140, ms: 1350000 }), end({ runner: 'judge', toolCalls: 999 }), end({ ms: 60000, toolCalls: 999 })]
  const ctx = ctxWith({ events })
  const budget = workBudget(ctx, { runner: 'local', events })
  // rates: 100/2700s, 120/2700s, 140/1350s -> median 120/2700s -> 120 calls in 2700 s. The judge run and the 1-minute run are left out.
  assert.deepEqual(budget, { toolCalls: 120, outputTokens: 30000, source: 'measured', samples: 3 })
  assert.equal(workBudget(ctxWith({ events, attemptSeconds: 1350 }), { runner: 'local', events }).toolCalls, 60, 'scaled to limits.attemptSeconds')
})

test('7.8 work budget: the configured budget while too few attempts are measured, else unknown', () => {
  const events = [end({})]
  assert.deepEqual(workBudget(ctxWith({ events }), { runner: 'local', events }), { toolCalls: null, outputTokens: null, source: 'none', samples: 1 })
  assert.deepEqual(workBudget(ctxWith({ events, sizing: { budget: { toolCalls: 80 } } }), { runner: 'local', events }), { toolCalls: 80, outputTokens: null, source: 'config', samples: 1 })
  const noTokens = [end({ outputTokens: null }), end({ outputTokens: null }), end({ outputTokens: null })]
  assert.equal(workBudget(ctxWith({ events: noTokens }), { runner: 'local', events: noTokens }).outputTokens, null, 'a runner that reports no tokens has no token budget')
})

test('7.8 budget text: tool calls, tokens and the cost of the check, for a worker; sizing rules for a planner', () => {
  const worker = budgetText({ toolCalls: 120, outputTokens: 30000 }, { checkMs: 160000, attemptSeconds: 2700, audience: 'worker' })
  assert.match(worker, /about 120 tool calls and about 30000 output tokens/)
  assert.match(worker, /about 160 s, the time of about 7 tool calls/)
  assert.match(worker, /Do not run the full regression command yourself/)
  const planner = budgetText({ toolCalls: 120, outputTokens: null }, { attemptSeconds: 2700, audience: 'planner' })
  assert.match(planner, /half of that/)
  assert.match(planner, /"deps"/)
  assert.equal(budgetText({ toolCalls: null, outputTokens: null }, { attemptSeconds: 2700, audience: 'worker' }), '')
})

const task = (attempts, fields = {}) => ({
  id: 'T0003', tier: 0, failedInTier: attempts.length, verifyRounds: 0, rebaseRetries: 0, blockedBumped: false, attempts, ...fields,
})
const killed = (n, killReason = 'timeout') => ({ n, outcome: 'gate-fail', ended: 'killed', killReason })
const failed = (n) => ({ n, outcome: 'gate-fail', ended: 'normal', killReason: null })

test('7.8 capacity kills: timeout and stall kills in the current tier, plus the attempt ending now', () => {
  assert.equal(capacityKills(task([killed(1)]), { ended: 'killed', killReason: 'stall' }), 2)
  assert.equal(capacityKills(task([killed(1, 'loop')]), { ended: 'killed', killReason: 'timeout' }), 1, 'a loop kill is not running out of room')
  assert.equal(capacityKills(task([killed(1), failed(2)], { failedInTier: 1 }), { ended: 'killed', killReason: 'timeout' }), 1, 'only the attempts since the last retry or tier change')
  assert.equal(capacityKills(task([killed(1)], { failedInTier: 0 }), { ended: 'killed', killReason: 'timeout' }), 1, 'a human retry starts the count again')
})

function config({ splitAfter = 2, planner = 'judge', workers = ['local', 'judge'] } = {}) {
  const c = initConfig()
  c.roles = { ...c.roles, worker: workers, planner }
  c.runners = { local: { preset: 'command', argv: ['true'], format: 'text' }, judge: { preset: 'command', argv: ['true'], format: 'text' } }
  c.sizing = { ...c.sizing, splitAfter }
  return validateConfig(c)
}

test('7.8 a second capacity kill blocks the task as needs-split instead of climbing the tier ladder', () => {
  const first = decideOutcome({ task: task([]), outcome: 'gate-fail', config: config(), current: { ended: 'killed', killReason: 'timeout' } })
  assert.equal(first.status, 'ready', 'one capacity kill is a normal failed attempt')
  const second = decideOutcome({ task: task([killed(1)]), outcome: 'gate-fail', config: config(), current: { ended: 'killed', killReason: 'timeout' } })
  assert.deepEqual([second.status, second.reason, second.escalation, second.tierMoved, second.failedAttempt], ['blocked', 'needs-split', null, false, true])
  const noPlanner = decideOutcome({ task: task([killed(1)]), outcome: 'gate-fail', config: config({ planner: null }), current: { ended: 'killed', killReason: 'timeout' } })
  assert.deepEqual([noPlanner.status, noPlanner.escalation], ['blocked', 'task-too-large'], 'without a planner the human is asked at once')
  const off = decideOutcome({ task: task([killed(1)]), outcome: 'gate-fail', config: config({ splitAfter: 0 }), current: { ended: 'killed', killReason: 'timeout' } })
  assert.equal(off.tierMoved, true, 'splitAfter 0 keeps the tier ladder')
  const notKilled = decideOutcome({ task: task([killed(1)]), outcome: 'gate-fail', config: config(), current: { ended: 'normal', killReason: null } })
  assert.equal(notKilled.reason, 'gate-fail', 'a normal ending is not a capacity kill')
})

test('7.8 config: sizing and progress.noProgressDistinctTasks are validated', () => {
  const base = initConfig()
  assert.deepEqual(base.sizing, { importCheck: true, splitAfter: 2, review: 'off', sample: 10, suspectAfter: 2, budget: { toolCalls: null, outputTokens: null } })
  assert.deepEqual(base.testFixes, { approval: 'reviewer', controls: {} })
  assert.throws(() => validateConfig({ ...base, sizing: { ...base.sizing, suspectAfter: -1 } }), (error) => error.code === 'E_CONFIG')
  assert.throws(() => validateConfig({ ...base, testFixes: { approval: 'nobody' } }), (error) => error.code === 'E_CONFIG')
  assert.equal(validateConfig({ ...base, sizing: { ...base.sizing, suspectAfter: 0 }, testFixes: { approval: 'reviewer' } }).testFixes.approval, 'reviewer')
  assert.equal(base.progress.noProgressDistinctTasks, 1)
  assert.throws(() => validateConfig({ ...base, sizing: { ...base.sizing, review: 'always' } }), (error) => error.code === 'E_CONFIG')
  assert.throws(() => validateConfig({ ...base, sizing: { ...base.sizing, budget: { toolCalls: 0, outputTokens: null } } }), (error) => error.code === 'E_CONFIG')
  assert.throws(() => validateConfig({ ...base, progress: { ...base.progress, noProgressDistinctTasks: 0 } }), (error) => error.code === 'E_CONFIG')
})

test('7.8 denied commands: the regression command, escaped, matches itself however it is spaced; config entries follow', () => {
  const config = initConfig()
  config.project.regression.cmd = "export PORT=$((20000 + $$ % 20000)); npm run build && npx playwright test --reporter=list --retries=2"
  config.limits.workerDeniedCommands = [{ pattern: 'remote-build', reason: 'remote runs are the supervisor\'s' }]
  const denied = deniedCommands(config)
  assert.equal(denied.length, 2)
  assert.ok(new RegExp(denied[0].pattern).test("export PORT=$((20000 + $$ % 20000)); npm run build && npx playwright test --reporter=list --retries=2 2>&1 | tail -25"))
  assert.ok(!new RegExp(denied[0].pattern).test('npx playwright test tests/contract/a.spec.ts'))
  assert.equal(denied[1].pattern, 'remote-build')
  config.project.regression.cmd = ''
  assert.equal(deniedCommands(config).length, 1, 'no regression command, nothing of it to deny')
})

// Section 7.9: the failure signature, derived from the end of the check's output that the feedback keeps.
const CHECK_CMD = 'npx playwright test tests/contract/pause.spec.ts'
const checkFailed = (tail) => `The check \`${CHECK_CMD}\` did not pass on a clean checkout of your change: exited with code 1.\nThe end of its output:\n${tail}`
const signOf = (feedback, { outcome = 'gate-fail', tailChars = 4000 } = {}) => failureSignature({ outcome, feedback }, { checkCmd: CHECK_CMD, tailChars })

test('7.9 failure signature: the first line naming a failing test, digits collapsed, white space folded', () => {
  const playwright = ['Running 3 tests using 1 worker', '  ✓  1 [chromium] › pause.spec.ts:4:3 › opens (812ms)', '  1) [chromium] › pause.spec.ts:12:5 › waits for ready  Error: Timed out 5000ms', '', '  1 failed'].join('\n')
  assert.equal(signOf(checkFailed(playwright)), '#) [chromium] › pause.spec.ts:#:# › waits for ready Error: Timed out #ms')
  assert.equal(signOf(checkFailed('ok 1 - a\nnot ok 2 - b (31ms)\n  ---')), 'not ok # - b (#ms)')
  assert.equal(signOf(checkFailed('\u001b[31mAssertionError [ERR_ASSERTION]: 1 !== 2\u001b[39m')), 'AssertionError [ERR_ASSERTION]: # !== #')
  assert.equal(signOf(checkFailed('step one\nRATCHET-VIOLATION: input 3; expected 4; observed 5')), 'RATCHET-VIOLATION: input #; expected #; observed #')
  assert.equal(signOf(checkFailed('FAIL tests/a.test.ts > adds')), 'FAIL tests/a.test.ts > adds')
  assert.equal(signOf(checkFailed('    TypeError: x is not a function')), 'TypeError: x is not a function')
  assert.equal(signOf(checkFailed(`not ok 1 - ${'x'.repeat(400)}`)).length, 200)
})

test('7.9 failure signature: only a gate-fail of the task\'s own check that names a failure has one', () => {
  assert.equal(signOf(checkFailed('not ok 1 - a'), { outcome: 'verify-fail' }), null)
  assert.equal(signOf('The regression command `npm test` did not pass on your change: lost tests.\nThe end of its output:\nnot ok 1 - a'), null, 'the suite failed, not the check')
  assert.equal(signOf(`The check \`${CHECK_CMD}\` did not pass on a clean checkout of your change: exited with code 1.\nIt printed nothing.`), null)
  assert.equal(signOf(checkFailed('nothing here that names a failure\nexit 1')), null)
  assert.equal(signOf(null), null)
  // Lines the supervisor appends after the output are not the check's.
  assert.equal(checkOutputTail(`${checkFailed('line')}\nThe run was killed by the supervisor (timeout): it ran out of time.`, CHECK_CMD), 'line')
  // A tail as long as limits.outputTailChars may begin mid-line: its first line is skipped.
  const cut = `r: expect(page) half a line\n${'filler\n'.repeat(10)}not ok 3 - the real one`
  assert.equal(signOf(checkFailed(cut), { tailChars: cut.length }), 'not ok # - the real one')
  assert.equal(signOf(checkFailed(cut), { tailChars: 4000 }), 'r: expect(page) half a line', 'a short tail is the whole output')
})
