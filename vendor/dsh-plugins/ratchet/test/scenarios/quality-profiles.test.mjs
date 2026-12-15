/**
 * Acceptance tests for docs/QUALITY.md section Q2 (task profile).
 *
 * Written from the specification. Every test builds its own repository, drives ratchet through the CLI
 * with scripted fake agents, and asserts on what the specification makes observable: task records,
 * journal events, receipts, briefs and exit codes.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify

/** A library whose one source file is "too long" (the check counts its lines) and whose test pins `add`. */
const LONG = `${Array.from({ length: 30 }, (_, i) => `// line ${i + 1}`).join('\n')}\nexport const add = (a, b) => a + b\n`
const SHORT_RIGHT = 'export const add = (a, b) => a + b\n'
const SHORT_WRONG = 'export const add = (a, b) => a - b\n'
const TEST_ADD = "import assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\nassert.equal(add(2, 3), 5)\nconsole.log('add ok')\n"
const TEST_ADD_WEAK = "import { add } from '../src/calc.mjs'\nadd(2, 3)\nconsole.log('add ok')\n"

const FILES = { 'src/calc.mjs': LONG, 'test/add.test.mjs': TEST_ADD }
/** Fails while the file has more than 10 lines: the stand-in for a health assertion. */
const CHECK_SHORT = 'test "$(wc -l < src/calc.mjs)" -le 10'
const SUITE = 'node test/add.test.mjs'

/**
 * A project with one worker, a regression suite, protected tests and the given schedule. `reviewed`: with
 * a reviewer that passes every test rewrite and a map from the source to the tests, which a rewrite of
 * existing tests needs (QUALITY.md Q11: its kill set and its review).
 */
function project({ body, schedule = 'batched', regression = SUITE, files = FILES, config = {}, reviewed = false }) {
  const repo = makeRepo({ files })
  const review = reviewed
    ? {
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', body), v: agent(repo, 'v', `out('testfix-review', ${js({ verdict: 'pass', findings: [] })})`, { frontier: true }) },
      verification: { mode: 'required' },
      stewardship: { tests: { map: [{ sources: ['src/**'], tests: ['test/**'], cmd: regression, timeoutSec: 60 }] } },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
    }
    : { roles: { worker: ['w'] }, runners: { w: agent(repo, 'w', body) } }
  initProject(repo, {
    config: {
      ...review,
      project: { protected: ['test/**'], regression: { cmd: regression, schedule, batch: { minutes: 600, accepted: 50 } } },
      ...config,
    },
  })
  return repo
}

const add = (repo, extra = []) => repo.run(['task', 'add', '--title', 'Shorten calc', '--goal', 'src/calc.mjs has at most 10 lines', '--check', CHECK_SHORT, ...extra])
const outcome = (repo, id = 'T0001') => repo.task(id).attempts.at(-1)?.outcome
const receipt = (repo, id = 'T0001', attempt = 1) => JSON.parse(readFileSync(repo.state('evidence', id, String(attempt), 'gate.json'), 'utf8'))

test('a builder under the batched schedule is accepted without the suite; a refactorer with the same change is not', () => {
  const builder = project({ body: `write('src/calc.mjs', ${js(SHORT_WRONG)})` })
  assert.equal(add(builder).code, 0)
  builder.run(['tick'])
  assert.equal(outcome(builder), 'accepted', 'the baseline behaviour of the batched schedule: the suite is deferred')
  assert.equal(receipt(builder).regression.state, 'deferred')

  const refactorer = project({ body: `write('src/calc.mjs', ${js(SHORT_WRONG)})` })
  assert.equal(add(refactorer, ['--profile', 'refactorer']).code, 0)
  refactorer.run(['tick'])
  assert.equal(outcome(refactorer), 'gate-fail', 'a refactoring that changes behaviour is rejected in its own gate')
  const gate = receipt(refactorer)
  assert.equal(gate.check.state, 'pass', 'the health check itself passes: only the suite shows the damage')
  assert.equal(gate.regression.state, 'fail')
  assert.match(refactorer.task('T0001').attempts[0].feedback, /regression/)
  assert.equal(refactorer.rev('ratchet/integration'), refactorer.rev('main'), 'nothing of it was integrated')
})

test('a refactorer that keeps behaviour is accepted, with the suite on its receipt', () => {
  const repo = project({ body: `write('src/calc.mjs', ${js(SHORT_RIGHT)})` })
  add(repo, ['--profile', 'refactorer'])
  repo.run(['tick'])
  assert.equal(outcome(repo), 'accepted')
  assert.equal(receipt(repo).regression.state, 'pass')
  assert.equal(repo.task('T0001').profile, 'refactorer')
})

