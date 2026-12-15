/**
 * Acceptance tests for docs/DESIGN.md sections 6.3 (one attempt), 8.1 and 8.2 (worker brief and report file),
 * 9.7 (decide) and 6.2 (eligibility and order).
 *
 * Written from the specification alone. Every test builds its own repository, drives ratchet through the
 * CLI with scripted fake agents, and asserts on what the specification makes observable: task records,
 * journal events, evidence files, escalations, state.json, git refs and exit codes.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  agent, cleanup, configure, counter, initProject, makeRepo, notes, prompts, ratchetAsync, waitFor,
} from '../helpers/kit.mjs'

after(() => cleanup())

// ---------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------

const js = JSON.stringify

const BROKEN_ADD = 'export const add = (a, b) => a - b\n'
const WRONG_ADD = 'export const add = (a, b) => a * b\n'
const FIXED_ADD = 'export const add = (a, b) => a + b\n'
const BROKEN_MUL = 'export const mul = (a, b) => a + b\n'
const FIXED_MUL = 'export const mul = (a, b) => a * b\n'

/** A check script: while the function is wrong it prints "CHECK-<NAME> got=<value>" and exits 1. */
const checkScript = (name, want) => `import { ${name} } from '../src/${name}.mjs'
const got = ${name}(2, 3)
if (got !== ${want}) {
  console.log('CHECK-${name.toUpperCase()} got=' + got)
  process.exit(1)
}
console.log('CHECK-${name.toUpperCase()} ok')
`

/** The example library: add and mul are both wrong on main, so both checks fail on the baseline. */
const LIB = {
  'src/add.mjs': BROKEN_ADD,
  'src/mul.mjs': BROKEN_MUL,
  'test/check-add.mjs': checkScript('add', 5),
  'test/check-mul.mjs': checkScript('mul', 6),
  'test/pass.mjs': "console.log('always passes')\n",
}

const CHECK_ADD = 'node test/check-add.mjs'
const CHECK_MUL = 'node test/check-mul.mjs'
/** What the add check prints on the baseline (add(2, 3) is -1) and after the wrong fix (it is 6). */
const FAIL_FIRST_OUTPUT = 'CHECK-ADD got=-1'
const WRONG_FIX_OUTPUT = 'CHECK-ADD got=6'

// Statements for fake agent bodies. A body is top-level module code, so it never uses `return`.
const FIX_ADD = `write('src/add.mjs', ${js(FIXED_ADD)})`
const BREAK_ADD = `write('src/add.mjs', ${js(WRONG_ADD)})`
const FIX_MUL = `write('src/mul.mjs', ${js(FIXED_MUL)})`
/** Keeps the run alive far beyond any limit a test sets, but not for ever if the supervisor dies. */
const LINGER = 'for (let i = 0; i < 480; i++) { await sleep(250) }'
/** Fixes whichever function the map names for the task being worked on. */
const fixByTask = (map) => `
const target = (${js(map)})[TASK_ID]
if (target === 'add') ${FIX_ADD}
if (target === 'mul') ${FIX_MUL}
`

const BLOCKED = {
  status: 'blocked',
  summary: 'SUMMARY-TOKEN cannot continue',
  blocker: 'BLOCKER-TOKEN the rounding rule is unspecified',
  request: 'REQUEST-TOKEN state the rounding rule',
  resumeCondition: 'RESUME-TOKEN once the rule is recorded',
}
const REPORT_TOKENS = ['SUMMARY-TOKEN', 'BLOCKER-TOKEN', 'REQUEST-TOKEN', 'RESUME-TOKEN']
const ESCALATED_TOKENS = ['BLOCKER-TOKEN', 'REQUEST-TOKEN', 'RESUME-TOKEN']
const FILE_BLOCKED = `report(${js(BLOCKED)})`

const LINES_37 = `${Array.from({ length: 37 }, (_, i) => `generated line ${i}`).join('\n')}\n`

/** Every outcome section 6.3 defines. */
const OUTCOMES = [
  'accepted', 'satisfied', 'contract-conflict', 'no-change', 'gate-fail', 'tamper-reject', 'scope-violation',
  'too-large', 'not-improved', 'verify-fail', 'verify-held', 'integration-conflict', 'blocked-report', 'infra',
  'aborted', 'crashed',
]

// ---------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(out[k], v)
  return out
}

/**
 * Build a repository and an initialised project.
 *
 * `workers` maps runner names to fake agent bodies (or to a ready runner definition); their order is the
 * tier ladder, cheapest first. The project protects test/** and starts one attempt per tick, so a test
 * observes the ledger after every attempt. `config` (an object, or a function of the repository) is merged
 * on top.
 */
function start(workers, config = {}, { files = LIB, goal } = {}) {
  const repo = makeRepo({ files })
  const runners = {}
  for (const [name, def] of Object.entries(workers)) {
    runners[name] = typeof def === 'string' ? agent(repo, name, def) : def
  }
  const base = {
    project: { protected: ['test/**'] },
    roles: { worker: Object.keys(workers) },
    runners,
    tick: { maxAttempts: 1 },
  }
  const extra = typeof config === 'function' ? config(repo) : config
  initProject(repo, { ...(goal === undefined ? {} : { goal }), config: deepMerge(base, extra) })
  return repo
}

/** `ratchet task add` for a human task that must be admitted and ready. */
function addTask(repo, id, { check = CHECK_ADD, title = `Task ${id}`, goal = `Goal of task ${id}`, args = [] } = {}) {
  const r = repo.run(['task', 'add', '--id', id, '--title', title, '--goal', goal, '--check', check, ...args])
  assert.equal(r.code, 0, `task add ${id} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  const task = repo.task(id)
  assert.equal(task.status, 'ready', `task ${id} should be admitted and ready (statusReason: ${task.statusReason})`)
  return task
}

/** One `ratchet tick` that must exit with `code`. */
function tick(repo, { code = 0, env = {} } = {}) {
  const r = repo.run(['tick'], { env })
  assert.equal(r.code, code, `tick exited ${r.code} (signal ${r.signal})\n${r.stdout}\n${r.stderr}`)
  return r
}

function ticks(repo, n) {
  for (let i = 0; i < n; i++) tick(repo)
}

/** A CLI command that must succeed. */
function ok(repo, args) {
  const r = repo.run(args)
  assert.equal(r.code, 0, `ratchet ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  return r
}

const events = (repo, type, taskId) =>
  repo.journal().filter((e) => e.type === type && (taskId === undefined || e.taskId === taskId))
const outcomes = (repo, id) => repo.task(id).attempts.map((a) => a.outcome)
const supervisorState = (repo) => repo.readState('state.json')
const openEscalations = (repo, taskId) =>
  repo.escalations().filter((e) => e.status === 'open' && (taskId === undefined || e.taskId === taskId))
const evidence = (repo, id, n, file) => repo.state('evidence', id, String(n), file)
const evidenceJson = (repo, id, n, file) => JSON.parse(readFileSync(evidence(repo, id, n, file), 'utf8'))
const briefs = (repo, name = 'w') => prompts(repo, name).map((p) => p.prompt)
const holdKinds = (holds) => (holds ?? []).map((h) => (typeof h === 'string' ? h : h.kind))
const today = () => new Date().toISOString().slice(0, 10)
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const has = (text, needle, what = 'the brief') =>
  assert.ok(text.includes(needle), `${what} should contain ${js(needle)}`)
const lacks = (text, needle, what = 'the brief') =>
  assert.ok(!text.includes(needle), `${what} should not contain ${js(needle)}`)

/** Hand-edit a file in the state directory as the human would, then re-seal the manifest (section 9.6). */
function writeStateFile(repo, rel, content) {
  const file = repo.state(rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  ok(repo, ['trust'])
}

/** Numbers vary between attempts (attempt numbers, durations); collapse them before comparing briefs. */
const squash = (text) => text.replace(/\d+/g, '#')

function commonPrefixLength(a, b) {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i++
  return i
}

/** What a later brief of a task says after everything it shares with that task's first brief. */
function afterShared(first, later) {
  const a = squash(first)
  const b = squash(later)
  return b.slice(commonPrefixLength(a, b))
}

// ---------------------------------------------------------------------------------------------------------
// Section 3 and 6.3: what a worker run is given
// ---------------------------------------------------------------------------------------------------------

test('3 environment: a worker run is told its role, its task and its attempt number', () => {
  const repo = start({ w: '' }, { attempts: { perTier: 5 } })
  addTask(repo, 'A')
  ticks(repo, 2)
  assert.deepEqual(
    prompts(repo, 'w').map((p) => [p.role, p.task, p.attempt]),
    [['worker', 'A', 1], ['worker', 'A', 2]],
  )
})

test('6.3 step 4: the brief stored in evidence is exactly the prompt the worker received on stdin', () => {
  const repo = start({ w: FIX_ADD })
  addTask(repo, 'A')
  tick(repo)
  const received = briefs(repo)
  assert.equal(received.length, 1)
  assert.ok(received[0].length > 0, 'the worker received a brief')
  assert.equal(readFileSync(evidence(repo, 'A', 1, 'brief.md'), 'utf8'), received[0])
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: outcomes and counting
// ---------------------------------------------------------------------------------------------------------

test('6.3 outcome: every attempt records exactly one outcome, in the ledger, the journal and its evidence', () => {
  const repo = start({
    w: `
const n = bump()
if (n === 2) ${BREAK_ADD}
if (n === 3) ${FIX_ADD}
`,
  }, { attempts: { perTier: 5 } })
  addTask(repo, 'A')
  ticks(repo, 3)

  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => a.n), [1, 2, 3])
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['no-change', 'gate-fail', 'accepted'])
  for (const attempt of task.attempts) {
    assert.ok(OUTCOMES.includes(attempt.outcome), `${attempt.outcome} is an outcome of section 6.3`)
    const started = events(repo, 'attempt.start', 'A').filter((e) => e.attempt === attempt.n)
    assert.equal(started.length, 1, `attempt ${attempt.n} started once`)
    const ended = events(repo, 'attempt.end', 'A').filter((e) => e.attempt === attempt.n)
    assert.equal(ended.length, 1, `attempt ${attempt.n} ended once`)
    assert.equal(ended[0].outcome, attempt.outcome)
    assert.equal(ended[0].ended, attempt.ended)
    assert.equal(ended[0].claimedDone, attempt.claimedDone)
    const stored = evidenceJson(repo, 'A', attempt.n, 'outcome.json')
    assert.equal(stored.n, attempt.n)
    assert.equal(stored.outcome, attempt.outcome)
  }
  assert.equal(task.status, 'accepted')
  assert.equal(task.lease, null)
})

test('6.3 accepted: a normal run whose change passes is accepted, charged nothing and not flagged anomalous-end', () => {
  const repo = start({ w: FIX_ADD })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.equal(task.attempts.length, 1)
  const [attempt] = task.attempts
  assert.equal(attempt.outcome, 'accepted')
  assert.equal(attempt.ended, 'normal')
  assert.equal(attempt.killReason, null)
  assert.equal(attempt.claimedDone, true)
  assert.equal(task.status, 'accepted')
  assert.equal(task.tier, 0)
  assert.equal(task.failedInTier, 0)
  assert.ok(!task.flags.includes('anomalous-end'), 'a run that ended normally is not anomalous')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), FIXED_ADD.trim())
})

