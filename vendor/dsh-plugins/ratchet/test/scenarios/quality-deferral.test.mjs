/**
 * Acceptance tests for docs/QUALITY.md section Q10 (late findings become follow-up tasks), through the
 * CLI with a scripted worker and a scripted reviewer that finds a new case in every round.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify
const NODE = js(process.execPath)
const FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}
const ACCEPTANCE = ['add(1, 2) returns 3', 'add(-1, -1) returns -2', 'add(0, 5) returns 5']
const CHECK = `${NODE} test/add.check.mjs`

/** Passes the check, wrong for negative numbers. */
const ABS = 'export function add(a, b) { return Math.abs(a) + Math.abs(b) }\n'
/** Right for negative numbers, wrong when an operand is zero. */
const NO_ZERO = 'export function add(a, b) { if (a === 0 || b === 0) return 0; return a + b }\n'
/** Right for zero, wrong for large numbers. */
const NO_LARGE = 'export function add(a, b) { if (a > 100) return 100; return a + b }\n'
/** Wrong for zero and for large numbers. */
const NO_ZERO_NO_LARGE = 'export function add(a, b) { if (a === 0 || b === 0) return 0; if (a > 100) return 100; return a + b }\n'
/** Right for all of those, wrong for seven. */
const NO_SEVEN = 'export function add(a, b) { if (a === 7) return 0; return a + b }\n'
const GOOD = 'export function add(a, b) { return a + b }\n'

const probe = (name, call, want, acceptance = name === 'negative' ? 1 : name === 'zero' ? 2 : 0) => ({
  title: `${name} operands`,
  acceptance,
  cmd: `${NODE} probe-${name}.mjs`,
  timeoutSec: 30,
  files: { [`probe-${name}.mjs`]: `import { add } from './src/add.mjs'\nconst got = ${call}\nif (got !== ${want}) {\n  console.log('RATCHET-VIOLATION: input ${call}; expected ${want}; observed ' + got)\n  process.exitCode = 1\n}\n` },
})
const NEGATIVE = probe('negative', 'add(-1, -1)', -2)
const ZERO = probe('zero', 'add(0, 5)', 5)
const LARGE = probe('large', 'add(200, 1)', 201)
const SEVEN = probe('seven', 'add(7, 7)', 14)
/** A second case of the statement about negative numbers, as another reviewer would write it. */
const NEGATIVE_AGAIN = probe('negative-again', 'add(-2, -3)', -5, 1)
const fail =(...counterexamples) => ({ verdict: 'fail', counterexamples, ambiguities: [] })
const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }

/** A worker that writes the n-th implementation on its n-th run; a reviewer that gives its n-th verdict. */
const workerOf = (implementations) => `const n = bump()\nwrite('src/add.mjs', (${js(implementations)})[Math.min(n, ${implementations.length}) - 1])`
const reviewerOf = (verdicts) => `const n = bump()\nout('verdict', (${js(verdicts)})[Math.min(n, ${verdicts.length}) - 1])`

function project({ implementations = [], worker = workerOf(implementations), verdicts, verification = {}, tick = { maxAttempts: 8 }, more = {} }) {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', worker), v: agent(repo, 'v', reviewerOf(verdicts), { frontier: true }) },
      project: { protected: ['test/**'] },
      verification: { mode: 'required', maxRounds: 2, ...verification },
      attempts: { retryFrom: 'previous' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
      tick,
      ...more,
    },
  })
  const added = repo.run(['task', 'add', '--id', 'ADD', '--title', 'Implement add', '--goal', 'add(a, b) returns the sum', '--check', CHECK, ...ACCEPTANCE.flatMap((s) => ['--accept', s]), '--scope', 'src/**'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return repo
}
const decisions = (repo) => repo.journal().filter((event) => event.type === 'verify.result').map((event) => event.decision)
const followUps = (repo) => repo.tasks().filter((task) => task.origin === 'verifier')

test('block, the default: a finding in round two holds the candidate back, as before', () => {
  const repo = project({ implementations: [ABS, NO_ZERO, GOOD], verdicts: [fail(NEGATIVE), fail(ZERO), PASS] })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome).slice(0, 2), ['verify-fail', 'verify-fail'])
  assert.deepEqual(decisions(repo).slice(0, 2), ['verify-fail', 'verify-fail'])
  assert.deepEqual(followUps(repo), [])
  assert.equal(task.extraChecks.length, 2, 'both counterexamples became hidden checks of the task')
})

