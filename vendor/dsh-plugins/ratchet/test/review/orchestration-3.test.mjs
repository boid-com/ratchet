/**
 * Review finding orchestration-3: with `attempts.retryFrom: "previous"`, a worker runner that dies at
 * start-up (abnormal end, no tool call, nothing changed by the run) is charged as a failed attempt.
 *
 * DESIGN.md section 6.3, "Runner faults": "An attempt whose runner could not start, or ended abnormally
 * with no file changes and no tool calls, has outcome `infra` with cause `runner`."
 * Section 6.3, "Infra": `infra` with cause `runner` is not charged; two in a row add hold `infra`.
 *
 * `attempt.prepare` applies the runner-fault rule only when the done gate's result is `no-change`, which
 * the gate measures against the contract base CB. With `retryFrom: "previous"` the worker's directory
 * starts from the previous attempt's candidate, which already differs from CB, so a run that changed
 * nothing still yields `changed` and the old candidate is re-gated: `gate-fail`, a failed attempt.
 *
 * The first test is the control: the same dead runner under `retryFrom: "base"` is `infra` (`runner`).
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify
const BROKEN_ADD = 'export const add = (a, b) => a - b\n'
const WRONG_ADD = 'export const add = (a, b) => a * b\n'
const CHECK = `import { add } from '../src/add.mjs'
const got = add(2, 3)
if (got !== 5) {
  console.log('CHECK-ADD got=' + got)
  process.exit(1)
}
console.log('CHECK-ADD ok')
`

/**
 * Attempt 1: a real (wrong) edit, so the attempt is a gate-fail with a candidate. Later: the runner is dead, for
 * a reason of its own. (A provider's limit or expired login is not the runner's fault: FLOW.md F21 waits that
 * out instead, and `provider-limits.test.mjs` tests it.)
 */
const WORKER = `
if (bump() === 1) {
  write('src/add.mjs', ${js(WRONG_ADD)})
} else {
  fail('error', 'the agent runtime could not start: missing module')
}
`

function setup(retryFrom) {
  const repo = makeRepo({ files: { 'src/add.mjs': BROKEN_ADD, 'test/check-add.mjs': CHECK } })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', WORKER) },
      attempts: { perTier: 2, retryFrom },
      tick: { maxAttempts: 1 },
    },
  })
  const r = repo.run(['task', 'add', '--id', 'A', '--title', 'add', '--goal', 'add(2, 3) is 5', '--check', 'node test/check-add.mjs'])
  assert.equal(r.code, 0, `task add exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  assert.equal(repo.task('A').status, 'ready')
  return repo
}

function tick(repo) {
  const r = repo.run(['tick'])
  assert.equal(r.code, 0, `tick exited ${r.code}\n${r.stdout}\n${r.stderr}`)
}

const holdKinds = (holds) => (holds ?? []).map((h) => (typeof h === 'string' ? h : h.kind))

function describe(repo) {
  const task = repo.task('A')
  const state = repo.readState('state.json')
  return JSON.stringify({
    status: task.status,
    statusReason: task.statusReason,
    tier: task.tier,
    failedInTier: task.failedInTier,
    attempts: task.attempts.map((a) => ({ n: a.n, ended: a.ended, outcome: a.outcome, cause: a.cause })),
    failedAttemptsSinceProgress: state.failedAttemptsSinceProgress,
    consecutiveInfra: state.consecutiveInfra,
    holds: holdKinds(state.holds),
    escalations: repo.escalations().map((e) => `${e.kind}:${e.status}`),
  }, null, 1)
}

test('control: retryFrom "base", a runner that dies at start-up after a gate-fail is infra (runner) and not charged', () => {
  const repo = setup('base')
  tick(repo)
  tick(repo)
  const why = describe(repo)
  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['gate-fail', 'infra'], why)
  assert.equal(task.attempts[1].ended, 'abnormal', why)
  assert.equal(task.attempts[1].cause, 'runner', why)
  assert.equal(task.failedInTier, 1, why)
  assert.equal(task.status, 'ready', why)
  assert.equal(repo.readState('state.json').consecutiveInfra, 1, why)
})

test('retryFrom "previous": a runner that dies at start-up is infra (runner), not a failed attempt, and two in a row hold dispatch', () => {
  const repo = setup('previous')

  tick(repo)
  let why = describe(repo)
  assert.deepEqual(repo.task('A').attempts.map((a) => a.outcome), ['gate-fail'], why)
  assert.equal(repo.task('A').failedInTier, 1, why)

  // Attempt 2 starts from attempt 1's candidate; the runner exits at once with no tool call and no edit.
  tick(repo)
  why = describe(repo)
  let task = repo.task('A')
  const second = task.attempts[1]
  assert.equal(second.ended, 'abnormal', why)
  assert.equal(second.outcome, 'infra', `a runner that changed nothing and made no tool call is a runner fault, whatever the old candidate's gate says\n${why}`)
  assert.equal(second.cause, 'runner', why)
  assert.equal(task.failedInTier, 1, `the runner fault is not charged to the task\n${why}`)
  assert.equal(task.status, 'ready', why)
  assert.equal(repo.readState('state.json').failedAttemptsSinceProgress, 1, why)
  assert.equal(repo.readState('state.json').consecutiveInfra, 1, why)
  assert.equal(repo.escalations().filter((e) => e.kind === 'task-failed').length, 0, `no task-failed escalation for a runner outage\n${why}`)

  // Attempt 3: the runner is still dead. Two runner faults in a row add the infra hold.
  tick(repo)
  why = describe(repo)
  task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => [a.outcome, a.cause]), [['gate-fail', null], ['infra', 'runner'], ['infra', 'runner']], why)
  const state = repo.readState('state.json')
  assert.equal(state.consecutiveInfra, 2, why)
  assert.ok(holdKinds(state.holds).includes('infra'), `the infra hold is set\n${why}`)
  assert.equal(task.status, 'ready', why)
})