test('6.3 tier ladder: failedInTier counts failures, perTier moves the task up a tier, and the last tier ends in failed with a task-failed escalation', () => {
  const repo = start({ w0: BREAK_ADD, w1: BREAK_ADD }, { attempts: { perTier: 2 } })
  addTask(repo, 'A')

  tick(repo)
  let task = repo.task('A')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 0, 1], 'after one failure on tier 0')

  tick(repo)
  task = repo.task('A')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 1, 0], 'perTier failures move it to tier 1')

  tick(repo)
  task = repo.task('A')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 1, 1], 'after one failure on tier 1')
  assert.equal(openEscalations(repo).length, 0, 'no escalation while a tier is left')

  tick(repo)
  task = repo.task('A')
  assert.equal(task.status, 'failed')
  assert.equal(task.tier, 1)
  assert.deepEqual(
    task.attempts.map((a) => [a.n, a.tier, a.runner, a.outcome]),
    [[1, 0, 'w0', 'gate-fail'], [2, 0, 'w0', 'gate-fail'], [3, 1, 'w1', 'gate-fail'], [4, 1, 'w1', 'gate-fail']],
  )
  assert.deepEqual(
    events(repo, 'attempt.start', 'A').map((e) => [e.attempt, e.tier, e.runner]),
    [[1, 0, 'w0'], [2, 0, 'w0'], [3, 1, 'w1'], [4, 1, 'w1']],
  )
  assert.equal(prompts(repo, 'w0').length, 2)
  assert.equal(prompts(repo, 'w1').length, 2)
  assert.ok(events(repo, 'task.status', 'A').some((e) => e.to === 'failed'), 'the move to failed is journaled')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 4)

  const open = openEscalations(repo, 'A')
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'task-failed')
  assert.ok(
    events(repo, 'escalation.open').some((e) => e.id === open[0].id && e.kind === 'task-failed' && e.taskId === 'A'),
    'escalation.open is journaled with id, kind and taskId',
  )

  tick(repo)
  assert.equal(repo.task('A').attempts.length, 4, 'a failed task is not dispatched again')
  assert.equal(repo.task('A').status, 'failed')
})

test('6.3 tier ladder: attempts.perTier sets how many failed attempts one tier gets', () => {
  const repo = start({ w: BREAK_ADD }, { attempts: { perTier: 3 } })
  addTask(repo, 'A')

  ticks(repo, 2)
  let task = repo.task('A')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 0, 2])

  tick(repo)
  task = repo.task('A')
  assert.equal(task.status, 'failed', 'the third failure exhausts the only tier')
  assert.equal(task.attempts.length, 3)
  assert.equal(openEscalations(repo, 'A').filter((e) => e.kind === 'task-failed').length, 1)
})

/**
 * Outcomes that section 6.3 counts as failed attempts, each with a worker that provokes it and the facts
 * section 8.1 says the next brief must carry. `fresh` lists facts that cannot be in the first brief.
 */
const FAILED_OUTCOMES = [
  { outcome: 'no-change', body: '', facts: ['no-change'], fresh: [] },
  { outcome: 'gate-fail', body: BREAK_ADD, facts: [CHECK_ADD, WRONG_FIX_OUTPUT], fresh: [WRONG_FIX_OUTPUT] },
  {
    outcome: 'tamper-reject',
    config: { limits: { onTamper: 'reject' } },
    body: `write('test/check-add.mjs', ${js('process.exit(0)\n')})`,
    facts: ['tamper-reject'],
    fresh: [],
  },
  {
    outcome: 'scope-violation',
    taskArgs: ['--scope', 'src/**'],
    body: `write('docs/outside-scope.md', ${js('notes\n')})`,
    facts: ['docs/outside-scope.md'],
    fresh: ['docs/outside-scope.md'],
  },
  {
    outcome: 'too-large',
    label: 'too-large (a file over maxFileBytes)',
    config: { limits: { maxFileBytes: 2000 } },
    body: "write('src/huge-blob.txt', 'x'.repeat(6000))",
    facts: ['src/huge-blob.txt'],
    fresh: ['src/huge-blob.txt'],
  },
  {
    outcome: 'too-large',
    label: 'too-large (more than maxChangedLines)',
    config: { limits: { maxChangedLines: 10 } },
    body: `write('src/many-lines.txt', ${js(LINES_37)})`,
    facts: [],
    fresh: [],
  },
]

for (const row of FAILED_OUTCOMES) {
  const label = row.label ?? row.outcome

  test(`6.3 counting: ${label} is a failed attempt, adding 1 to failedInTier and to failedAttemptsSinceProgress`, () => {
    const repo = start({ w: row.body }, row.config ?? {})
    addTask(repo, 'A', { args: row.taskArgs ?? [] })
    tick(repo)

    const task = repo.task('A')
    assert.deepEqual(outcomes(repo, 'A'), [row.outcome])
    assert.equal(task.failedInTier, 1)
    assert.equal(task.tier, 0)
    assert.equal(task.status, 'ready', 'a failed attempt below perTier returns the task to ready')
    assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 1)
    assert.equal(events(repo, 'attempt.end', 'A')[0].outcome, row.outcome)
  })

  test(`8.1 feedback: ${label} produces feedback that the next brief carries`, () => {
    const repo = start({ w: `if (bump() === 1) { ${row.body} }` }, row.config ?? {})
    addTask(repo, 'A', { args: row.taskArgs ?? [] })
    ticks(repo, 2)

    const [attempt] = repo.task('A').attempts
    assert.equal(attempt.outcome, row.outcome)
    assert.equal(typeof attempt.feedback, 'string', 'every failed outcome produces feedback')
    assert.ok(attempt.feedback.trim().length > 0, 'the feedback is not empty')

    const [first, second] = briefs(repo)
    assert.ok(second.length > first.length, 'the second brief adds feedback to what the first brief said')
    for (const fact of row.facts) has(second, fact, `the brief after ${label}`)
    for (const fact of row.fresh) lacks(first, fact, 'the first brief')
  })
}

test('6.3 counting: not-improved is a failed attempt', () => {
  const repo = start({ w: FIX_ADD }, {}, { files: { ...LIB, 'bench/score.mjs': "console.log('42')\n" } })
  const file = join(repo.aux, 'import.json')
  writeFileSync(file, JSON.stringify([{
    id: 'M',
    title: 'Raise the score',
    goal: 'Make the benchmark score higher',
    kind: 'improve',
    check: { cmd: CHECK_ADD, timeoutSec: 60 },
    metric: {
      cmd: 'node bench/score.mjs', direction: 'max', minEffect: 0, relative: false,
      minPairs: 5, maxPairs: 6, alpha: 0.05, timeoutSec: 30, heldout: false, files: ['bench/score.mjs'],
    },
  }]))
  const imported = repo.run(['task', 'import', file])
  assert.equal(imported.code, 0, `task import exited ${imported.code}\n${imported.stdout}\n${imported.stderr}`)
  assert.equal(repo.task('M').status, 'ready', `statusReason: ${repo.task('M').statusReason}`)

  tick(repo)
  const task = repo.task('M')
  assert.deepEqual(outcomes(repo, 'M'), ['not-improved'], 'a metric that never moves is not an improvement')
  assert.equal(task.failedInTier, 1)
  assert.equal(task.status, 'ready')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 1)
  assert.equal(typeof task.attempts[0].feedback, 'string', 'every failed outcome produces feedback')
  assert.ok(events(repo, 'metric.result', 'M').some((e) => e.result === 'not-improved'))
})

test('6.3 counting: an accepted attempt sets failedAttemptsSinceProgress back to 0', () => {
  const repo = start({ w: `if (bump() === 1) { ${BREAK_ADD} } else { ${FIX_ADD} }` }, { attempts: { perTier: 3 } })
  addTask(repo, 'A')

  tick(repo)
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 1)

  tick(repo)
  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail', 'accepted'])
  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
})