test('defer: the round-two finding becomes a follow-up task and the candidate is accepted', () => {
  const repo = project({ implementations: [ABS, NO_ZERO, GOOD], verdicts: [fail(NEGATIVE), fail(ZERO), PASS], verification: { lateFindings: 'defer' } })
  repo.run(['tick'])

  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'accepted'], 'round one blocks as always; round two no longer does')
  assert.equal(task.status, 'accepted')
  assert.ok(task.flags.includes('deferred'))
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1'], 'the late finding is not added to the task it was found on')

  const [followUp] = followUps(repo)
  assert.ok(followUp, 'a follow-up task exists')
  assert.deepEqual(followUp.deps, ['ADD'])
  assert.equal(followUp.priority, task.priority + 50)
  assert.deepEqual(followUp.acceptance, ACCEPTANCE)
  assert.equal(followUp.check.cmd, task.check.cmd)
  assert.deepEqual(followUp.scope, ['src/**'])
  assert.equal(followUp.finding.kind, 'deferred')
  assert.match(followUp.finding.key, /^deferred:ADD:[0-9a-f]{12}$/)
  assert.deepEqual(followUp.extraChecks.map((extra) => [extra.id, extra.origin, extra.acceptance]), [['V1', 'verifier', 2]])
  assert.match(followUp.title, /^Follow-up to ADD: add\(0, 5\) returns 5$/)
  assert.match(followUp.goal, /RATCHET-VIOLATION: input add\(0, 5\); expected 5; observed 0/)
  assert.doesNotMatch(followUp.goal, /probe-zero/, 'the name of the reviewer\'s file stays hidden')

  const verify = repo.journal().filter((event) => event.type === 'verify.result')
  assert.deepEqual(verify.slice(0, 2).map((event) => event.decision), ['verify-fail', 'deferred'])
  assert.deepEqual(verify[1].followUps, [followUp.id])
  assert.equal(verify[1].dropped, 0)
  assert.deepEqual(repo.journal().filter((event) => event.type === 'task.deferred').map((event) => [event.taskId, event.followUp, event.acceptance]), [['ADD', followUp.id, 2]])

  // The follow-up is ordinary work: the same tick, or the next, hands it to a worker with the violation.
  repo.run(['tick'])
  const done = repo.task(followUp.id)
  assert.equal(done.status, 'accepted', JSON.stringify(done.attempts.at(-1)))
  const brief = prompts(repo, 'w').find((entry) => entry.task === followUp.id).prompt
  assert.match(brief, /in which this acceptance statement does not hold/)
  assert.match(brief, /extra check V1 fails/)
  assert.doesNotMatch(brief, /probe-zero/)
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), GOOD.trim())
})

test('defer from round one: the first finding is already a follow-up', () => {
  const repo = project({ implementations: [ABS, GOOD], verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer', deferFromRound: 1 } })
  repo.run(['tick'])
  assert.deepEqual(repo.task('ADD').attempts.map((attempt) => attempt.outcome), ['accepted'])
  assert.equal(followUps(repo).length, 1)
  assert.deepEqual(repo.task('ADD').extraChecks, [])
})

// The owner's decision on review QM5 ("Hold it back"): a reproduced counterexample that cannot become a
// follow-up is never dropped with only a count on record; the candidate is held back as under "block".

test('at most maxDeferred follow-ups per task: findings beyond them hold the candidate back as under block, and none is dropped', () => {
  // The second implementation is wrong for zero and for large numbers: the reviewer reproduces both, and
  // there is room for one follow-up.
  const repo = project({ implementations: [ABS, NO_ZERO_NO_LARGE, GOOD], verdicts: [fail(NEGATIVE), fail(ZERO, LARGE), PASS], verification: { lateFindings: 'defer', maxDeferred: 1 } })
  repo.run(['tick'])
  const verify = repo.journal().filter((event) => event.type === 'verify.result')[1]
  assert.deepEqual([verify.decision, verify.reproduced, verify.heldBack, verify.followUps, verify.dropped], ['verify-fail', 2, 'max-deferred', undefined, undefined])
  assert.deepEqual(followUps(repo), [], 'nothing is deferred unless every finding can be')
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome).slice(0, 2), ['verify-fail', 'verify-fail'], 'not integrated with the findings')
  assert.equal(task.extraChecks.length, 3, 'both late findings became hidden checks of the task, as under block')
  assert.equal(JSON.parse(readFileSync(repo.state('evidence', 'ADD', '2', 'verify.json'), 'utf8')).heldBack, 'max-deferred')
})

