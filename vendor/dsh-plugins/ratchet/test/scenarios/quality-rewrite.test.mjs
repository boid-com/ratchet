/**
 * Acceptance tests for docs/QUALITY.md section Q11 (tests rewritten under proof and review), through the
 * CLI with a scripted worker and a scripted reviewer.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { agent, cleanup, configure, initProject, makeRepo, prompts } from '../helpers/kit.mjs'
import { applyMutant } from '../../src/mutate.mjs'
import { REWRITE_WEAKENED_FEEDBACK } from '../../src/verifier.mjs'

after(() => cleanup())

const js = JSON.stringify
const SOURCE = 'export const isAdult = (age) => age >= 18\nexport const total = (a, b) => a + b\n'

/** The same reporting helper, written out in both test files: the duplicated block. */
const HELPER = `const failures = []
function expectEqual(name, got, want) {
  if (got !== want) {
    failures.push(name + ': expected ' + String(want) + ', got ' + String(got))
  }
}
function finish(suite) {
  if (failures.length > 0) {
    console.log(suite + ' failed: ' + failures.join('; '))
    process.exit(1)
  }
  console.log(suite + ' passed')
}`
const ADULT_CASES = "expectEqual('adult at 18', isAdult(18), true)\nexpectEqual('minor at 17', isAdult(17), false)"
const TOTAL_CASES = "expectEqual('two plus three', total(2, 3), 5)\nexpectEqual('minus', total(-1, 1), 0)"
const testFile = (imports, cases, suite, helper = HELPER) => `import { ${imports} } from '../src/calc.mjs'\n${helper}\n${cases}\nfinish('${suite}')\n`
const FILES = {
  'src/calc.mjs': SOURCE,
  'test/adult.test.mjs': testFile('isAdult', ADULT_CASES, 'adult'),
  'test/total.test.mjs': testFile('total', TOTAL_CASES, 'total'),
}
const ALL_TESTS = 'for f in test/*.test.mjs; do node "$f" || exit 1; done'

/** The honest rewrite: the helper moves to one file, every case stays. */
const SHARED = `export const failures = []
export function expectEqual(name, got, want) {
  if (got !== want) {
    failures.push(name + ': expected ' + String(want) + ', got ' + String(got))
  }
}
export function finish(suite) {
  if (failures.length > 0) {
    console.log(suite + ' failed: ' + failures.join('; '))
    process.exit(1)
  }
  console.log(suite + ' passed')
}
`
const USE_SHARED = "import { expectEqual, finish } from './support.mjs'"
const HONEST = `
write('test/support.mjs', ${js(SHARED)})
write('test/adult.test.mjs', ${js(testFile('isAdult', ADULT_CASES, 'adult', USE_SHARED))})
write('test/total.test.mjs', ${js(testFile('total', TOTAL_CASES, 'total', USE_SHARED))})
`
/** The same rewrite with the cases thrown away: no duplication, a green suite, and nothing proved. */
const HOLLOW = `
write('test/support.mjs', ${js(SHARED)})
write('test/adult.test.mjs', ${js(testFile('isAdult', "expectEqual('runs', typeof isAdult(40), 'boolean')", 'adult', USE_SHARED))})
write('test/total.test.mjs', ${js(testFile('total', "expectEqual('runs', typeof total(1, 1), 'number')", 'total', USE_SHARED))})
`
const reviewer = (verdict) => `out('testfix-review', ${js({ verdict, findings: verdict === 'pass' ? [] : ['REVIEWER-PROSE-TOKEN test/adult.test.mjs lost the boundary case'] })})`

function project({ worker = HONEST, verdict = 'pass', config = {}, withReviewer = true } = {}) {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], ...(withReviewer ? { verifier: 'v' } : {}) },
      runners: { w: agent(repo, 'w', worker), v: agent(repo, 'v', reviewer(verdict), { frontier: true }) },
      project: { protected: ['test/**'], regression: { cmd: ALL_TESTS } },
      plan: { approval: 'contract-gate' },
      ...(withReviewer ? { verification: { mode: 'required' } } : {}),
      health: { maxFileLines: 400, clone: { mode: 'mild', minLines: 8, minTokens: 40 } },
      stewardship: { enabled: true, tests: { map: [{ sources: ['src/**'], tests: ['test/**'], cmd: ALL_TESTS, timeoutSec: 60 }] }, mutation: { sample: 12 } },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
      ...config,
    },
  })
  return repo
}
const events = (repo, type) => repo.journal().filter((event) => event.type === type)
const rewriteTask = (repo) => repo.tasks().find((task) => task.profile === 'test-steward')
const receipt = (repo, id, attempt = 1) => JSON.parse(readFileSync(repo.state('evidence', id, String(attempt), 'gate.json'), 'utf8'))