test('6.3 satisfied: when the check already passes on the contract base no worker runs and nothing is charged', () => {
  const repo = start({ w: `bump()\n${FIX_ADD}` })
  addTask(repo, 'X', { args: ['--priority', '1'] })
  addTask(repo, 'S', { args: ['--priority', '2'] })
  ticks(repo, 2)

  const fixed = repo.task('X')
  assert.equal(fixed.status, 'accepted')
  const task = repo.task('S')
  assert.equal(task.status, 'satisfied')
  assert.deepEqual(outcomes(repo, 'S'), ['satisfied'])
  assert.equal(task.attempts[0].ended, null, 'no worker ran')
  assert.equal(task.failedInTier, 0)
  assert.equal(counter(repo, 'w'), 1, 'the worker ran for X only')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
  assert.equal(repo.rev('ratchet/integration'), fixed.accepted.commit, 'a satisfied task changes nothing')
})

test('6.3 counting: a crashed attempt returns the task to ready and is not charged', () => {
  const repo = start({ w: BREAK_ADD }, { attempts: { perTier: 2 } })
  addTask(repo, 'A')

  const crashed = repo.run(['tick'], { env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease' } })
  assert.equal(crashed.signal, 'SIGKILL', `the fault point kills the supervisor (exit ${crashed.code})\n${crashed.stderr}`)

  tick(repo)
  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['crashed', 'gate-fail'])
  assert.ok(events(repo, 'recover.crash', 'A').some((e) => e.attempt === 1), 'recover.crash names the task and attempt')
  assert.equal(task.failedInTier, 1, 'only the gate-fail was charged')
  assert.equal(task.status, 'ready')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 1)
})

test('6.3 counting: an attempt aborted by a signal returns the task to ready and is not charged', async () => {
  const repo = start({ w: LINGER })
  addTask(repo, 'A')

  const { child, done } = ratchetAsync(repo, ['tick'])
  let result
  try {
    await waitFor(() => prompts(repo, 'w').length >= 1, { timeoutMs: 45_000 })
    child.kill('SIGTERM')
    result = await done
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  assert.equal(result.code, 5, `an interrupted tick exits 5\n${result.stderr}`)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['aborted'])
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 0)
  assert.equal(task.lease, null)
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
  assert.equal(events(repo, 'attempt.end', 'A')[0].outcome, 'aborted')
})

// A verifier that always answers with one counterexample the supervisor can reproduce.
const ACCEPTANCE = 'add(2, 3) returns 5'
const VIOLATION = 'RATCHET-VIOLATION: input add(0, 0); expected 1; observed 0'
const PROBE_FILE = `// PROBE-FILE-TOKEN\nconsole.log(${js(VIOLATION)})\nprocess.exit(1)\n`
const VERIFIER_FAILS = `
out('verdict', {
  verdict: 'fail',
  counterexamples: [{
    title: 'VERIFIER-TITLE-TOKEN zero case',
    acceptance: 0,
    cmd: 'node probe-zq.mjs',
    timeoutSec: 30,
    files: { 'probe-zq.mjs': ${js(PROBE_FILE)} },
  }],
  ambiguities: ['AMBIGUITY-TOKEN is zero in range'],
})
`

/** One attempt that passes the done gate and is then refused by the verifier (outcome verify-fail). */
function verifyFailScenario() {
  const repo = start(
    {
      w: `
if (bump() === 1) {
  ${FIX_ADD}
} else {
  report({ status: 'blocked', summary: 'cannot satisfy the new check', blocker: 'the added check cannot pass' })
}
`,
    },
    (r) => ({
      roles: { verifier: 'v' },
      runners: { v: agent(r, 'v', VERIFIER_FAILS) },
      verification: { mode: 'required' },
    }),
  )
  addTask(repo, 'A', { args: ['--accept', ACCEPTANCE] })
  tick(repo)
  assert.deepEqual(outcomes(repo, 'A'), ['verify-fail'])
  return repo
}

test('6.3 counting: verify-fail adds 1 to verifyRounds and is not charged to the tier', () => {
  const repo = verifyFailScenario()
  const task = repo.task('A')
  assert.equal(task.verifyRounds, 1)
  assert.equal(task.failedInTier, 0)
  assert.equal(task.tier, 0)
  assert.equal(task.status, 'ready')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: the blocked report
// ---------------------------------------------------------------------------------------------------------

test('6.3 blocked report: a valid report with no changes is blocked-report, not no-change, and is not a failed attempt', () => {
  const repo = start({ w: FILE_BLOCKED })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.outcome, 'blocked-report')
  assert.equal(attempt.ended, 'normal')
  assert.equal(attempt.claimedDone, false, 'a valid blocked report is not a claim of completion')
  assert.equal(task.failedInTier, 0)
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
  assert.equal(evidenceJson(repo, 'A', 1, 'gate.json').result, 'no-change', 'the gate itself saw no change')
})

test('6.3 blocked report: a valid report with a change that fails the check is blocked-report, not gate-fail', () => {
  const repo = start({ w: `${BREAK_ADD}\n${FILE_BLOCKED}` })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['blocked-report'])
  assert.equal(task.failedInTier, 0)
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
})

test('6.3 blocked report: when the done gate passes anyway the attempt is accepted', () => {
  const repo = start({ w: `${FIX_ADD}\n${FILE_BLOCKED}` })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['accepted'])
  assert.equal(task.status, 'accepted')
  assert.equal(task.attempts[0].claimedDone, false)
  assert.equal(openEscalations(repo).length, 0)
})

const NOT_BLOCKED_REPORTS = [
  ['an empty blocker', { status: 'blocked', summary: 'stuck', blocker: '' }],
  ['no blocker', { status: 'blocked', summary: 'stuck', request: 'please advise' }],
  ['status done', { status: 'done', summary: 'finished', blocker: 'reads like a blocker, but the status is done' }],
]

for (const [label, payload] of NOT_BLOCKED_REPORTS) {
  test(`6.3 blocked report: a report with ${label} is not a valid blocked report, so no changes is an ordinary no-change`, () => {
    const repo = start({ w: `report(${js(payload)})` })
    addTask(repo, 'A')
    tick(repo)

    const task = repo.task('A')
    assert.deepEqual(outcomes(repo, 'A'), ['no-change'])
    assert.equal(task.attempts[0].claimedDone, true)
    assert.equal(task.failedInTier, 1)
    assert.equal(task.status, 'ready')
    assert.equal(openEscalations(repo).length, 0)
  })
}

test('6.3 blocked report: a report that does not parse is saved as report.invalid.json and otherwise ignored', () => {
  const repo = start({
    w: `
fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true })
fs.writeFileSync(REPORT_FILE, '{ "status": "blocked", "blocker": ')
`,
  })
  addTask(repo, 'A')
  tick(repo)

  assert.deepEqual(outcomes(repo, 'A'), ['no-change'])
  assert.equal(repo.task('A').failedInTier, 1)
  assert.ok(existsSync(evidence(repo, 'A', 1, 'report.invalid.json')), 'the invalid report is kept as evidence')
  assert.ok(!existsSync(evidence(repo, 'A', 1, 'report.json')), 'it is not stored as a valid report')
  assert.equal(openEscalations(repo).length, 0)
})

test('6.3 blocked report: a valid report is copied into the evidence of its attempt as report.json', () => {
  const repo = start({ w: FILE_BLOCKED })
  addTask(repo, 'A')
  tick(repo)

  const saved = evidenceJson(repo, 'A', 1, 'report.json')
  assert.equal(saved.status, 'blocked')
  assert.equal(saved.blocker, BLOCKED.blocker)
  assert.equal(saved.request, BLOCKED.request)
  assert.equal(saved.resumeCondition, BLOCKED.resumeCondition)
  assert.ok(!existsSync(evidence(repo, 'A', 1, 'report.invalid.json')))
})

test('6.3 blocked report: with blockedEscalatesTierFirst and a higher tier, the task moves up one tier without an escalation', () => {
  const repo = start({ w0: FILE_BLOCKED, w1: FIX_ADD }, { attempts: { blockedEscalatesTierFirst: true } })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['blocked-report'])
  assert.equal(task.status, 'ready')
  assert.equal(task.tier, 1)
  assert.equal(task.blockedBumped, true)
  assert.equal(task.failedInTier, 0)
  assert.equal(repo.escalations().length, 0)
})

test('6.3 blocked report: after the tier bump the next worker does not see the report', () => {
  const repo = start({ w0: `say('TRANSCRIPT-TOKEN thinking aloud')\n${FILE_BLOCKED}`, w1: FIX_ADD })
  addTask(repo, 'A')
  ticks(repo, 2)

  const seen = prompts(repo, 'w1')
  assert.equal(seen.length, 1, 'the second attempt ran on the next tier')
  assert.equal(seen[0].attempt, 2)
  for (const token of [...REPORT_TOKENS, 'TRANSCRIPT-TOKEN']) lacks(seen[0].prompt, token, 'the brief of the next tier')
  for (const token of REPORT_TOKENS) lacks(readFileSync(evidence(repo, 'A', 2, 'brief.md'), 'utf8'), token, 'brief.md')
  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => [a.tier, a.runner, a.outcome]), [[0, 'w0', 'blocked-report'], [1, 'w1', 'accepted']])
})

test('6.3 blocked report: the tier bump happens once; a second report blocks the task even though a higher tier exists', () => {
  const second = {
    status: 'blocked',
    summary: 'still stuck',
    blocker: 'SECOND-BLOCKER the rule is still unspecified',
    request: 'SECOND-REQUEST decide the rule',
    resumeCondition: 'SECOND-RESUME after the decision',
  }
  const repo = start({ w0: FILE_BLOCKED, w1: `report(${js(second)})`, w2: FIX_ADD })
  addTask(repo, 'A')
  ticks(repo, 2)

  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => [a.tier, a.runner, a.outcome]), [[0, 'w0', 'blocked-report'], [1, 'w1', 'blocked-report']])
  assert.equal(task.status, 'blocked')
  assert.equal(task.tier, 1, 'no second bump')
  assert.equal(task.blockedBumped, true)
  assert.equal(task.failedInTier, 0)
  assert.equal(prompts(repo, 'w2').length, 0, 'the third tier never ran')

  const open = openEscalations(repo, 'A')
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'task-blocked')
  const text = js(open[0])
  for (const token of ['SECOND-BLOCKER', 'SECOND-REQUEST', 'SECOND-RESUME']) has(text, token, 'the escalation')

  tick(repo)
  assert.equal(repo.task('A').attempts.length, 2, 'a blocked task is not dispatched')
})