test('a follow-up does not have follow-ups: its late finding holds it back as under block, and is not dropped', () => {
  // The follow-up's first try is wrong for large numbers (round one: held back), its second for sevens
  // (round two: a finding that would be deferred, and a follow-up's cannot be).
  const repo = project({
    implementations: [ABS, NO_ZERO, NO_LARGE, NO_SEVEN, GOOD],
    verdicts: [fail(NEGATIVE), fail(ZERO), fail(LARGE), fail(SEVEN), PASS],
    verification: { lateFindings: 'defer' },
  })
  repo.run(['tick'])
  repo.run(['tick'])
  const [followUp] = followUps(repo)
  assert.equal(followUps(repo).length, 1, 'no follow-up of the follow-up')
  assert.deepEqual(followUp.attempts.map((attempt) => attempt.outcome).slice(0, 2), ['verify-fail', 'verify-fail'], 'the second try is not accepted with the finding')
  const second = repo.journal().filter((event) => event.type === 'verify.result' && event.taskId === followUp.id)[1]
  assert.deepEqual([second.decision, second.heldBack, second.followUps], ['verify-fail', 'follow-up', undefined])
  assert.ok(followUp.extraChecks.some((extra) => extra.origin === 'verifier' && extra.cmd.includes('probe-seven')), 'the late finding is a hidden check of the follow-up')
})

test('one follow-up per statement while nobody has started it: two late findings on one statement share a task', () => {
  // Round one: wrong for zero. Round two: right for zero, wrong for negative numbers, shown by two cases.
  // maxDeferred 1 would have dropped the second case; joined to the first it is kept.
  const repo = project({
    implementations: [NO_ZERO, ABS, GOOD],
    verdicts: [fail(ZERO), fail(NEGATIVE, NEGATIVE_AGAIN, LARGE), PASS],
    verification: { lateFindings: 'defer', maxDeferred: 1 },
    tick: { maxAttempts: 2 },
  })
  repo.run(['tick'])
  assert.equal(repo.task('ADD').status, 'accepted')
  const [followUp] = followUps(repo)
  assert.equal(followUps(repo).length, 1)
  assert.deepEqual(followUp.extraChecks.map((extra) => [extra.id, extra.origin, extra.acceptance]), [['V1', 'verifier', 1], ['V2', 'verifier', 1]])
  const verify = repo.journal().filter((event) => event.type === 'verify.result')[1]
  // LARGE passes on this candidate, so it is not a finding at all: two reproduced, none dropped.
  assert.deepEqual([verify.decision, verify.reproduced, verify.followUps, verify.dropped], ['deferred', 2, [followUp.id], 0])
  assert.deepEqual(
    repo.journal().filter((event) => event.type === 'task.deferred').map((event) => [event.followUp, event.acceptance, event.joined ?? false]),
    [[followUp.id, 1, false], [followUp.id, 1, true]],
  )
  assert.ok(repo.exists(`.ratchet/heldout/${followUp.id}/V2/probe-negative-again.mjs`), 'the joined check is held out with the follow-up')

  // One worker closes both cases.
  repo.run(['tick'])
  assert.equal(repo.task(followUp.id).status, 'accepted', JSON.stringify(repo.task(followUp.id).attempts.at(-1)))
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), GOOD.trim())
})

test('a late finding on another statement gets a task of its own', () => {
  // Round two is right for zero, wrong for negative numbers (statement 1) and for seven (statement 0).
  const second = 'export function add(a, b) { if (a === 7) return 0; return Math.abs(a) + Math.abs(b) }\n'
  const repo = project({
    implementations: [NO_ZERO, second],
    verdicts: [fail(ZERO), fail(NEGATIVE, SEVEN)],
    verification: { lateFindings: 'defer' },
    tick: { maxAttempts: 2 },
  })
  repo.run(['tick'])
  assert.deepEqual(followUps(repo).map((followUp) => followUp.extraChecks.map((extra) => [extra.id, extra.acceptance])), [[['V1', 1]], [['V1', 0]]])
  assert.deepEqual(repo.journal().filter((event) => event.type === 'task.deferred').map((event) => event.joined ?? false), [false, false])
})