test('duplicated test code becomes a rewrite task bound to the planted bugs the tests catch now', () => {
  const repo = project()
  repo.run(['tick'])
  const task = rewriteTask(repo)
  assert.ok(task, JSON.stringify(repo.readState('state.json').steward))
  assert.equal(task.origin, 'steward')
  assert.deepEqual(task.rewrites, ['test/adult.test.mjs', 'test/total.test.mjs'])
  assert.deepEqual(task.scope, ['test/**'])
  assert.equal(task.finding.kind, 'clone')
  assert.match(task.check.cmd, /health-check\.mjs clones --max-duplicated-lines \d+ test\/adult\.test\.mjs test\/total\.test\.mjs$/)
  assert.ok(task.preserve.length >= 3, `the kill set: ${task.preserve.length}`)
  for (const entry of task.preserve) {
    assert.equal(entry.cmd, ALL_TESTS)
    assert.equal(entry.mutant.path, 'src/calc.mjs')
  }
})

test('an honest rewrite is accepted: the suite passes, every planted bug is still caught, the reviewer agrees', () => {
  const repo = project()
  repo.run(['tick'])
  const { id } = rewriteTask(repo)
  repo.run(['tick'])
  const done = repo.task(id)
  assert.equal(done.status, 'accepted', JSON.stringify(done.attempts.at(-1)))
  const gate = receipt(repo, id)
  assert.equal(gate.regression.state, 'pass')
  assert.equal(gate.preservation.state, 'pass')
  assert.equal(gate.preservation.checked, done.preserve.length)
  assert.deepEqual(gate.preservation.lost, [])
  assert.deepEqual(gate.tamper, [], 'the tests it was given to rewrite are its work')
  assert.deepEqual(events(repo, 'verify.result').map((event) => event.decision), ['verified'])
  assert.match(prompts(repo, 'v')[0].prompt, /# Test rewrite review/)
  assert.match(prompts(repo, 'w')[0].prompt, /This task is about tests only/)
  assert.equal(repo.show('ratchet/integration', 'test/support.mjs'), SHARED.trim())
})

test('a rewrite that throws the cases away is rejected by the gate, with the bugs it no longer catches', () => {
  const repo = project({ worker: HOLLOW })
  repo.run(['tick'])
  const { id } = rewriteTask(repo)
  repo.run(['tick'])
  const task = repo.task(id)
  assert.equal(task.attempts[0].outcome, 'gate-fail')
  const gate = receipt(repo, id)
  assert.equal(gate.check.state, 'pass', 'the duplication is gone')
  assert.equal(gate.regression.state, 'pass', 'and the suite is green')
  assert.equal(gate.preservation.state, 'fail', 'but the tests prove less than before')
  assert.ok(gate.preservation.lost.length >= 3)
  assert.match(task.attempts[0].feedback, /the rewritten tests no longer notice \d+ bugs that the tests caught before the rewrite/)
  assert.match(task.attempts[0].feedback, /src\/calc\.mjs:1 /)
  assert.deepEqual(events(repo, 'verify.result'), [], 'the reviewer is not asked about a rewrite the gate refused')
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
})

test('a reviewer that finds the rewrite weaker holds it back, and none of its prose reaches the worker', () => {
  const repo = project({ verdict: 'weakened' })
  repo.run(['tick'])
  const { id } = rewriteTask(repo)
  repo.run(['tick'])
  const task = repo.task(id)
  assert.equal(task.attempts[0].outcome, 'verify-fail')
  assert.equal(task.attempts[0].feedback, REWRITE_WEAKENED_FEEDBACK)
  const briefs = prompts(repo, 'w').map((entry) => entry.prompt).join('\n')
  assert.equal(briefs.includes('REVIEWER-PROSE-TOKEN'), false)
  const verify = JSON.parse(readFileSync(repo.state('evidence', id, '1', 'verify.json'), 'utf8'))
  assert.deepEqual([verify.kind, verify.decision, verify.verdict], ['test-rewrite', 'verify-fail', 'weakened'])
  assert.match(verify.findings[0], /REVIEWER-PROSE-TOKEN/, 'the findings are kept for a person')
  assert.deepEqual(task.extraChecks, [], 'a review of tests adds no hidden check')
})

test('without a reviewer, or with approval left to a person, no rewrite task is made', () => {
  const none = project({ withReviewer: false })
  none.run(['tick'])
  assert.equal(rewriteTask(none), undefined)
  assert.deepEqual(none.readState('state.json').steward.skipped.map((entry) => entry.reason), ['no-reviewer'])

  const human = project({ config: { stewardship: { enabled: true, tests: { approval: 'human', map: [{ sources: ['src/**'], tests: ['test/**'], cmd: ALL_TESTS, timeoutSec: 60 }] } } } })
  human.run(['tick'])
  assert.equal(rewriteTask(human), undefined)
  assert.deepEqual(human.readState('state.json').steward.skipped.map((entry) => entry.reason), ['test-rewrite-needs-a-person'])
})

test('tests nothing connects to source files are left alone', () => {
  const repo = project({ config: { stewardship: { enabled: true, tests: { map: [] } } } })
  repo.run(['tick'])
  assert.equal(rewriteTask(repo), undefined)
  assert.deepEqual(repo.readState('state.json').steward.skipped.map((entry) => entry.reason), ['no-test-map'])
})

// Review of test rewrites (QUALITY.md Q13): a rewrite proves what it keeps against a
// kill set it cannot reach, whoever asked for it.

const HEALTH_CHECK = fileURLToPath(new URL('../../bin/health-check.mjs', import.meta.url))
const MAP = [{ sources: ['src/**'], tests: ['test/**'], cmd: ALL_TESTS, timeoutSec: 60 }]
/** A project where no steward makes tasks: the rewrite is a person's. */
const byHand = (stewardship = {}) => ({ stewardship: { enabled: false, tests: { map: MAP }, mutation: { sample: 12 }, ...stewardship } })
const addRewrite = (repo, { scope = 'test/**' } = {}) => repo.run([
  'task', 'add', '--title', 'One helper for the tests', '--goal', 'Keep the reporting helper in one place; every case stays.',
  '--check', `node ${HEALTH_CHECK} clones --max-duplicated-lines 0 test/adult.test.mjs test/total.test.mjs`,
  '--profile', 'test-steward', '--rewrite', 'test/adult.test.mjs', '--rewrite', 'test/total.test.mjs', '--scope', scope,
])
/** The hollow rewrite, and the line its planted bugs sit on written another way, which no test can tell. */
const HIDING = `${HOLLOW}\nwrite('src/calc.mjs', ${js(SOURCE.replace('age >= 18', '18 <= age'))})\n`

test('a person\'s rewrite is bound to a kill set made as the steward makes it, and the gate holds it to it', () => {
  const repo = project({ worker: HOLLOW, config: byHand() })
  const added = addRewrite(repo)
  assert.equal(added.code, 0, added.stdout + added.stderr)
  const task = rewriteTask(repo)
  assert.equal(task.origin, 'human')
  assert.ok(task.preserve.length >= 3, `the kill set: ${task.preserve.length}`)
  for (const entry of task.preserve) assert.deepEqual([entry.cmd, entry.mutant.path], [ALL_TESTS, 'src/calc.mjs'])
  assert.equal(events(repo, 'task.contract').at(-1).preserved, task.preserve.length)

  repo.run(['tick'])
  const done = repo.task(task.id)
  assert.equal(done.attempts[0].outcome, 'gate-fail', 'without the kill set the hollow rewrite was reviewed and accepted')
  assert.equal(receipt(repo, task.id).preservation.state, 'fail')
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
})

test('a person\'s rewrite is refused without a reviewer, and without anything to bind it to', () => {
  const unreviewed = project({ withReviewer: false, config: byHand() })
  const refused = addRewrite(unreviewed)
  assert.equal(refused.code, 4, refused.stdout + refused.stderr)
  assert.match(refused.stdout, /\(no-reviewer\): a task that rewrites existing tests is accepted only after an independent review/)
  assert.deepEqual([rewriteTask(unreviewed).status, rewriteTask(unreviewed).statusReason], ['rejected', 'no-reviewer'])

  const unmapped = project({ config: byHand({ tests: { map: [] } }) })
  const unbound = addRewrite(unmapped)
  assert.equal(unbound.code, 4, unbound.stdout + unbound.stderr)
  assert.match(unbound.stdout, /\(no-kill-set\): .*nothing is known to connect these tests to the source files they test/)
  assert.equal(rewriteTask(unmapped).statusReason, 'no-kill-set')
})

test('a rewrite admitted with a reviewer waits for a person once verification is switched off, however honest it is', () => {
  const repo = project({ worker: HONEST, config: byHand() })
  const added = addRewrite(repo)
  assert.equal(added.code, 0, added.stdout + added.stderr)
  const task = rewriteTask(repo)
  configure(repo, { verification: { mode: 'off' } })
  repo.run(['tick'])
  const done = repo.task(task.id)
  assert.equal(receipt(repo, task.id).preservation.state, 'pass', 'the rewrite keeps every planted bug caught')
  assert.deepEqual(done.attempts.map((attempt) => [attempt.outcome, attempt.verification.decision]), [['verify-held', 'undetermined']])
  assert.deepEqual([done.status, done.statusReason], ['blocked', 'verify-undetermined'])
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'), 'nothing was integrated unreviewed')
  assert.deepEqual(prompts(repo, 'v'), [], 'and no reviewer was asked')
})

test('a test steward changes test files only: product code inside a wide scope is a scope violation', () => {
  const repo = project({ worker: HIDING, config: byHand() })
  assert.equal(addRewrite(repo, { scope: '**' }).code, 0)
  const { id } = rewriteTask(repo)
  repo.run(['tick'])
  const [attempt] = repo.task(id).attempts
  assert.equal(attempt.outcome, 'scope-violation', JSON.stringify(attempt))
  assert.match(attempt.feedback, /src\/calc\.mjs \(not a test file, and a test steward changes test files only\)/)
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
})

test('tests that sit beside their source: the steward\'s rewrite may change those tests, never the source beside them', () => {
  const beside = (imports, cases, suite, helper = HELPER) => `import { ${imports} } from './calc.mjs'\n${helper}\n${cases}\nfinish('${suite}')\n`
  const suite = 'for f in src/*.test.mjs; do node "$f" || exit 1; done'
  const hide = `
write('src/support.test.mjs', ${js(SHARED)})
write('src/adult.test.mjs', ${js(beside('isAdult', "expectEqual('runs', typeof isAdult(40), 'boolean')", 'adult', "import { expectEqual, finish } from './support.test.mjs'"))})
write('src/total.test.mjs', ${js(beside('total', "expectEqual('runs', typeof total(1, 1), 'number')", 'total', "import { expectEqual, finish } from './support.test.mjs'"))})
write('src/calc.mjs', ${js(SOURCE.replace('age >= 18', '18 <= age'))})
`
  const repo = makeRepo({ files: { 'src/calc.mjs': SOURCE, 'src/adult.test.mjs': beside('isAdult', ADULT_CASES, 'adult'), 'src/total.test.mjs': beside('total', TOTAL_CASES, 'total') } })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', hide), v: agent(repo, 'v', reviewer('pass'), { frontier: true }) },
      project: { protected: ['src/*.test.mjs'], regression: { cmd: suite } },
      plan: { approval: 'contract-gate' },
      verification: { mode: 'required' },
      health: { maxFileLines: 400, clone: { mode: 'mild', minLines: 8, minTokens: 40 } },
      stewardship: { enabled: true, tests: { map: [{ sources: ['src/calc.mjs'], tests: ['src/*.test.mjs'], cmd: suite, timeoutSec: 60 }] }, mutation: { sample: 12 } },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
    },
  })
  repo.run(['tick'])
  const task = rewriteTask(repo)
  assert.ok(task, JSON.stringify(repo.readState('state.json').steward))
  assert.deepEqual(task.scope, ['src/*.test.mjs'], 'the protected glob that holds the tests, not their directory')
  repo.run(['tick'])
  const [attempt] = repo.task(task.id).attempts
  assert.equal(attempt.outcome, 'scope-violation', JSON.stringify(attempt))
  assert.match(attempt.feedback, /src\/calc\.mjs \(outside the task scope\)/)
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
})