test('6.3 blocked report: without blockedEscalatesTierFirst the task is blocked at once, with a task-blocked escalation', () => {
  const repo = start({ w0: FILE_BLOCKED, w1: FIX_ADD }, { attempts: { blockedEscalatesTierFirst: false } })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.equal(task.status, 'blocked')
  assert.equal(task.tier, 0)
  assert.equal(task.blockedBumped, false)
  assert.equal(prompts(repo, 'w1').length, 0)
  const open = openEscalations(repo, 'A')
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'task-blocked')
  for (const token of ESCALATED_TOKENS) has(js(open[0]), token, 'the escalation')
})

test('6.3 blocked report: with no higher tier the task is blocked and the escalation carries blocker, request and resumeCondition', () => {
  const repo = start({ w: FILE_BLOCKED })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.equal(task.status, 'blocked')
  assert.equal(task.tier, 0)
  assert.equal(task.failedInTier, 0)

  const open = openEscalations(repo)
  assert.equal(open.length, 1)
  const [escalation] = open
  assert.equal(escalation.kind, 'task-blocked')
  assert.equal(escalation.taskId, 'A')
  assert.equal(escalation.status, 'open')
  has(js(escalation), BLOCKED.blocker, 'the escalation')
  has(js(escalation), BLOCKED.request, 'the escalation')
  has(js(escalation), BLOCKED.resumeCondition, 'the escalation')
  assert.ok(
    events(repo, 'escalation.open').some((e) => e.id === escalation.id && e.kind === 'task-blocked' && e.taskId === 'A'),
    'escalation.open is journaled with id, kind and taskId',
  )
  const status = repo.status()
  assert.ok(status.escalations.includes(escalation.id), 'status lists the open escalation')
  assert.ok((status.tasks.blocked ?? []).includes('A'), 'status lists the task as blocked')
})

test('8.2 report: status "done" has no effect on the gate', () => {
  const repo = start({
    w: `${BREAK_ADD}\nreport({ status: 'done', summary: 'all checks pass', verification: [${js(CHECK_ADD)}] })`,
  })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail'])
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 1)
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), BROKEN_ADD.trim(), 'nothing was integrated')
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: runner faults and the infra hold
// ---------------------------------------------------------------------------------------------------------

/** A command runner whose binary does not exist. */
const CANNOT_START = { preset: 'command', format: 'dsh-json', argv: ['/nonexistent-ratchet-test/no-such-agent'] }

test('6.3 runner faults: a runner that cannot start gives infra with cause runner and is not charged', () => {
  const repo = start({ w: CANNOT_START })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  assert.equal(task.attempts.length, 1)
  assert.equal(task.attempts[0].outcome, 'infra')
  assert.equal(task.attempts[0].cause, 'runner')
  assert.equal(task.attempts[0].claimedDone, false)
  assert.equal(task.failedInTier, 0)
  assert.equal(task.tier, 0)
  assert.equal(task.status, 'ready')
  const state = supervisorState(repo)
  assert.equal(state.failedAttemptsSinceProgress, 0)
  assert.equal(state.consecutiveInfra, 1)
})

test('6.3 runner faults: an abnormal end with no changes and no tool calls gives infra with cause runner and is not charged', () => {
  const repo = start({ w: "fail('error', 'provider unavailable')" })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.ended, 'abnormal')
  assert.equal(attempt.outcome, 'infra')
  assert.equal(attempt.cause, 'runner')
  assert.equal(attempt.claimedDone, false)
  assert.equal(task.failedInTier, 0)
  assert.equal(task.status, 'ready')
  assert.equal(supervisorState(repo).failedAttemptsSinceProgress, 0)
  assert.equal(supervisorState(repo).consecutiveInfra, 1)
})

test('6.3 runner faults: an abnormal end after tool calls is not a runner fault; the gate decides (no-change)', () => {
  const repo = start({ w: "tool('read', { file_path: 'src/add.mjs' })\nfail('error', 'gave up')" })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.ended, 'abnormal')
  assert.equal(attempt.outcome, 'no-change')
  assert.equal(attempt.claimedDone, false, 'a run that did not end normally is never a claim of completion')
  assert.equal(task.failedInTier, 1)
  assert.equal(supervisorState(repo).consecutiveInfra, 0)
})

test('3 runner result: an abnormal end with a change that passes the gate is still accepted', () => {
  const repo = start({ w: `${FIX_ADD}\nfail('error', 'crashed after the edit')` })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.ended, 'abnormal')
  assert.equal(attempt.claimedDone, false)
  assert.equal(attempt.outcome, 'accepted', 'the gates decide, not how the run ended')
  assert.equal(task.status, 'accepted')
})

test('6.3 infra: two consecutive runner faults add the infra hold with one escalation and stop dispatch', () => {
  const repo = start({ w: CANNOT_START })
  addTask(repo, 'A')

  tick(repo)
  let state = supervisorState(repo)
  assert.equal(state.consecutiveInfra, 1)
  assert.ok(!holdKinds(state.holds).includes('infra'), 'one runner fault does not hold dispatch')
  assert.equal(openEscalations(repo).length, 0)

  tick(repo)
  state = supervisorState(repo)
  assert.deepEqual(outcomes(repo, 'A'), ['infra', 'infra'])
  assert.equal(state.consecutiveInfra, 2)
  assert.ok(holdKinds(state.holds).includes('infra'), 'state.json records the infra hold')
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'infra'), 'the hold is journaled')
  assert.equal(openEscalations(repo).filter((e) => e.kind === 'infra').length, 1)
  assert.ok(holdKinds(repo.status().holds).includes('infra'), 'status reports the hold')

  tick(repo)
  const task = repo.task('A')
  assert.equal(task.attempts.length, 2, 'no attempt starts while the hold is active')
  assert.equal(task.failedInTier, 0)
  assert.equal(task.status, 'ready')
  assert.equal(repo.escalations().filter((e) => e.kind === 'infra').length, 1, 'still one escalation')
})

test('6.3 infra: any other outcome resets consecutiveInfra, so no hold is added', () => {
  const repo = start({ w: `if (bump() === 1) { fail('error', 'provider unavailable') }\n${FIX_ADD}` })
  addTask(repo, 'A')

  tick(repo)
  assert.equal(supervisorState(repo).consecutiveInfra, 1)

  tick(repo)
  const state = supervisorState(repo)
  assert.deepEqual(outcomes(repo, 'A'), ['infra', 'accepted'])
  assert.equal(state.consecutiveInfra, 0)
  assert.ok(!holdKinds(state.holds).includes('infra'))
  assert.equal(repo.escalations().filter((e) => e.kind === 'infra').length, 0)
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: killed runs
// ---------------------------------------------------------------------------------------------------------

test('6.3 killed run: when a killed run still passes the gate the task is accepted with the flag anomalous-end', () => {
  const repo = start({ w: `${FIX_ADD}\n${LINGER}` }, { limits: { attemptSeconds: 4 } })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.ended, 'killed')
  assert.equal(attempt.killReason, 'timeout')
  assert.equal(attempt.claimedDone, false)
  assert.equal(attempt.outcome, 'accepted', 'the gate decides the outcome of a killed run')
  assert.equal(task.status, 'accepted')
  assert.ok(task.flags.includes('anomalous-end'), `flags: ${js(task.flags)}`)
  assert.ok(
    events(repo, 'attempt.kill', 'A').some((e) => e.attempt === 1 && e.reason === 'timeout'),
    'the kill is journaled with its reason',
  )
})

test('6.3 killed run: a killed run that fails the gate is a gate-fail with the kill recorded, and no anomalous-end flag', () => {
  const repo = start({ w: `${BREAK_ADD}\n${LINGER}` }, { limits: { attemptSeconds: 4 } })
  addTask(repo, 'A')
  tick(repo)

  const task = repo.task('A')
  const [attempt] = task.attempts
  assert.equal(attempt.ended, 'killed')
  assert.equal(attempt.killReason, 'timeout')
  assert.equal(attempt.outcome, 'gate-fail')
  assert.equal(task.failedInTier, 1)
  assert.equal(task.status, 'ready')
  assert.ok(!task.flags.includes('anomalous-end'))
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: attempts.retryFrom
// ---------------------------------------------------------------------------------------------------------

const MARKER_TEXT = 'left behind by attempt 1\n'
/** First call: leave a marker file and a wrong fix. Later calls: record what is in the directory, then fix. */
const RETRY_PROBE = `
const n = bump()
note('seen', JSON.stringify({ n, marker: fs.existsSync('src/marker.txt'), add: fs.readFileSync('src/add.mjs', 'utf8') }))
if (n === 1) {
  write('src/marker.txt', ${js(MARKER_TEXT)})
  ${BREAK_ADD}
} else {
  ${FIX_ADD}
}
`
const seenBy = (repo, name = 'w') => notes(repo, name, 'seen').map((line) => JSON.parse(line))

test('6.3 retryFrom "base" (the default): a later attempt starts from the contract base, without the previous changes', () => {
  const repo = start({ w: RETRY_PROBE })
  addTask(repo, 'A')
  ticks(repo, 2)

  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail', 'accepted'])
  assert.deepEqual(seenBy(repo)[1], { n: 2, marker: false, add: BROKEN_ADD })
  assert.equal(repo.show('ratchet/integration', 'src/marker.txt'), null, 'the discarded file was never integrated')
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), FIXED_ADD.trim())
})

test('6.3 retryFrom "previous": a later attempt starts from the previous attempt\'s candidate', () => {
  const repo = start({ w: RETRY_PROBE }, { attempts: { retryFrom: 'previous' } })
  addTask(repo, 'A')
  ticks(repo, 2)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail', 'accepted'])
  assert.deepEqual(seenBy(repo)[1], { n: 2, marker: true, add: WRONG_ADD })
  assert.equal(task.attempts[1].base, task.attempts[0].base, 'integration did not move between the attempts')
  assert.equal(repo.show('ratchet/integration', 'src/marker.txt'), MARKER_TEXT.trim(), 'the carried-over file is part of the change')
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), FIXED_ADD.trim())
})