// ---- A hidden check that keeps failing (QUALITY.md Q10) ----------------------------------------

/** Three ways to pass the check and stay wrong for negative numbers, then the same once more. */
const STUCK = [ABS, `${ABS}// second try\n`, `${ABS}// third try\n`, `${ABS}// fourth try\n`]
const disputes = (repo) => repo.json(['escalations']).escalations.filter((entry) => entry.kind === 'verify-disputed')

test('block: a hidden check that candidates keep failing ends before a person, as before', () => {
  const repo = project({ implementations: STUCK, verdicts: [fail(NEGATIVE), PASS] })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'verify-fail', 'verify-fail'])
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'verify-disputed'])
  assert.equal(disputes(repo).length, 1)
  assert.deepEqual(followUps(repo), [])
})

test('defer: the disputed hidden check moves to a follow-up task, and the task goes on without it', () => {
  const repo = project({ implementations: STUCK, verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer' } })
  repo.run(['tick'])

  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'verify-fail', 'verify-fail', 'accepted'])
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.extraChecks, [], 'the check left the task')
  assert.ok(task.flags.includes('deferred'))
  assert.deepEqual(disputes(repo), [], 'nobody was asked')
  assert.match(task.attempts[2].feedback, /That hidden check has been moved to a task of its own and no longer applies here/)
  assert.doesNotMatch(task.attempts[2].feedback, /RATCHET-VIOLATION|probe-negative/)

  const [followUp] = followUps(repo)
  assert.ok(followUp, 'a follow-up task carries the check')
  assert.deepEqual(followUp.deps, ['ADD'])
  assert.deepEqual(followUp.extraChecks.map((extra) => [extra.id, extra.origin, extra.acceptance]), [['V1', 'verifier', 1]])
  assert.match(followUp.finding.key, /^deferred:ADD:[0-9a-f]{12}$/)
  assert.match(followUp.goal, /add\(-1, -1\) returns -2/)
  assert.match(followUp.goal, /RATCHET-VIOLATION: input add\(-1, -1\); expected -2; observed 2/)
  assert.doesNotMatch(followUp.goal, /probe-negative/)
  assert.deepEqual(
    repo.journal().filter((event) => event.type === 'task.deferred').map((event) => [event.taskId, event.followUp, event.acceptance, event.checkId, event.disputed]),
    [['ADD', followUp.id, 1, 'V1', true]],
  )
  const brief = prompts(repo, 'w').filter((entry) => entry.task === 'ADD').at(-1).prompt
  assert.match(brief, /moved to a task of its own/)
})