test('a refactorer cannot change a test: the test is restored and the suite decides', () => {
  const repo = project({ body: `write('src/calc.mjs', ${js(SHORT_WRONG)})\nwrite('test/add.test.mjs', ${js(TEST_ADD_WEAK)})` })
  add(repo, ['--profile', 'refactorer'])
  repo.run(['tick'])
  assert.equal(outcome(repo), 'gate-fail')
  assert.deepEqual(receipt(repo).tamper, ['test/add.test.mjs'])
  assert.ok(repo.task('T0001').flags.includes('tamper'))
})

test('the brief of a refactorer states the refactoring rules; a builder brief keeps its own', () => {
  const repo = project({ body: `write('src/calc.mjs', ${js(SHORT_RIGHT)})` })
  add(repo, ['--profile', 'refactorer'])
  repo.run(['tick'])
  const brief = prompts(repo, 'w')[0].prompt
  assert.match(brief, /This task is a refactoring/)
  assert.match(brief, /Change structure, never behaviour/)
  assert.doesNotMatch(brief, /Work only on the task described below/)

  const plain = project({ body: `write('src/calc.mjs', ${js(SHORT_RIGHT)})`, schedule: 'every-attempt' })
  add(plain)
  plain.run(['tick'])
  const builderBrief = prompts(plain, 'w')[0].prompt
  assert.match(builderBrief, /Work only on the task described below/)
  assert.doesNotMatch(builderBrief, /refactoring/)
  assert.equal(plain.task('T0001').profile, undefined, 'a task without a profile stores none')
})

test('a refactorer or test-steward task is refused when no regression command is configured', () => {
  for (const profile of ['refactorer', 'test-steward']) {
    const repo = project({ body: '', regression: '', schedule: 'every-attempt' })
    const added = add(repo, ['--profile', profile, '--scope', 'test/**'])
    assert.equal(added.code, 4, added.stdout)
    assert.equal(repo.task('T0001').status, 'rejected')
    assert.equal(repo.task('T0001').statusReason, 'no-regression-command')
  }
})

test('an unknown profile and a test steward without a scope are invalid', () => {
  const repo = project({ body: '' })
  assert.equal(add(repo, ['--profile', 'wizard']).code, 4)
  assert.equal(repo.task('T0001').statusReason, 'invalid')
  assert.equal(add(repo, ['--profile', 'test-steward']).code, 4)
  assert.equal(repo.task('T0002').statusReason, 'invalid')
  assert.equal(add(repo, ['--profile', 'refactorer', '--rewrite', 'test/add.test.mjs']).code, 4)
  assert.equal(repo.task('T0003').statusReason, 'invalid')
})

// ---------------------------------------------------------------------------------------------------------
// The test steward
// ---------------------------------------------------------------------------------------------------------

const NEW_TEST = "import assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\nassert.equal(add(-1, 1), 0)\nconsole.log('zero ok')\n"
const CHECK_NEW = 'node test/zero.test.mjs'
const STEWARD = ['--profile', 'test-steward', '--scope', 'test/**']
const addTest = (repo, extra = []) => repo.run(['task', 'add', '--title', 'Cover add at zero', '--goal', 'a test pins add(-1, 1)', '--check', CHECK_NEW, ...STEWARD, ...extra])

test('a test steward may add a test where a protected glob covers the directory', () => {
  const repo = project({ body: `write('test/zero.test.mjs', ${js(NEW_TEST)})`, regression: `${SUITE} && ${CHECK_NEW} || ${SUITE}` })
  assert.equal(addTest(repo).code, 0)
  repo.run(['tick'])
  assert.equal(outcome(repo), 'accepted')
  assert.deepEqual(receipt(repo).tamper, [], 'the new test is its work, not tampering')
  assert.equal(repo.show('ratchet/integration', 'test/zero.test.mjs'), NEW_TEST.trim())
})