// RR-11: this pinned the gap it names. Until then a moved tip meant "a fresh copy of the new tip, without the old
// candidate"; on a running project that rebuilt a nearly finished task from nothing, twice (1 Dec, T0300).
test('6.3 retryFrom "previous": when integration has moved, the attempt starts from the previous change applied onto the new tip', () => {
  const repo = start({
    w: `
if (TASK_ID === 'Z') {
  ${FIX_MUL}
} else {
  const n = bump()
  note('seen', JSON.stringify({ n, marker: fs.existsSync('src/marker.txt'), mul: fs.readFileSync('src/mul.mjs', 'utf8') }))
  if (n === 1) {
    write('src/marker.txt', ${js(MARKER_TEXT)})
    ${BREAK_ADD}
  } else {
    ${FIX_ADD}
  }
}
`,
  }, { attempts: { retryFrom: 'previous' } })
  addTask(repo, 'A')
  tick(repo)
  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail'])

  addTask(repo, 'Z', { check: CHECK_MUL, args: ['--priority', '1'] })
  tick(repo)
  const moved = repo.task('Z')
  assert.equal(moved.status, 'accepted', 'the higher-priority task moved integration')

  tick(repo)
  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail', 'accepted'])
  assert.notEqual(task.attempts[1].base, task.attempts[0].base)
  assert.equal(task.attempts[1].base, moved.accepted.commit, 'the second attempt is based on the new integration tip')
  assert.deepEqual(seenBy(repo)[1], { n: 2, marker: true, mul: FIXED_MUL }, "the new tip, with the old candidate's change on top of it")
  assert.deepEqual(task.attempts[1].start, { from: 'previous', attempt: 1, replayed: true })
  assert.equal(repo.show('ratchet/integration', 'src/marker.txt'), MARKER_TEXT.trim(), 'the carried-over file is part of the change')
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.3: task retry and decide --retry
// ---------------------------------------------------------------------------------------------------------

/**
 * A task left blocked on tier 1 with failedInTier 1 and blockedBumped true:
 * attempt 1 (tier 0) files a blocked report and is bumped; attempt 2 (tier 1) fails the gate;
 * attempt 3 (tier 1) files a second blocked report.
 */
function bumpedThenBlocked() {
  const repo = start({
    w0: FILE_BLOCKED,
    w1: `
const n = bump()
if (n === 1) ${BREAK_ADD}
if (n === 2) ${FILE_BLOCKED}
if (n >= 3) ${FIX_ADD}
`,
  }, { attempts: { perTier: 3 } })
  addTask(repo, 'A')
  ticks(repo, 3)

  const task = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['blocked-report', 'gate-fail', 'blocked-report'])
  assert.deepEqual(
    [task.status, task.tier, task.failedInTier, task.blockedBumped],
    ['blocked', 1, 1, true],
    'the scenario leaves counters to reset',
  )
  return repo
}

function assertCountersReset(before, task) {
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 0)
  assert.equal(task.verifyRounds, 0)
  assert.equal(task.rebaseRetries, 0)
  assert.equal(task.blockedBumped, false)
  assert.equal(task.tier, before.tier, 'the tier is left unchanged')
  assert.deepEqual(task.attempts, before.attempts, 'the attempts are left unchanged')
}

test('6.3 task retry: resets failedInTier and blockedBumped, and leaves tier and attempts unchanged', () => {
  const repo = bumpedThenBlocked()
  const before = repo.task('A')
  ok(repo, ['task', 'retry', 'A'])
  assertCountersReset(before, repo.task('A'))
})

test('6.3 decide --retry: resets failedInTier and blockedBumped, and leaves tier and attempts unchanged', () => {
  const repo = bumpedThenBlocked()
  const before = repo.task('A')
  const [escalation] = openEscalations(repo, 'A')
  assert.ok(escalation, 'the blocked task has an open escalation')
  ok(repo, ['decide', escalation.id, 'Round half up.', '--retry'])
  assertCountersReset(before, repo.task('A'))
})

test('6.3 task retry: a failed task returns to ready on the tier it reached, with a fresh failedInTier', () => {
  const repo = start({ w0: BREAK_ADD, w1: BREAK_ADD }, { attempts: { perTier: 2 } })
  addTask(repo, 'A')
  ticks(repo, 4)
  const before = repo.task('A')
  assert.equal(before.status, 'failed')
  assert.equal(before.tier, 1)

  ok(repo, ['task', 'retry', 'A'])
  assertCountersReset(before, repo.task('A'))

  tick(repo)
  const task = repo.task('A')
  assert.equal(task.attempts.length, 5)
  assert.deepEqual([task.attempts[4].tier, task.attempts[4].runner], [1, 'w1'], 'the retry runs on the same tier')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 1, 1], 'one failure after the reset does not exhaust the tier')
})

test('6.3 task retry: sets verifyRounds back to 0', () => {
  const repo = verifyFailScenario()
  tick(repo)
  const before = repo.task('A')
  assert.deepEqual(outcomes(repo, 'A'), ['verify-fail', 'blocked-report'])
  assert.equal(before.status, 'blocked')
  assert.equal(before.verifyRounds, 1)

  ok(repo, ['task', 'retry', 'A'])
  assertCountersReset(before, repo.task('A'))
})

test('11 task retry: refused with exit 3 for a task that is neither failed nor blocked', () => {
  const repo = start({ w: FIX_ADD })
  addTask(repo, 'A')
  tick(repo)
  const before = repo.task('A')
  assert.equal(before.status, 'accepted')

  const r = repo.run(['task', 'retry', 'A'])
  assert.equal(r.code, 3)
  assert.deepEqual(repo.task('A'), before, 'a refused command changes no file')
})

// ---------------------------------------------------------------------------------------------------------
// Section 8.1: what the brief contains
// ---------------------------------------------------------------------------------------------------------

const LONG_GOAL = `# Goal

GOAL-HEAD-TOKEN Make the arithmetic library correct.

## Details

${Array.from({ length: 30 }, (_, i) => `- Requirement ${i + 1}: every exported function returns the mathematically correct result.`).join('\n')}

## Constraints

- Do not change test files. GOAL-TAIL-TOKEN
`

const LONG_DECISIONS = `# Decisions

DECISIONS-HEAD-TOKEN

${Array.from({ length: 50 }, (_, i) => `- Ruling ${i + 1}: integer arithmetic only, no floating point shortcuts anywhere.`).join('\n')}

DECISIONS-TAIL-TOKEN
`

test('8.1 brief: GOAL.md is included whole', () => {
  assert.ok(LONG_GOAL.length > 2000 && LONG_GOAL.length < 4000, 'the fixture is long but within brief.goalMaxChars')
  const repo = start({ w: FIX_ADD }, {}, { goal: LONG_GOAL })
  addTask(repo, 'A')
  tick(repo)

  const [brief] = briefs(repo)
  has(brief, 'GOAL-HEAD-TOKEN')
  has(brief, 'GOAL-TAIL-TOKEN')
  has(brief, LONG_GOAL.trim())
})

test('8.1 brief: DECISIONS.md is included whole', () => {
  assert.ok(LONG_DECISIONS.length > 3000 && LONG_DECISIONS.length < 6000, 'the fixture is long but within brief.decisionsMaxChars')
  const repo = start({ w: FIX_ADD })
  writeStateFile(repo, 'DECISIONS.md', LONG_DECISIONS)
  addTask(repo, 'A')
  tick(repo)

  const [brief] = briefs(repo)
  has(brief, 'DECISIONS-HEAD-TOKEN')
  has(brief, 'DECISIONS-TAIL-TOKEN')
  has(brief, LONG_DECISIONS.trim())
})

test('8.1 brief: the task section gives the id, title, goal, acceptance statements, check command, protected globs and scope globs', () => {
  const repo = start({ w: FIX_ADD })
  addTask(repo, 'fix-add-xq7', {
    title: 'TITLE-TOKEN make add return sums',
    goal: 'TASK-GOAL-TOKEN add(a, b) must return a plus b',
    args: [
      '--accept', 'ACCEPT-ONE add(2, 3) returns 5',
      '--accept', 'ACCEPT-TWO add(0, 0) returns 0',
      '--protect', 'fixtures-zq/**',
      '--scope', 'src/**',
      '--scope', 'docs-zq/**',
    ],
  })
  tick(repo)

  const [brief] = briefs(repo)
  for (const fact of [
    'fix-add-xq7', 'TITLE-TOKEN make add return sums', 'TASK-GOAL-TOKEN add(a, b) must return a plus b',
    'ACCEPT-ONE add(2, 3) returns 5', 'ACCEPT-TWO add(0, 0) returns 0', CHECK_ADD,
    'fixtures-zq/**', 'src/**', 'docs-zq/**',
  ]) has(brief, fact)
})