test('defer: the check a follow-up cannot satisfy is not split again; that task alone waits for a person', () => {
  // Seven implementations that stay wrong for negative numbers: four for the task, three for its follow-up.
  const stuck = Array.from({ length: 7 }, (_, index) => `${ABS}// try ${index + 1}\n`)
  const repo = project({ implementations: stuck, verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer' }, tick: { maxAttempts: 12 } })
  repo.run(['tick'])
  repo.run(['tick'])
  assert.equal(repo.task('ADD').status, 'accepted')
  const all = followUps(repo)
  assert.equal(all.length, 1, 'no follow-up of the follow-up')
  assert.deepEqual([all[0].status, all[0].statusReason], ['blocked', 'verify-disputed'])
  assert.deepEqual(all[0].extraChecks.map((extra) => extra.id), ['V1'], 'the check stays with the follow-up')
  assert.deepEqual(disputes(repo).map((entry) => entry.taskId), [all[0].id])
})

test('defer: within maxDeferred only; where the bound stops the split, the person is asked', () => {
  const repo = project({ implementations: STUCK, verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer', maxDeferred: 0 } })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'verify-disputed'])
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1'])
  assert.deepEqual(followUps(repo), [])
  assert.equal(disputes(repo).length, 1)
})

// ---- A worker that reports a block (QUALITY.md Q10) --------------------------------------------
// What a real worker does with a hidden check it cannot satisfy together with the task's check: it does
// not fail the check at the done gate, it files a blocked report (second trial with real agents).

const BLOCKER = 'ZZ-BLOCKER the hidden check and the check cannot both pass'
/**
 * A worker that passes the check and stays wrong for negative numbers, except on the runs named in `at`,
 * where it files a blocked report: after leaving the files as they are, or (`breaking`) after a change
 * that fails the task's check, so that the done gate never reaches the hidden check.
 */
const reporting = (at, { breaking = false } = {}) => `const n = bump()
if (${js(at)}.includes(n)) {
  ${breaking ? "write('src/add.mjs', 'export function add() { return 0 }\\n')" : ''}
  report({ status: 'blocked', summary: 'stuck', blocker: ${js(BLOCKER)} })
} else write('src/add.mjs', ${js(ABS)} + '// try ' + n + '\\n')`
const blocks = (repo) => repo.escalations().filter((entry) => entry.kind === 'task-blocked')
const evidenceGate = (repo, attempt) => repo.readState('evidence', 'ADD', String(attempt), 'gate.json')

test('block: a worker that reports a block on a task with a hidden check stops it, and the person is told how to remove the check', () => {
  const repo = project({ worker: reporting([2]), verdicts: [fail(NEGATIVE), PASS] })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report'])
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'blocked-report'])
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1'])
  assert.deepEqual(followUps(repo), [])
  const [asked] = blocks(repo)
  assert.equal(blocks(repo).length, 1)
  assert.match(asked.question, /ZZ-BLOCKER/)
  assert.match(asked.recommendation, /carries a hidden check that a reviewer added \(V1\)/)
  assert.match(asked.recommendation, /"ratchet task drop-check ADD V1"/)
  assert.deepEqual(asked.context.checks.map((check) => [check.id, check.statement]), [['V1', ACCEPTANCE[1]]])

  // The person does what the question says: the check goes, the ruling returns the task, the work lands.
  assert.equal(repo.run(['task', 'drop-check', 'ADD', 'V1']).code, 0)
  assert.equal(repo.run(['decide', asked.id, 'The check is wrong.', '--retry']).code, 0)
  repo.run(['tick'])
  assert.equal(repo.task('ADD').status, 'accepted')
})

for (const [how, breaking, line] of [
  ['its candidate fails the hidden check at the gate', false, /RATCHET-VIOLATION: input add\(-1, -1\); expected -2; observed 2/],
  ['its candidate fails the task\'s check first', true, /RATCHET-VIOLATION: input add\(-1, -1\); expected -2; observed 2/],
]) {
  test(`defer: a worker reports a block (${how}): the hidden check moves to a follow-up task, nobody is asked, and the task goes on`, () => {
    // Three attempts: the task's own. Its follow-up is the next tick's work.
    const repo = project({ worker: reporting([2], { breaking }), verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer' }, tick: { maxAttempts: 3 } })
    repo.run(['tick'])

    const task = repo.task('ADD')
    assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report', 'accepted'])
    assert.equal(task.status, 'accepted')
    assert.deepEqual(task.extraChecks, [], 'the check left the task')
    assert.ok(task.flags.includes('deferred'))
    assert.equal(task.verifyRounds, 1, 'the round count is left as it is')
    assert.deepEqual(repo.escalations(), [], 'nobody was asked')
    assert.equal(evidenceGate(repo, 2).step, breaking ? 'check' : 'extra:V1')

    const [followUp] = followUps(repo)
    assert.equal(followUps(repo).length, 1)
    assert.deepEqual(followUp.deps, ['ADD'])
    assert.deepEqual(followUp.extraChecks.map((extra) => [extra.id, extra.origin, extra.acceptance]), [['V1', 'verifier', 1]])
    assert.match(followUp.goal, /add\(-1, -1\) returns -2/)
    assert.match(followUp.goal, line, 'the violation the supervisor reproduced, from the sealed attempt records')
    assert.doesNotMatch(followUp.goal, /probe-negative|ZZ-BLOCKER/)
    assert.deepEqual(
      repo.journal().filter((event) => event.type === 'task.deferred').map((event) => [event.taskId, event.followUp, event.acceptance, event.checkId, event.disputed, event.reported]),
      [['ADD', followUp.id, 1, 'V1', true, true]],
    )

    // Nothing of the report reaches the next worker: one fixed sentence.
    assert.match(task.attempts[1].feedback, /^blocked-report: the previous worker reported that it could not go on while this task carried hidden checks/)
    const brief = prompts(repo, 'w').filter((entry) => entry.task === 'ADD').at(-1).prompt
    assert.match(brief, /Those hidden checks have been moved to tasks of their own and no longer apply here/)
    assert.doesNotMatch(brief, /ZZ-BLOCKER|V1 \(a hidden check/)
  })
}

test('NX-9 defer: a blocked report that names no hidden check is about something else: the check stays, and the person is asked', () => {
  const OTHER = 'ZZ-OTHER the package registry cannot be reached from the sandbox'
  const worker = `const n = bump()\nif (n === 2) report({ status: 'blocked', summary: 'stuck', blocker: ${js(OTHER)} })\nelse write('src/add.mjs', ${js(ABS)} + '// try ' + n + '\\n')`
  const repo = project({ worker, verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer' }, tick: { maxAttempts: 3 } })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report'])
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'blocked-report'])
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1'], 'the hidden check stays with its task')
  assert.deepEqual(followUps(repo), [])
  assert.match(blocks(repo)[0].question, /ZZ-OTHER/)
})

test('NX-9 defer: before verification.deferFromRound a blocked report moves no hidden check; the person is asked', () => {
  const repo = project({ worker: reporting([2]), verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer', deferFromRound: 3, maxRounds: 3 }, tick: { maxAttempts: 3 } })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report'])
  assert.equal(task.status, 'blocked')
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1'], 'a finding of round one is the task\'s own work while findings still hold back')
  assert.deepEqual(followUps(repo), [])
})

test('NX-10 defer: the reviewer reads the rulings in force, and a ruling scoped to the parent reaches its follow-up', () => {
  const repo = project({ implementations: [ABS, NO_ZERO, GOOD], verdicts: [fail(NEGATIVE), fail(ZERO), PASS], verification: { lateFindings: 'defer' }, more: { rulings: { scoped: true } } })
  const RULING = 'An operand of zero is an ordinary operand. ZZ-RULING-BODY'
  const ruled = repo.run(['ruling', 'add', RULING, '--scope', 'task:ADD'])
  assert.equal(ruled.code, 0, ruled.stdout + ruled.stderr)
  repo.run(['tick'])
  const reviews = prompts(repo, 'v').filter((entry) => entry.task === 'ADD')
  assert.ok(reviews.length >= 2, 'both rounds of ADD were reviewed')
  for (const review of reviews) assert.match(review.prompt, /ZZ-RULING-BODY/, 'a ruling in force reaches the reviewer')
  const [followUp] = followUps(repo)
  assert.ok(followUp, 'the round-two finding became a follow-up')
  repo.run(['tick'])
  const brief = prompts(repo, 'w').find((entry) => entry.task === followUp.id)?.prompt ?? ''
  assert.match(brief, /ZZ-RULING-BODY/, 'the ruling scoped to ADD reaches the follow-up of ADD in full')
  assert.ok(prompts(repo, 'v').filter((entry) => entry.task === followUp.id).every((entry) => entry.prompt.includes('ZZ-RULING-BODY')), 'and its reviewer')
})

test('defer: the reviewer of the next candidate finds the split-off defect again: it joins the same follow-up, and the person gets one question', () => {
  // What the second trial with real agents did: block, split, pass, and a late review of the same defect.
  const repo = project({ worker: reporting([2, 4]), verdicts: [fail(NEGATIVE), fail(NEGATIVE_AGAIN)], verification: { lateFindings: 'defer' }, tick: { maxAttempts: 3 } })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report', 'accepted'])
  const [followUp] = followUps(repo)
  assert.equal(followUps(repo).length, 1, 'one task for one defect')
  assert.deepEqual(followUp.extraChecks.map((extra) => [extra.id, extra.acceptance]), [['V1', 1], ['V2', 1]])
  assert.deepEqual(
    repo.journal().filter((event) => event.type === 'task.deferred').map((event) => [event.followUp, event.reported ?? false, event.joined ?? false]),
    [[followUp.id, true, false], [followUp.id, false, true]],
  )
  const verify = repo.journal().filter((event) => event.type === 'verify.result').at(-1)
  assert.deepEqual([verify.decision, verify.followUps, verify.dropped], ['deferred', [followUp.id], 0])

  // The follow-up's worker reports the same block: one escalation, naming both checks.
  repo.run(['tick'])
  const asked = blocks(repo)
  assert.deepEqual(asked.map((entry) => entry.taskId), [followUp.id])
  assert.match(asked[0].recommendation, /carries 2 hidden checks that a reviewer added \(V1, V2\)/)
})

test('defer: the follow-up whose worker reports a block is not split again; that task alone waits for a person, who is told how to remove its check', () => {
  // Run 2 is the task's second attempt, run 4 the follow-up's first.
  const repo = project({ worker: reporting([2, 4]), verdicts: [fail(NEGATIVE), PASS], verification: { lateFindings: 'defer' } })
  repo.run(['tick'])
  repo.run(['tick'])
  assert.equal(repo.task('ADD').status, 'accepted')
  const all = followUps(repo)
  assert.equal(all.length, 1, 'no follow-up of the follow-up')
  assert.deepEqual([all[0].status, all[0].statusReason], ['blocked', 'blocked-report'])
  assert.deepEqual(all[0].extraChecks.map((extra) => extra.id), ['V1'], 'the check stays with the follow-up')
  const asked = blocks(repo)
  assert.deepEqual(asked.map((entry) => entry.taskId), [all[0].id])
  assert.match(asked[0].recommendation, new RegExp(`"ratchet task drop-check ${all[0].id} V1"`))
})

test('defer: a blocked report splits all the hidden checks or none; where maxDeferred stops it, the person is asked as before', () => {
  // Round one adopts two hidden checks; only one follow-up is allowed.
  const worker = `const n = bump()
if (n === 1) write('src/add.mjs', ${js(NO_ZERO.replace('return a + b', 'return Math.abs(a) + Math.abs(b)'))})
else report({ status: 'blocked', summary: 'stuck', blocker: ${js(BLOCKER)} })`
  const bounded = project({ worker, verdicts: [fail(NEGATIVE, ZERO), PASS], verification: { lateFindings: 'defer', maxDeferred: 1 } })
  bounded.run(['tick'])
  const task = bounded.task('ADD')
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'blocked-report'])
  assert.deepEqual(task.extraChecks.map((extra) => extra.id), ['V1', 'V2'], 'both checks stay')
  assert.deepEqual(followUps(bounded), [])
  assert.match(blocks(bounded)[0].recommendation, /carries 2 hidden checks that a reviewer added \(V1, V2\)/)

  // With room for both, both move, each with the violation of its own check. The task's files (kept from
  // its first attempt) pass its check, so the next done gate accepts them whatever the worker reports.
  const roomy = project({ worker, verdicts: [fail(NEGATIVE, ZERO), PASS], verification: { lateFindings: 'defer' } })
  roomy.run(['tick'])
  const moved = followUps(roomy)
  const task2 = roomy.task('ADD')
  assert.deepEqual(task2.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'blocked-report', 'accepted'])
  assert.deepEqual(task2.extraChecks, [])
  assert.deepEqual(moved.map((followUp) => followUp.extraChecks.map((extra) => extra.acceptance)), [[1], [2]])
  assert.match(moved[0].goal, /input add\(-1, -1\)/)
  assert.doesNotMatch(moved[0].goal, /input add\(0, 5\)/)
  assert.match(moved[1].goal, /input add\(0, 5\)/)
  // Each check still has to pass, in a task that can block and be ruled on by itself.
  assert.deepEqual(blocks(roomy).map((entry) => entry.taskId), moved.map((followUp) => followUp.id))
  assert.match(blocks(roomy)[0].recommendation, new RegExp(`"ratchet task drop-check ${moved[0].id} V1"`))
})

test('defer: a blocked report on a task without a hidden check blocks it, as always', () => {
  const repo = project({ worker: reporting([1]), verdicts: [PASS], verification: { lateFindings: 'defer' } })
  repo.run(['tick'])
  const task = repo.task('ADD')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['blocked-report'])
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'blocked-report'])
  assert.equal(blocks(repo).length, 1)
  assert.deepEqual(followUps(repo), [])
})