test('a test steward may not change an existing test it was not given, and may change one it was', () => {
  const body = `write('test/zero.test.mjs', ${js(NEW_TEST)})\nwrite('test/add.test.mjs', ${js(TEST_ADD_WEAK)})`
  const strict = project({ body })
  addTest(strict)
  strict.run(['tick'])
  assert.equal(outcome(strict), 'accepted', 'the new test stands; the edit of the other one is undone')
  assert.deepEqual(receipt(strict).tamper, ['test/add.test.mjs'])
  assert.equal(strict.show('ratchet/integration', 'test/add.test.mjs'), TEST_ADD.trim())

  // A test it was given may change: under the proof a rewrite owes (QUALITY.md Q11), a kill set and a review.
  const rewritten = "import assert from 'node:assert/strict'\nimport { add } from '../src/calc.mjs'\nfor (const [a, b, sum] of [[2, 3, 5], [0, 0, 0]]) assert.equal(add(a, b), sum)\nconsole.log('add ok')\n"
  const given = project({ body: `write('test/zero.test.mjs', ${js(NEW_TEST)})\nwrite('test/add.test.mjs', ${js(rewritten)})`, reviewed: true })
  assert.equal(addTest(given, ['--rewrite', 'test/add.test.mjs']).code, 0)
  given.run(['tick'])
  assert.equal(outcome(given), 'accepted', JSON.stringify(given.task('T0001').attempts.at(-1)))
  assert.deepEqual(receipt(given).tamper, [])
  assert.equal(given.show('ratchet/integration', 'test/add.test.mjs'), rewritten.trim())
  assert.deepEqual(given.task('T0001').rewrites, ['test/add.test.mjs'])
  assert.ok(given.task('T0001').preserve.length > 0, 'bound to the planted bugs the test caught')
})

test('a test steward that changes product code is a scope violation', () => {
  const repo = project({ body: `write('test/zero.test.mjs', ${js(NEW_TEST)})\nwrite('src/calc.mjs', ${js(SHORT_RIGHT)})` })
  addTest(repo)
  repo.run(['tick'])
  assert.equal(outcome(repo), 'scope-violation')
})

test('a test steward whose new test breaks the suite is rejected in its own gate, even when batched', () => {
  // The suite runs every test file; the new one fails on the real code.
  const failing = "import assert from 'node:assert/strict'\nassert.equal(1, 2)\n"
  const repo = project({ body: `write('test/zero.test.mjs', ${js(failing)})`, regression: 'for f in test/*.test.mjs; do node "$f" || exit 1; done' })
  repo.run(['task', 'add', '--title', 'Add a test', '--goal', 'a new test file exists', '--check', 'test -f test/zero.test.mjs', ...STEWARD])
  repo.run(['tick'])
  assert.equal(outcome(repo), 'gate-fail')
  assert.equal(receipt(repo).regression.state, 'fail')
})

test('the brief of a test steward states the test rules', () => {
  const repo = project({ body: `write('test/zero.test.mjs', ${js(NEW_TEST)})` })
  addTest(repo)
  repo.run(['tick'])
  assert.match(prompts(repo, 'w')[0].prompt, /This task is about tests only/)
})

// ---------------------------------------------------------------------------------------------------------
// Who can set a profile
// ---------------------------------------------------------------------------------------------------------

test('a planner cannot set a profile: the field of a plan is ignored and the task is a builder', () => {
  const repo = makeRepo({ files: FILES })
  const planner = agent(repo, 'p', `
write('test/short.check.mjs', "import { readFileSync } from 'node:fs'\\nif (readFileSync('src/calc.mjs', 'utf8').split('\\\\n').length > 11) process.exit(1)\\n")
out('plan', { tasks: [{ title: 'Shorten calc', goal: 'at most 10 lines', acceptance: ['calc.mjs has at most 10 lines'], check: { cmd: 'node test/short.check.mjs' }, contractFiles: ['test/short.check.mjs'], profile: 'refactorer', rewrites: ['test/add.test.mjs'] }] })
`, { frontier: true })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], planner: 'p' },
      runners: { w: agent(repo, 'w', ''), p: planner },
      project: { protected: ['test/**'], regression: { cmd: SUITE } },
      plan: { approval: 'contract-gate' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
    },
  })
  const planned = repo.run(['plan'])
  assert.equal(planned.code, 0, planned.stderr)
  const [task] = repo.tasks()
  assert.equal(task.origin, 'planner')
  assert.equal(task.profile, undefined)
  assert.equal(task.rewrites, undefined)
})

test('task import accepts a profile and a finding, and task show reports them', () => {
  const repo = project({ body: '' })
  const file = repo.write('../import.json', js([{ title: 'Shorten calc', goal: 'at most 10 lines', check: { cmd: CHECK_SHORT }, profile: 'refactorer', finding: { kind: 'oversize', key: 'oversize:src/calc.mjs', paths: ['src/calc.mjs'] } }]))
  const imported = repo.run(['task', 'import', file])
  assert.equal(imported.code, 0, imported.stderr + imported.stdout)
  const shown = repo.json(['task', 'show', 'T0001'])
  assert.equal(shown.task?.profile ?? shown.profile, 'refactorer')
  assert.deepEqual((shown.task ?? shown).finding, { kind: 'oversize', key: 'oversize:src/calc.mjs', paths: ['src/calc.mjs'] })
})