test('8.1 brief: includes the tail of the fail-first output', () => {
  const repo = start({ w: FIX_ADD })
  addTask(repo, 'A')
  tick(repo)
  has(briefs(repo)[0], FAIL_FIRST_OUTPUT)
})

test('8.1 brief: names the contract file paths, and the worker starts from a contract base that holds them', () => {
  const checkSub = `import { readFileSync } from 'node:fs'
const cases = JSON.parse(readFileSync(new URL('./sub.cases.json', import.meta.url), 'utf8'))
const { sub } = await import('../../src/sub.mjs')
for (const [a, b, want] of cases) {
  if (sub(a, b) !== want) {
    console.log('CHECK-SUB wrong for ' + a + ' - ' + b)
    process.exit(1)
  }
}
`
  const repo = start({
    w: `
note('contract', JSON.stringify(['test/contract/sub.check.mjs', 'test/contract/sub.cases.json'].map((f) => fs.existsSync(f))))
write('src/sub.mjs', ${js('export const sub = (a, b) => a - b\n')})
`,
  })
  repo.git('checkout', '-q', '-b', 'contract-sub')
  repo.write('test/contract/sub.check.mjs', checkSub)
  repo.write('test/contract/sub.cases.json', '[[5, 3, 2], [1, 1, 0]]\n')
  const contractRef = repo.commit('contract for sub')
  repo.git('checkout', '-q', repo.main)

  const added = addTask(repo, 'S', { check: 'node test/contract/sub.check.mjs', args: ['--contract-ref', contractRef] })
  assert.deepEqual([...added.contract.files].sort(), ['test/contract/sub.cases.json', 'test/contract/sub.check.mjs'])
  tick(repo)

  const [brief] = briefs(repo)
  has(brief, 'test/contract/sub.check.mjs')
  has(brief, 'test/contract/sub.cases.json')
  assert.deepEqual(JSON.parse(notes(repo, 'w', 'contract')[0]), [true, true], 'the contract files are in the worker directory')

  const task = repo.task('S')
  const [attempt] = task.attempts
  assert.equal(attempt.outcome, 'accepted')
  assert.notEqual(attempt.contractBase, attempt.base, 'the contract base is a commit of its own')
  assert.equal(repo.git('rev-parse', `${attempt.contractBase}^`), attempt.base, 'the contract base has the integration tip as parent')
  assert.equal(repo.show(attempt.contractBase, 'test/contract/sub.cases.json'), '[[5, 3, 2], [1, 1, 0]]')
})

test('8.1 brief: gives the setup and regression commands with the sentence "the regression command must also pass"', () => {
  const repo = start(
    { w: FIX_ADD },
    { project: { setup: { cmd: 'node tools/prepare-zq.mjs' }, regression: { cmd: 'node test/regress-zq.mjs' } } },
    { files: { ...LIB, 'tools/prepare-zq.mjs': "console.log('prepared')\n", 'test/regress-zq.mjs': "console.log('regression ok')\n" } },
  )
  addTask(repo, 'A')
  tick(repo)

  const [brief] = briefs(repo)
  has(brief, 'node tools/prepare-zq.mjs')
  has(brief, 'node test/regress-zq.mjs')
  assert.match(brief, /the regression command must also pass/i)
})

test('8.1 brief: LESSONS.md contributes its first 2,000 characters and nothing after them', () => {
  const lessons = `LESSON-HEAD-TOKEN ${'abcdefghij'.repeat(300)} LESSON-TAIL-TOKEN\n`
  const repo = start({ w: FIX_ADD })
  writeStateFile(repo, 'LESSONS.md', lessons)
  addTask(repo, 'A')
  tick(repo)

  const [brief] = briefs(repo)
  has(brief, 'LESSON-HEAD-TOKEN')
  has(brief, lessons.slice(0, 2000))
  lacks(brief, lessons.slice(0, 2001))
  lacks(brief, 'LESSON-TAIL-TOKEN')
})

test('8.1 brief: sections come in the fixed order goal, decisions, task, feedback, lessons', () => {
  const goal = '# Goal\n\nGOAL-ORDER-TOKEN Make the arithmetic library correct and keep its tests untouched.\n'
  const repo = start({ w: `if (bump() === 1) { ${BREAK_ADD} }` }, {}, { goal })
  writeStateFile(repo, 'DECISIONS.md', '# Decisions\n\n- DECISIONS-ORDER-TOKEN integers only.\n')
  writeStateFile(repo, 'LESSONS.md', 'LESSONS-ORDER-TOKEN read the check before editing.\n')
  addTask(repo, 'A', { goal: 'TASK-ORDER-TOKEN add must return the sum' })
  ticks(repo, 2)

  const second = briefs(repo)[1]
  const order = ['GOAL-ORDER-TOKEN', 'DECISIONS-ORDER-TOKEN', 'TASK-ORDER-TOKEN', WRONG_FIX_OUTPUT, 'LESSONS-ORDER-TOKEN']
  const positions = order.map((token) => second.indexOf(token))
  assert.ok(positions.every((p) => p >= 0), `every section is present: ${js(positions)}`)
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, `sections are in order ${order.join(', ')}`)
})

// ---------------------------------------------------------------------------------------------------------
// Section 8.1: feedback
// ---------------------------------------------------------------------------------------------------------

test('5.1 feedback: the text recorded on a failed attempt is contained in the next brief', () => {
  const repo = start({ w: `if (bump() === 1) { ${BREAK_ADD} }` })
  addTask(repo, 'A')
  ticks(repo, 2)

  const [attempt] = repo.task('A').attempts
  assert.equal(attempt.outcome, 'gate-fail')
  has(briefs(repo)[1], attempt.feedback.trim(), 'the second brief')
})

test('8.1 feedback: gate-fail feedback holds the last limits.outputTailChars of the failing output', () => {
  const noisyCheck = `import { add } from '../src/add.mjs'
const got = add(2, 3)
if (got !== 5) {
  console.log('HEAD-MARK<' + got + '>')
  for (let i = 0; i < 40; i++) console.log('filler line ' + i + ' ' + '-'.repeat(40))
  console.log('TAIL-MARK<' + got + '>')
  process.exit(1)
}
`
  const repo = start(
    { w: `if (bump() === 1) { ${BREAK_ADD} }` },
    { limits: { outputTailChars: 300 } },
    { files: { ...LIB, 'test/check-add.mjs': noisyCheck } },
  )
  addTask(repo, 'A')
  ticks(repo, 2)

  const [first, second] = briefs(repo)
  has(first, 'TAIL-MARK<-1>', 'the first brief (fail-first tail)')
  lacks(first, 'TAIL-MARK<6>', 'the first brief')
  has(second, CHECK_ADD, 'the second brief')
  has(second, 'TAIL-MARK<6>', 'the second brief')
  lacks(second, 'HEAD-MARK<6>', 'the second brief')
})

test('8.1 feedback: gate-fail feedback lists paths the worker left in git-ignored places', () => {
  const repo = start(
    { w: `if (bump() === 1) { ${BREAK_ADD}; write('scratchzone-qx/notes.txt', ${js('kept out of the candidate\n')}) }` },
    {},
    { files: { ...LIB, '.gitignore': 'scratchzone-qx/\n' } },
  )
  addTask(repo, 'A')
  ticks(repo, 2)

  const [attempt] = repo.task('A').attempts
  assert.equal(attempt.outcome, 'gate-fail')
  assert.equal(repo.show(attempt.commit, 'scratchzone-qx/notes.txt'), null, 'an ignored file is not part of the candidate')
  const receipt = evidenceJson(repo, 'A', 1, 'gate.json')
  assert.ok(receipt.ignored.some((p) => p.startsWith('scratchzone-qx')), `receipt.ignored: ${js(receipt.ignored)}`)
  const [first, second] = briefs(repo)
  lacks(first, 'scratchzone-qx', 'the first brief')
  has(second, 'scratchzone-qx', 'the second brief')
})

test('8.1 feedback: older attempts appear only in the earlier-attempt history', () => {
  const repo = start({
    w: `if (bump() === 1) { write('docs/outside-scope.md', ${js('notes\n')}) }`,
  }, { attempts: { perTier: 5 } })
  addTask(repo, 'A', { args: ['--scope', 'src/**'] })
  ticks(repo, 3)

  assert.deepEqual(outcomes(repo, 'A'), ['scope-violation', 'no-change', 'no-change'])
  const [, second, third] = briefs(repo)
  has(second, 'docs/outside-scope.md', 'the brief right after the scope violation')
  const history = third.indexOf('## What the earlier attempts tried')
  assert.ok(history >= 0, 'the third brief names its earlier attempts')
  lacks(third.slice(0, history), 'docs/outside-scope.md', 'the current feedback before the earlier-attempt history')
  has(third.slice(history), 'docs/outside-scope.md', 'the earlier-attempt history')
})

test('8.1 feedback: begins with the same fixed sentence whatever the failed outcome', () => {
  const repo = start({
    w: `
const n = bump()
if (n === 2) ${BREAK_ADD}
if (n === 3) write('docs/outside-scope.md', ${js('notes\n')})
`,
  }, { attempts: { perTier: 5 } })
  addTask(repo, 'A', { args: ['--scope', 'src/**'] })
  ticks(repo, 4)

  assert.deepEqual(outcomes(repo, 'A').slice(0, 3), ['no-change', 'gate-fail', 'scope-violation'])
  const [first, ...later] = briefs(repo)
  assert.equal(later.length, 3)
  // What each later brief says from the point where it stops repeating the first brief: its feedback.
  const blocks = later.map((brief) => afterShared(first, brief))
  const lead = blocks.reduce((a, b) => a.slice(0, commonPrefixLength(a, b)))
  assert.ok(
    lead.trim().length >= 20,
    `feedback for no-change, gate-fail and scope-violation should open with one fixed sentence; shared opening: ${js(lead)}`,
  )
})