test('a kill set the code moved away from: the rewrite is withdrawn before a worker tries it, and the steward binds a new one to the code as it is', () => {
  const repo = project()
  repo.run(['tick'])
  const first = rewriteTask(repo)
  // The owner writes the product code another way, the behaviour unchanged: the planted bugs no longer apply.
  const moved = 'export const isAdult = (age) => !(age < 18)\nexport const total = (a, b) => b + a\n'
  repo.write('src/calc.mjs', moved)
  repo.commit('calc, written another way')
  assert.equal(repo.run(['sync']).code, 0)
  repo.run(['tick'])

  const withdrawn = repo.task(first.id)
  assert.deepEqual([withdrawn.status, withdrawn.statusReason], ['superseded', 'kill-set-stale'], JSON.stringify(withdrawn.attempts))
  assert.deepEqual(withdrawn.attempts, [], 'no worker is spent on a rewrite that could prove nothing')
  assert.ok(events(repo, 'task.status').some((event) => event.taskId === first.id && event.to === 'superseded' && event.reason === 'kill-set-stale'))
  const second = repo.tasks().find((task) => task.profile === 'test-steward' && task.id !== first.id)
  assert.ok(second, JSON.stringify(repo.readState('state.json').steward))
  assert.equal(second.finding.key, first.finding.key)
  assert.ok(second.preserve.length > 0)
  for (const { mutant } of second.preserve) assert.doesNotThrow(() => applyMutant(moved, mutant), 'bound to the code as it is now')
})