test('8.1 feedback: the opening sentence differs when the previous changes are present (retryFrom "previous") rather than discarded ("base")', () => {
  const repo = start({ w: BREAK_ADD }, { attempts: { perTier: 5, retryFrom: 'base' } })
  addTask(repo, 'A')
  ticks(repo, 2)
  configure(repo, { attempts: { retryFrom: 'previous' } })
  tick(repo)

  assert.deepEqual(outcomes(repo, 'A'), ['gate-fail', 'gate-fail', 'gate-fail'])
  // Brief 2 follows a discarded gate-fail, brief 3 an identical gate-fail whose changes are still present.
  const [, discarded, present] = briefs(repo).map(squash)
  assert.notEqual(discarded, present, 'the two briefs differ only in what they say about the previous changes')
  const firstDifference = commonPrefixLength(discarded, present)
  const failFirstTail = discarded.indexOf(squash(FAIL_FIRST_OUTPUT))
  const failedOutputTail = discarded.indexOf(squash(WRONG_FIX_OUTPUT))
  assert.ok(failFirstTail >= 0 && failedOutputTail > failFirstTail, 'the task section precedes the feedback')
  assert.ok(
    firstDifference > failFirstTail && firstDifference < failedOutputTail,
    'the difference opens the feedback: after the task section and before the failing output',
  )
})

// ---------------------------------------------------------------------------------------------------------
// Section 8.1: what the brief never contains
// ---------------------------------------------------------------------------------------------------------

test('8.1 never: the brief does not contain a previous worker\'s report or transcript', () => {
  const repo = start({
    w: `
if (bump() === 1) {
  say('TRANSCRIPT-TOKEN reasoning about the task')
  tool('bash', { command: 'echo TOOLCALL-TOKEN' })
  ${BREAK_ADD}
  report({ status: 'done', summary: 'SUMMARY-TOKEN everything passes', verification: ['VERIFICATION-TOKEN ran the check'] })
  done('FINALTEXT-TOKEN finished')
}
`,
  })
  addTask(repo, 'A')
  ticks(repo, 2)

  assert.equal(repo.task('A').attempts[0].outcome, 'gate-fail')
  const second = briefs(repo)[1]
  for (const token of ['TRANSCRIPT-TOKEN', 'TOOLCALL-TOKEN', 'SUMMARY-TOKEN', 'VERIFICATION-TOKEN', 'FINALTEXT-TOKEN']) {
    lacks(second, token, 'the second brief')
  }
})

/** Runs one attempt with a worker that records its environment, directories and task file. */
function isolationProbe() {
  const repo = start({
    w: `
note('env', JSON.stringify(process.env))
note('where', JSON.stringify({
  cwd: process.cwd(),
  outDir: OUT_DIR || '',
  reportFile: REPORT_FILE || '',
  taskFile: TASK_FILE || '',
  taskFileText: TASK_FILE && fs.existsSync(TASK_FILE) ? fs.readFileSync(TASK_FILE, 'utf8') : '',
}))
${FIX_ADD}
`,
  })
  addTask(repo, 'A')
  tick(repo)
  return {
    repo,
    brief: briefs(repo)[0],
    env: JSON.parse(notes(repo, 'w', 'env')[0]),
    where: JSON.parse(notes(repo, 'w', 'where')[0]),
    // On macOS the temporary directory has two spellings; the shorter one is a substring of the other.
    stateDir: repo.state().replace(/^\/private/, ''),
  }
}

test('8.1 never: no path inside the state directory appears in the brief, the environment or the task file', () => {
  const { brief, env, where, stateDir } = isolationProbe()
  lacks(brief, stateDir)
  for (const [name, value] of Object.entries(env)) lacks(String(value), stateDir, `environment variable ${name}`)
  for (const key of ['cwd', 'outDir', 'reportFile', 'taskFile', 'taskFileText']) lacks(where[key], stateDir, key)
})

test('2 work root: the worker directory and its I/O files are under worktreeRoot, outside the repository', () => {
  const { repo, where } = isolationProbe()
  assert.ok(where.cwd.startsWith(`${repo.work}/`), `the worker directory ${where.cwd} is under the work root`)
  assert.ok(where.reportFile.startsWith(`${repo.work}/`), `the report file ${where.reportFile} is under the work root`)
  assert.ok(where.outDir.startsWith(`${repo.work}/`), `the output directory ${where.outDir} is under the work root`)
  assert.ok(!where.cwd.startsWith(`${repo.dir}/`), 'the worker does not run inside the project repository')
})

test('8.1 never: nothing from .ratchet/heldout/ reaches the brief or the worker directory', () => {
  const repo = start({
    w: `
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const p = path.join(dir, entry.name)
  if (entry.isDirectory()) return entry.name === '.git' ? [] : walk(p)
  return entry.isFile() ? [p] : []
})
note('scan', JSON.stringify(walk('.').filter((f) => fs.readFileSync(f, 'utf8').includes('HELDOUT-SECRET-TOKEN'))))
${FIX_ADD}
`,
  })
  writeStateFile(repo, 'heldout/hidden-check-zq.mjs', '// HELDOUT-SECRET-TOKEN\nprocess.exit(0)\n')
  addTask(repo, 'A')
  tick(repo)

  const [brief] = briefs(repo)
  lacks(brief, 'HELDOUT-SECRET-TOKEN')
  lacks(brief, 'hidden-check-zq')
  assert.deepEqual(JSON.parse(notes(repo, 'w', 'scan')[0]), [], 'no file in the worker directory holds held-out content')
})

test('8.1 never: after a verify-fail the brief carries the reproduced violation and names the extra check by id only', () => {
  const repo = verifyFailScenario()
  tick(repo)

  const task = repo.task('A')
  assert.equal(task.extraChecks.length, 1)
  const [extra] = task.extraChecks
  assert.equal(extra.origin, 'verifier')
  assert.ok(existsSync(repo.state('heldout', 'A', extra.id, 'probe-zq.mjs')), 'the counterexample file is kept in heldout')

  const second = briefs(repo)[1]
  has(second, VIOLATION, 'the brief after verify-fail')
  has(second, ACCEPTANCE, 'the brief after verify-fail')
  has(second, extra.id, 'the brief after verify-fail')
  for (const secret of ['VERIFIER-TITLE-TOKEN', 'probe-zq.mjs', 'PROBE-FILE-TOKEN', 'AMBIGUITY-TOKEN']) {
    lacks(second, secret, 'the brief after verify-fail')
  }
})

// ---------------------------------------------------------------------------------------------------------
// Section 9.7: decide
// ---------------------------------------------------------------------------------------------------------

const RULING = 'RULING-TOKEN round half away from zero, and say so in the docstring.'

/** One task blocked by a worker's report, with its open escalation. Later worker calls fix the task. */
function blockedScenario(config = {}) {
  const repo = start({ w: `if (bump() === 1) { ${FILE_BLOCKED} } else { ${FIX_ADD} }` }, config)
  addTask(repo, 'A')
  tick(repo)
  assert.equal(repo.task('A').status, 'blocked')
  const [escalation] = openEscalations(repo, 'A')
  assert.ok(escalation, 'the blocked task has an open escalation')
  return { repo, escalation }
}

const decisionsOf = (repo) => readFileSync(repo.state('DECISIONS.md'), 'utf8')

test('9.7 decide: resolves the escalation and appends a dated entry with the answer to DECISIONS.md', () => {
  const { repo, escalation } = blockedScenario()
  const dayBefore = today()
  ok(repo, ['decide', escalation.id, RULING])
  const dayAfter = today()

  const resolved = repo.escalations().find((e) => e.id === escalation.id)
  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.answer, RULING)
  assert.ok(resolved.resolvedAt, 'resolvedAt is set')
  assert.ok(
    events(repo, 'escalation.resolved').some((e) => e.id === escalation.id && e.kind === 'task-blocked' && e.taskId === 'A'),
    'escalation.resolved is journaled with id, kind and taskId',
  )
  assert.ok(!repo.status().escalations.includes(escalation.id), 'status no longer lists it as open')

  const decisions = decisionsOf(repo)
  has(decisions, RULING, 'DECISIONS.md')
  assert.ok(decisions.includes(dayBefore) || decisions.includes(dayAfter), `the entry is dated: ${js(decisions)}`)
  assert.equal(repo.task('A').status, 'blocked', 'without --retry or --supersede the task stays where it is')
})

test('9.7 decide: DECISIONS.md is append-only; a later ruling follows the earlier one', () => {
  const repo = start({ w: FILE_BLOCKED })
  addTask(repo, 'A')
  addTask(repo, 'B', { check: CHECK_MUL })
  ticks(repo, 2)
  const [first] = openEscalations(repo, 'A')
  const [second] = openEscalations(repo, 'B')
  assert.ok(first && second, 'both tasks are blocked with an escalation each')

  ok(repo, ['decide', first.id, 'FIRST-RULING integers only.'])
  const before = decisionsOf(repo)
  has(before, 'FIRST-RULING', 'DECISIONS.md')

  ok(repo, ['decide', second.id, 'SECOND-RULING no new dependencies.'])
  const after = decisionsOf(repo)
  assert.ok(after.startsWith(before), 'the earlier content is untouched')
  has(after.slice(before.length), 'SECOND-RULING', 'the appended part of DECISIONS.md')
})

test('9.7 decide --retry: the task returns to ready and the ruling appears in the next brief', () => {
  const { repo, escalation } = blockedScenario()
  ok(repo, ['decide', escalation.id, RULING, '--retry'])
  assert.equal(repo.task('A').status, 'ready')
  lacks(briefs(repo)[0], 'RULING-TOKEN', 'the brief written before the decision')

  tick(repo)
  const second = briefs(repo)[1]
  has(second, RULING, 'the next brief')
  has(second, decisionsOf(repo).trim(), 'the next brief')
  assert.deepEqual(outcomes(repo, 'A'), ['blocked-report', 'accepted'])
})

test('9.7 decide --supersede: the task is withdrawn', () => {
  const { repo, escalation } = blockedScenario()
  ok(repo, ['decide', escalation.id, 'Not worth doing.', '--supersede'])

  assert.equal(repo.task('A').status, 'superseded')
  assert.equal(repo.escalations().find((e) => e.id === escalation.id).status, 'resolved')
  has(decisionsOf(repo), 'Not worth doing.', 'DECISIONS.md')

  tick(repo)
  assert.equal(repo.task('A').attempts.length, 1, 'a superseded task is not dispatched')
})

test('9.7 decide: an unknown escalation id is refused with exit 3 and records nothing', () => {
  const { repo, escalation } = blockedScenario()
  const file = repo.state('DECISIONS.md')
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null

  const r = repo.run(['decide', 'E9999', 'UNKNOWN-RULING should not be recorded.'])
  assert.equal(r.code, 3)
  const after = existsSync(file) ? readFileSync(file, 'utf8') : null
  assert.equal(after, before, 'DECISIONS.md is unchanged')
  assert.equal(repo.escalations().find((e) => e.id === escalation.id).status, 'open')
  assert.equal(repo.task('A').status, 'blocked')
})

test('8.1 decisions: a ruling that takes DECISIONS.md over brief.decisionsMaxChars is still recorded and still included whole', () => {
  const { repo, escalation } = blockedScenario({ brief: { decisionsMaxChars: 80 } })
  const longRuling = `LONG-RULING-HEAD ${'always prefer exact integer arithmetic; '.repeat(10)}LONG-RULING-TAIL`
  ok(repo, ['decide', escalation.id, longRuling, '--retry'])

  const decisions = decisionsOf(repo)
  assert.ok(decisions.length > 80, 'the file is over the limit')
  has(decisions, longRuling, 'DECISIONS.md')

  tick(repo)
  const second = briefs(repo)[1]
  has(second, 'LONG-RULING-HEAD', 'the next brief')
  has(second, 'LONG-RULING-TAIL', 'the next brief')
  has(second, decisions.trim(), 'the next brief')
})

// ---------------------------------------------------------------------------------------------------------
// Section 6.2: eligibility and order
// ---------------------------------------------------------------------------------------------------------

const startedTasks = (repo) => events(repo, 'attempt.start').map((e) => e.taskId)

test('6.2 eligibility: a task does not run while its dependency is unfinished, even with a better priority', () => {
  const repo = start({ w: BREAK_ADD }, { attempts: { perTier: 1 } })
  addTask(repo, 'A', { args: ['--priority', '50'] })
  addTask(repo, 'B', { check: CHECK_MUL, args: ['--dep', 'A', '--priority', '1'] })

  tick(repo)
  assert.deepEqual(startedTasks(repo), ['A'], 'the dependency runs first')
  assert.equal(repo.task('A').status, 'failed')

  tick(repo)
  const waiting = repo.task('B')
  assert.deepEqual(startedTasks(repo), ['A'], 'nothing else was dispatched')
  assert.equal(waiting.status, 'ready', 'a failed dependency leaves the dependent waiting')
  assert.equal(waiting.attempts.length, 0)
  assert.equal(openEscalations(repo, 'B').length, 0)
})

test('6.2 eligibility: a dependency in accepted is met', () => {
  const repo = start({ w: fixByTask({ A: 'add', B: 'mul' }) })
  addTask(repo, 'A', { args: ['--priority', '50'] })
  addTask(repo, 'B', { check: CHECK_MUL, args: ['--dep', 'A', '--priority', '1'] })

  tick(repo)
  assert.deepEqual(startedTasks(repo), ['A'])
  assert.equal(repo.task('A').status, 'accepted')

  tick(repo)
  assert.deepEqual(startedTasks(repo), ['A', 'B'])
  assert.equal(repo.task('A').status, 'accepted', 'the dependency is still only accepted')
  assert.equal(repo.task('B').status, 'accepted')
})

test('6.2 eligibility: a dependency in merged is met', () => {
  const repo = start({ w: fixByTask({ A: 'add', B: 'mul' }) })
  addTask(repo, 'A')
  tick(repo)
  ok(repo, ['review', 'ack', 'A'])
  const merged = repo.task('A')
  assert.equal(merged.status, 'merged')
  assert.ok(merged.review && merged.review.ackedAt, 'review.ackedAt is set by review ack')

  addTask(repo, 'B', { check: CHECK_MUL, args: ['--dep', 'A'] })
  tick(repo)
  assert.deepEqual(outcomes(repo, 'B'), ['accepted'])
  assert.equal(repo.task('A').status, 'merged')
})

test('6.2 eligibility: a dependency in satisfied is met', () => {
  const repo = start({ w: fixByTask({ X: 'add', B: 'mul' }) })
  addTask(repo, 'X', { args: ['--priority', '1'] })
  addTask(repo, 'S', { args: ['--priority', '2'] })
  ticks(repo, 2)
  assert.equal(repo.task('S').status, 'satisfied')

  addTask(repo, 'B', { check: CHECK_MUL, args: ['--dep', 'S'] })
  tick(repo)
  assert.deepEqual(outcomes(repo, 'B'), ['accepted'])
  assert.equal(repo.task('S').status, 'satisfied')
})

test('6.2 eligibility: a ready task whose dependency is superseded becomes blocked with reason dependency-superseded and one escalation', () => {
  const repo = start({ w: fixByTask({ A: 'add', B: 'mul' }) })
  addTask(repo, 'A')
  addTask(repo, 'B', { check: CHECK_MUL, args: ['--dep', 'A'] })
  ok(repo, ['task', 'reject', 'A'])
  const withdrawn = repo.task('A')
  assert.equal(withdrawn.status, 'superseded')
  assert.equal(withdrawn.statusReason, 'human-reject')

  tick(repo)
  const task = repo.task('B')
  assert.equal(task.status, 'blocked')
  assert.equal(task.statusReason, 'dependency-superseded')
  assert.equal(task.attempts.length, 0)
  assert.equal(prompts(repo, 'w').length, 0, 'no worker ran')
  assert.ok(
    events(repo, 'task.status', 'B').some((e) => e.from === 'ready' && e.to === 'blocked' && e.reason === 'dependency-superseded'),
    'the transition is journaled with its reason',
  )
  assert.equal(repo.escalations().filter((e) => e.taskId === 'B').length, 1)
  assert.equal(openEscalations(repo, 'B').length, 1)

  tick(repo)
  assert.equal(repo.escalations().filter((e) => e.taskId === 'B').length, 1, 'still one escalation after another tick')
  assert.equal(repo.task('B').status, 'blocked')
})

test('6.2 eligibility: a ready task whose dependency is rejected becomes blocked with reason dependency-rejected and one escalation', () => {
  const repo = start({ w: fixByTask({ B: 'mul' }) })
  const refused = repo.run(['task', 'add', '--id', 'R', '--title', 'Nothing to do', '--goal', 'Already true', '--check', 'node test/pass.mjs'])
  assert.equal(refused.code, 4, 'a task stored as rejected makes task add exit 4')
  assert.equal(repo.task('R').status, 'rejected')
  assert.equal(repo.task('R').statusReason, 'check-passes-on-baseline')

  repo.run(['task', 'add', '--id', 'B', '--title', 'Task B', '--goal', 'Goal of task B', '--check', CHECK_MUL, '--dep', 'R'])
  tick(repo)

  const task = repo.task('B')
  assert.equal(task.status, 'blocked')
  assert.equal(task.statusReason, 'dependency-rejected')
  assert.equal(task.attempts.length, 0)
  assert.equal(prompts(repo, 'w').length, 0, 'no worker ran')
  assert.equal(repo.escalations().filter((e) => e.taskId === 'B').length, 1)

  tick(repo)
  assert.equal(repo.escalations().filter((e) => e.taskId === 'B').length, 1, 'still one escalation after another tick')
})

test('6.2 order: the eligible task with the lower priority number runs first', () => {
  const repo = start({ w: fixByTask({ A: 'add', B: 'mul' }) })
  addTask(repo, 'A', { args: ['--priority', '50'] })
  addTask(repo, 'B', { check: CHECK_MUL, args: ['--priority', '10'] })
  assert.equal(repo.task('A').priority, 50)
  assert.equal(repo.task('B').priority, 10)

  tick(repo)
  assert.deepEqual(startedTasks(repo), ['B'], 'B was created later but has the better priority')
  tick(repo)
  assert.deepEqual(startedTasks(repo), ['B', 'A'])
})

test('6.2 order: with equal priority the task created first runs first, whatever its id', () => {
  const repo = start({ w: fixByTask({ zeta: 'add', alpha: 'mul' }) })
  addTask(repo, 'zeta')
  pause(1100) // keep createdAt apart even if timestamps were coarse
  addTask(repo, 'alpha', { check: CHECK_MUL })
  const [older, newer] = [repo.task('zeta'), repo.task('alpha')]
  assert.equal(older.priority, newer.priority)
  assert.ok(Date.parse(older.createdAt) < Date.parse(newer.createdAt), 'zeta was created first')

  tick(repo)
  assert.deepEqual(startedTasks(repo), ['zeta'], 'creation time decides before the id does')
  tick(repo)
  assert.deepEqual(startedTasks(repo), ['zeta', 'alpha'])
})
