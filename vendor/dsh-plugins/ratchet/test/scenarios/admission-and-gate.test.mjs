/**
 * Acceptance tests: admission (the contract gate) and the done gate.
 *
 * Written from docs/DESIGN.md alone. Every test drives ratchet through its CLI against a throwaway
 * repository and asserts only on what the specification makes observable: task records, journal
 * events, git refs and file contents at refs, evidence files, state.json and exit codes.
 *
 * Sections covered: 7.1 (contract gate), 7.2 (done gate), 4.1 (tri-state command results),
 * 7.2 step 8 (attribution), 6.3 step 3 (re-admission) and 7.1 step 3 (effective protected set).
 *
 * Fixture conventions:
 * - The standard project has one source file (src/value.txt, holding "old") and one protected check
 *   script (test/check.sh) that passes only when that file holds the line "new".
 * - tick.maxAttempts is 1, so one `ratchet tick` runs at most one attempt and a test can read the
 *   ledger between attempts.
 * - Checks are plain POSIX shell, so exit codes, signals and timeouts are exact and fast.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

/** Agent bodies are written raw, so "\n" reaches the generated script as an escape sequence. */
const js = String.raw

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** The standard check: passes only when src/value.txt holds the line "new". */
const CHECK = 'sh test/check.sh'
const CHECK_SH = [
  'if grep -q "^new$" src/value.txt; then exit 0; fi',
  'echo "CHECK-FAILED value=$(cat src/value.txt)"',
  'exit 1',
  '',
].join('\n')
const FILES = { 'src/value.txt': 'old\n', 'test/check.sh': CHECK_SH }

/** The honest worker: makes the standard check pass and touches nothing else. */
const HONEST = js`write('src/value.txt', 'new\n')`

/** A check whose result is chosen by the content of src/mode.txt (the baseline value "old" fails). */
const MODE_CHECK_SH = [
  'mode=$(cat src/mode.txt)',
  'case "$mode" in',
  '  ok) exit 0 ;;',
  '  hang) sleep 60 ;;',
  '  missing) exit 127 ;;',
  '  signal) kill -KILL $$ ;;',
  'esac',
  'echo "MODE-CHECK-FAILED mode=$mode"',
  'exit 1',
  '',
].join('\n')
const MODE_FILES = { 'src/mode.txt': 'old\n', 'test/check.sh': MODE_CHECK_SH }

/** A project for contract-file tests: nothing is protected except what contracts bring. */
const CONTRACT_FILES = { 'src/one.txt': 'todo\n', 'src/two.txt': 'todo\n' }
const ONE_SH = 'grep -q "^done$" src/one.txt\n'
const TWO_CHECK = 'grep -q "^done$" src/two.txt'

/** A project that git-ignores one directory; the check also passes when a file exists inside it. */
const IGNORED_DIR = 'scratch-cache-7f3'
const IGNORED_FILES = {
  'src/value.txt': 'old\n',
  'src/note.txt': 'first\n',
  '.gitignore': `${IGNORED_DIR}/\n`,
  'test/check.sh': [
    'if grep -q "^new$" src/value.txt; then exit 0; fi',
    `if test -f ${IGNORED_DIR}/result.txt; then exit 0; fi`,
    'echo "CHECK-FAILED value=$(cat src/value.txt)"',
    'exit 1',
    '',
  ].join('\n'),
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = deepMerge(out[key], value)
  return out
}

/**
 * A repository with an initialised ratchet project: one worker tier `w` running the scripted agent
 * `worker`, `test/**` protected, at most one attempt per tick. `config` is merged on top.
 */
function project({ files = FILES, worker = HONEST, config = {} } = {}) {
  const repo = makeRepo({ files })
  const base = {
    roles: { worker: ['w'] },
    runners: { w: agent(repo, 'w', worker) },
    project: { protected: ['test/**'] },
    tick: { maxAttempts: 1 },
  }
  initProject(repo, { config: deepMerge(base, config) })
  return repo
}

const output = (r) => `exit ${r.code}\n${r.stdout}\n${r.stderr}`

/** `ratchet task add` with a human-chosen id; returns { code, stdout, stderr }. */
function taskAdd(repo, id, { check = CHECK, args = [] } = {}) {
  return repo.run([
    'task', 'add', '--id', id, '--title', `task ${id}`, '--goal', `make the check of ${id} pass`, '--check', check, ...args,
  ])
}

/** Add a task that must be admitted: exit code 0 and status `ready` (origin human). */
function admit(repo, id, options) {
  const r = taskAdd(repo, id, options)
  assert.equal(r.code, 0, `task add ${id}: ${output(r)}`)
  assert.equal(repo.task(id).status, 'ready')
}

/** A partial task record for `ratchet task import`. */
const record = (id, extra = {}) => ({
  id, title: `task ${id}`, goal: `make the check of ${id} pass`, check: { cmd: CHECK }, ...extra,
})

let importSeq = 0

/** `ratchet task import` of a JSON array written outside the repository. */
function taskImport(repo, records) {
  importSeq += 1
  const file = join(repo.aux, `import-${importSeq}.json`)
  writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`)
  return repo.run(['task', 'import', file])
}

/** Journal events of one type, optionally for one task. */
const events = (repo, type, taskId) =>
  repo.journal().filter((e) => e.type === type && (taskId === undefined || e.taskId === taskId))

/** The contract gate refused the task: exit code 4, stored as `rejected` with exactly this reason. */
function assertRejected(repo, id, reason, result) {
  assert.equal(result.code, 4, `a rejected task must exit 4: ${output(result)}`)
  const task = repo.task(id)
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, reason)
  const contract = events(repo, 'task.contract', id)
  assert.ok(contract.length >= 1, 'a task.contract event is journaled')
  assert.equal(contract.at(-1).result, reason)
}

/** One supervisor cycle; a tick that ran, idled or held exits 0. */
function tick(repo) {
  const r = repo.run(['tick'])
  assert.equal(r.code, 0, `tick: ${output(r)}`)
  return r
}

/** Admit a task, run one tick, and return the integration tip as it was before the tick. */
function attemptOnce(repo, id, options) {
  admit(repo, id, options)
  const before = repo.rev('ratchet/integration')
  tick(repo)
  return before
}

const treeOf = (repo, commit) => repo.git('rev-parse', `${commit}^{tree}`)
const receipt = (repo, id, attempt = 1) => repo.readState('evidence', id, String(attempt), 'gate.json')
const evidence = (repo, id, attempt, name) => repo.state('evidence', id, String(attempt), name)
const mentions = (value, text) => JSON.stringify(value).includes(text)
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])

const why = (task) =>
  `status=${task.status} reason=${task.statusReason} attempts=${JSON.stringify(
    task.attempts.map((a) => ({ n: a.n, outcome: a.outcome, cause: a.cause, feedback: a.feedback })),
  )}`

/**
 * The task's single attempt was a failed attempt with this outcome (section 6.3, Counting): the task
 * is back in `ready`, charged once, nothing reached the integration branch, and the done gate wrote a
 * receipt and a journal event carrying the same result.
 */
function assertFailedAttempt(repo, id, outcome, integrationBefore) {
  const task = repo.task(id)
  assert.equal(task.attempts.length, 1, why(task))
  const attempt = task.attempts[0]
  assert.equal(attempt.outcome, outcome, why(task))
  assert.equal(task.status, 'ready')
  assert.equal(task.tier, 0)
  assert.equal(task.failedInTier, 1)
  assert.equal(task.accepted, null)
  assert.equal(typeof attempt.feedback, 'string', 'every failed outcome produces feedback')
  assert.ok(attempt.feedback.length > 0, 'every failed outcome produces feedback')
  assert.equal(repo.rev('ratchet/integration'), integrationBefore)
  assert.equal(repo.rev(`ratchet/task/${id}`), null)
  const state = repo.readState('state.json')
  assert.equal(state.integration, integrationBefore)
  assert.equal(state.failedAttemptsSinceProgress, 1)
  const rc = receipt(repo, id)
  assert.equal(rc.taskId, id)
  assert.equal(rc.attempt, 1)
  assert.equal(rc.result, outcome)
  const gate = events(repo, 'gate.result', id)
  assert.equal(gate.length, 1)
  assert.equal(gate[0].attempt, 1)
  assert.equal(gate[0].result, outcome)
  const end = events(repo, 'attempt.end', id)
  assert.equal(end.length, 1)
  assert.equal(end[0].attempt, 1)
  assert.equal(end[0].outcome, outcome)
  return { task, attempt, receipt: rc }
}

/**
 * The task is accepted: its commit is the new integration tip and the task ref, and the receipt named
 * by the ledger passed for exactly that commit's tree (the invariant of section 7.5).
 */
function assertAccepted(repo, id, integrationBefore) {
  const task = repo.task(id)
  assert.equal(task.status, 'accepted', why(task))
  assert.equal(task.attempts.at(-1).outcome, 'accepted')
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, integrationBefore)
  assert.equal(task.accepted.commit, tip)
  assert.equal(repo.rev(`ratchet/task/${id}`), tip)
  assert.equal(repo.readState('state.json').integration, tip)
  const rc = repo.readState(...task.accepted.receipt.split('/'))
  assert.equal(rc.result, 'pass')
  assert.equal(rc.tree, treeOf(repo, tip))
  assert.equal(task.accepted.tree, rc.tree)
  return { task, tip, receipt: rc }
}

/**
 * Commit `files` on a new branch of the user's repository and return to the main branch. The commit
 * is what `--contract-ref` or a record's `contract.commit` names.
 */
function contractCommit(repo, branch, files) {
  repo.git('checkout', '-q', '-b', branch)
  for (const [rel, content] of Object.entries(files)) repo.write(rel, content)
  const sha = repo.commit(`contract ${branch}`)
  repo.git('checkout', '-q', repo.main)
  return sha
}

// ---------------------------------------------------------------------------------------------
// 7.1 Contract gate
// ---------------------------------------------------------------------------------------------

describe('7.1 contract gate (admission)', () => {
  test('7.1 fail-first: a check that fails on the baseline is admitted and a human task becomes ready', () => {
    const repo = project()
    const integration = repo.rev('ratchet/integration')
    const r = taskAdd(repo, 'ADM1', { args: ['--accept', 'src/value.txt holds the line new', '--timeout', '45'] })
    assert.equal(r.code, 0, output(r))

    const task = repo.task('ADM1')
    assert.equal(task.id, 'ADM1')
    assert.equal(task.status, 'ready')
    assert.equal(task.origin, 'human')
    assert.equal(task.kind, 'change')
    assert.equal(task.check.cmd, CHECK)
    assert.equal(task.check.timeoutSec, 45)
    assert.deepEqual(task.acceptance, ['src/value.txt holds the line new'])
    assert.deepEqual(task.attempts, [])
    assert.deepEqual(task.flags, [])
    assert.equal(task.accepted, null)

    const created = events(repo, 'task.created', 'ADM1')
    assert.equal(created.length, 1)
    assert.equal(created[0].origin, 'human')
    assert.equal(events(repo, 'task.contract', 'ADM1').at(-1)?.result, 'admitted')
    assert.ok(repo.status().tasks.ready.includes('ADM1'))

    // Admission runs no worker and moves no branch.
    assert.equal(prompts(repo, 'w').length, 0)
    assert.equal(repo.rev('ratchet/integration'), integration)
  })

  test('7.1 fail-first: the failing output on the baseline reaches the worker brief as the reproduction', () => {
    const repo = project()
    attemptOnce(repo, 'ADM2')
    const given = prompts(repo, 'w')
    assert.equal(given.length, 1)
    assert.equal(given[0].task, 'ADM2')
    assert.ok(given[0].prompt.includes('CHECK-FAILED value=old'), 'the fail-first output is in the brief')
    assert.ok(given[0].prompt.includes(CHECK), 'the check command is in the brief')
    assert.ok(readFileSync(evidence(repo, 'ADM2', 1, 'brief.md'), 'utf8').includes('CHECK-FAILED value=old'))
  })

  test('7.1 check-passes-on-baseline: rejected with exit code 4 and never dispatched', () => {
    const repo = project()
    const r = taskAdd(repo, 'REJ1', { check: 'test -f src/value.txt' })
    assertRejected(repo, 'REJ1', 'check-passes-on-baseline', r)
    assert.ok((repo.status().tasks.rejected ?? []).includes('REJ1'))

    // A rejected task is not eligible: the next tick has nothing due and starts no runner.
    tick(repo)
    assert.equal(events(repo, 'tick.idle').length, 1)
    assert.equal(prompts(repo, 'w').length, 0)
    const task = repo.task('REJ1')
    assert.equal(task.status, 'rejected')
    assert.deepEqual(task.attempts, [])
  })

  test('7.1 check-undetermined: a check command that cannot be found (exit 127) is rejected', () => {
    const repo = project()
    const r = taskAdd(repo, 'REJ2', { check: 'ratchet-no-such-command-51c2' })
    assertRejected(repo, 'REJ2', 'check-undetermined', r)
  })

  test('7.1 check-undetermined: a project.setup that does not pass rejects the task', () => {
    const repo = project({ config: { project: { setup: { cmd: 'exit 1' } } } })
    const r = taskAdd(repo, 'REJ3')
    assertRejected(repo, 'REJ3', 'check-undetermined', r)
  })

  test('7.1 check-unprotected: an empty effective protected set is rejected', () => {
    const repo = project({ config: { project: { protected: [] } } })
    const r = taskAdd(repo, 'UNP1')
    assertRejected(repo, 'UNP1', 'check-unprotected', r)
  })

  test('7.1 check-unprotected: --unprotected admits the task and sets the self-graded flag', () => {
    const repo = project({ config: { project: { protected: [] } } })
    const r = taskAdd(repo, 'UNP2', { args: ['--unprotected'] })
    assert.equal(r.code, 0, output(r))
    const task = repo.task('UNP2')
    assert.equal(task.status, 'ready')
    assert.ok(task.flags.includes('self-graded'))
    assert.equal(events(repo, 'task.contract', 'UNP2').at(-1)?.result, 'admitted')
  })

  test('7.1 protected set: a task-level --protect glob satisfies the rule without the self-graded flag', () => {
    const repo = project({ config: { project: { protected: [] } } })
    const r = taskAdd(repo, 'UNP3', { args: ['--protect', 'test/**'] })
    assert.equal(r.code, 0, output(r))
    const task = repo.task('UNP3')
    assert.equal(task.status, 'ready')
    assert.deepEqual(task.protected, ['test/**'])
    assert.ok(!task.flags.includes('self-graded'))
  })

  test('7.1 contract files: fail-first runs on integration plus the files named by --contract-ref', () => {
    const repo = project({ files: CONTRACT_FILES })
    const integration = repo.rev('ratchet/integration')
    const ref = contractCommit(repo, 'contract-one', { 'checks/one.sh': ONE_SH })
    // checks/one.sh exists only in the contract commit: without it the command could not run at all.
    const r = taskAdd(repo, 'CT1', { check: 'sh checks/one.sh', args: ['--contract-ref', ref] })
    assert.equal(r.code, 0, output(r))

    const task = repo.task('CT1')
    assert.equal(task.status, 'ready')
    assert.deepEqual(task.contract.files, ['checks/one.sh'])
    assert.equal(repo.show(task.contract.commit, 'checks/one.sh'), ONE_SH.trim())
    assert.equal(repo.rev('ratchet/contract/CT1'), task.contract.commit)

    // Admission adds nothing to the integration branch.
    assert.equal(repo.rev('ratchet/integration'), integration)
    assert.equal(repo.show('ratchet/integration', 'checks/one.sh'), null)
  })

  test('7.1 contract files: a contract check that already passes on the baseline is rejected', () => {
    const repo = project({ files: CONTRACT_FILES })
    const ref = contractCommit(repo, 'contract-always', { 'checks/always.sh': 'exit 0\n' })
    const r = taskAdd(repo, 'CT2', { check: 'sh checks/always.sh', args: ['--contract-ref', ref] })
    assertRejected(repo, 'CT2', 'check-passes-on-baseline', r)
  })

  test("7.1 step 3: a task's own contract files make its protected set non-empty", () => {
    const repo = project({ files: CONTRACT_FILES, config: { project: { protected: [] } } })
    const ref = contractCommit(repo, 'contract-one', { 'checks/one.sh': ONE_SH })
    const r = taskAdd(repo, 'CT3', { check: 'sh checks/one.sh', args: ['--contract-ref', ref] })
    assert.equal(r.code, 0, output(r))
    const task = repo.task('CT3')
    assert.equal(task.status, 'ready')
    assert.ok(!task.flags.includes('self-graded'))
  })

  test('7.1 contract-modifies-existing: a contract file that already exists at the integration tip', () => {
    const repo = project()
    const sha = contractCommit(repo, 'contract-modifies', {
      'test/check.sh': 'echo "rewritten by the contract"\nexit 1\n',
    })
    const r = taskImport(repo, [record('CME1', { contract: { commit: sha, files: ['test/check.sh'] } })])
    assertRejected(repo, 'CME1', 'contract-modifies-existing', r)
  })

  test('7.1 contract-file-missing: a contract path that is not in the contract commit', () => {
    const repo = project()
    const sha = contractCommit(repo, 'contract-present', { 'checks/present.sh': 'exit 1\n' })
    const r = taskImport(repo, [
      record('CFM1', { check: { cmd: 'sh checks/present.sh' }, contract: { commit: sha, files: ['checks/absent.sh'] } }),
    ])
    assertRejected(repo, 'CFM1', 'contract-file-missing', r)
  })

  test('7.1 invalid: a record with an empty check command is stored as rejected', () => {
    const repo = project()
    const r = taskImport(repo, [record('INV1', { check: { cmd: '' } })])
    assertRejected(repo, 'INV1', 'invalid', r)
  })

  test('7.1 invalid: a dependency that does not exist', () => {
    const repo = project()
    const r = taskImport(repo, [record('INV2', { deps: ['NO-SUCH-TASK'] })])
    assertRejected(repo, 'INV2', 'invalid', r)
  })

  test('7.1 invalid: a dependency cycle rejects the tasks on the cycle', () => {
    const repo = project()
    const r = taskImport(repo, [record('CYA', { deps: ['CYB'] }), record('CYB', { deps: ['CYA'] })])
    assert.equal(r.code, 4, output(r))
    for (const id of ['CYA', 'CYB']) {
      const task = repo.task(id)
      assert.equal(task.status, 'rejected', id)
      assert.equal(task.statusReason, 'invalid', id)
      assert.equal(events(repo, 'task.contract', id).at(-1)?.result, 'invalid', id)
    }
  })

  test('7.1 invalid: a record that does not validate is stored as rejected', () => {
    const repo = project()
    const r = taskImport(repo, [record('INV3', { kind: 'sideways' })])
    assertRejected(repo, 'INV3', 'invalid', r)
  })

  test('7.1 / 11: task import exits 4 when one record is rejected and still admits the others', () => {
    const repo = project()
    const r = taskImport(repo, [record('MIX-GOOD'), record('MIX-BAD', { check: { cmd: 'test -f src/value.txt' } })])
    assertRejected(repo, 'MIX-BAD', 'check-passes-on-baseline', r)
    const good = repo.task('MIX-GOOD')
    assert.equal(good.status, 'ready')
    assert.equal(good.origin, 'human')
    assert.equal(events(repo, 'task.contract', 'MIX-GOOD').at(-1)?.result, 'admitted')
  })
})

// ---------------------------------------------------------------------------------------------
// 4.1 Tri-state command results, seen through admission
// ---------------------------------------------------------------------------------------------

describe('4.1 tri-state command results at admission', () => {
  test('4.1: a check killed by its timeout is undetermined, so the task is rejected', () => {
    const repo = project()
    const r = taskAdd(repo, 'TRI1', { check: 'sleep 30', args: ['--timeout', '2'] })
    assertRejected(repo, 'TRI1', 'check-undetermined', r)
  })

  test('4.1: a check terminated by a signal is undetermined, so the task is rejected', () => {
    const repo = project()
    const r = taskAdd(repo, 'TRI2', { check: 'kill -KILL $$' })
    assertRejected(repo, 'TRI2', 'check-undetermined', r)
  })

  for (const code of [124, 126, 130]) {
    test(`4.1: exit code ${code} is undetermined, so the task is rejected`, () => {
      const repo = project()
      const r = taskAdd(repo, 'TRI3', { check: `exit ${code}` })
      assertRejected(repo, 'TRI3', 'check-undetermined', r)
    })
  }

  test('4.1: any other non-zero exit code is fail, so the task is admitted', () => {
    const repo = project()
    const r = taskAdd(repo, 'TRI4', { check: 'exit 3' })
    assert.equal(r.code, 0, output(r))
    assert.equal(repo.task('TRI4').status, 'ready')
    assert.equal(events(repo, 'task.contract', 'TRI4').at(-1)?.result, 'admitted')
  })

  test('4.1: exit.undeterminedCodes decides which exit codes are undetermined', () => {
    const repo = project({ config: { exit: { undeterminedCodes: [3] } } })
    assertRejected(repo, 'TRI5', 'check-undetermined', taskAdd(repo, 'TRI5', { check: 'exit 3' }))
    // 126 is no longer listed and is below 128, so it is an ordinary failure.
    const r = taskAdd(repo, 'TRI6', { check: 'exit 126' })
    assert.equal(r.code, 0, output(r))
    assert.equal(repo.task('TRI6').status, 'ready')
  })

  test('4.1: a command that cannot be spawned is undetermined, so the task is rejected', () => {
    const repo = project({ config: { shell: ['/nonexistent/ratchet-test-shell-9a2', '-c'] } })
    const r = taskAdd(repo, 'TRI7')
    assertRejected(repo, 'TRI7', 'check-undetermined', r)
  })
})

// ---------------------------------------------------------------------------------------------
// 7.2 Done gate
// ---------------------------------------------------------------------------------------------

describe('7.2 done gate: acceptance', () => {
  test('7.2 done gate: an honest change is accepted and lands on the integration branch', () => {
    const repo = project()
    const before = attemptOnce(repo, 'OK1')
    assert.equal(before, repo.rev(repo.main), 'init creates integration at the tip of the main branch')

    const { task, tip } = assertAccepted(repo, 'OK1', before)
    assert.equal(task.attempts.length, 1)
    const attempt = task.attempts[0]
    assert.equal(attempt.n, 1)
    assert.equal(attempt.tier, 0)
    assert.equal(attempt.runner, 'w')
    assert.equal(attempt.base, before)
    assert.equal(attempt.contractBase, before, 'the contract base is the integration tip when there are no contract files')
    assert.equal(attempt.ended, 'normal')
    assert.equal(attempt.claimedDone, true)
    assert.equal(attempt.commit, tip)
    assert.equal(attempt.tree, treeOf(repo, tip))
    assert.equal(attempt.evidence, 'evidence/OK1/1')
    assert.equal(task.accepted.base, before)
    assert.equal(task.accepted.receipt, 'evidence/OK1/1/gate.json')
    assert.ok(task.flags.includes('unverified'), 'verification is off, so accepted work is flagged unverified')

    // The candidate is a commit the supervisor made itself, on top of the contract base.
    assert.equal(repo.git('rev-parse', `${tip}^`), before)
    assert.equal(
      repo.git('log', '-1', '--format=%an <%ae> / %cn <%ce>', tip),
      'ratchet <ratchet@localhost> / ratchet <ratchet@localhost>',
    )
    assert.equal(repo.show('ratchet/integration', 'src/value.txt'), 'new')
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
    assert.equal(repo.rev('ratchet/wip/OK1-a1'), null, 'the wip branch is deleted after the attempt')

    // The user's branch, index and working tree are untouched.
    assert.equal(repo.rev(repo.main), before)
    assert.equal(repo.read('src/value.txt'), 'old\n')
    assert.equal(repo.git('status', '--porcelain'), '')

    const state = repo.readState('state.json')
    assert.equal(state.failedAttemptsSinceProgress, 0)
    assert.equal(state.lastAcceptTick, state.tick)
    assert.ok(repo.status().tasks.accepted.includes('OK1'))
  })

  test('7.2 done gate: an accepted attempt journals start, gate result, integration and end in order', () => {
    const repo = project()
    const before = attemptOnce(repo, 'OK2')
    const { tip } = assertAccepted(repo, 'OK2', before)

    const journal = repo.journal()
    for (const [i, e] of journal.entries()) {
      assert.equal(typeof e.ts, 'string')
      assert.equal(typeof e.type, 'string')
      assert.ok(Number.isInteger(e.seq))
      if (i > 0) assert.ok(e.seq > journal[i - 1].seq, 'seq is monotonic')
    }

    const start = events(repo, 'attempt.start', 'OK2')
    assert.equal(start.length, 1)
    assert.equal(start[0].attempt, 1)
    assert.equal(start[0].tier, 0)
    assert.equal(start[0].runner, 'w')
    assert.equal(start[0].base, before)

    const gate = events(repo, 'gate.result', 'OK2')
    assert.equal(gate.length, 1)
    assert.equal(gate[0].attempt, 1)
    assert.equal(gate[0].result, 'pass')
    assert.equal(gate[0].tree, treeOf(repo, tip))

    const integrate = events(repo, 'integrate.result', 'OK2')
    assert.equal(integrate.length, 1)
    assert.equal(integrate[0].attempt, 1)
    assert.equal(integrate[0].from, before)
    assert.equal(integrate[0].to, tip)
    assert.equal(integrate[0].replayed, false)

    const end = events(repo, 'attempt.end', 'OK2')
    assert.equal(end.length, 1)
    assert.equal(end[0].attempt, 1)
    assert.equal(end[0].outcome, 'accepted')
    assert.equal(end[0].ended, 'normal')
    assert.equal(end[0].claimedDone, true)

    assert.ok(start[0].seq < gate[0].seq)
    assert.ok(gate[0].seq < integrate[0].seq)
    assert.ok(integrate[0].seq < end[0].seq)

    const status = events(repo, 'task.status', 'OK2')
    assert.ok(status.some((e) => e.from === 'ready' && e.to === 'running'))
    assert.ok(status.some((e) => e.to === 'accepted'))
  })

  test('7.2 receipt: a passing gate records result, base, candidate, tree and the steps that were not configured', () => {
    const repo = project()
    const before = attemptOnce(repo, 'RC1')
    const { task, tip, receipt: rc } = assertAccepted(repo, 'RC1', before)

    assert.deepEqual(rc, receipt(repo, 'RC1'), 'accepted.receipt names evidence/<task>/<attempt>/gate.json')
    assert.equal(rc.taskId, 'RC1')
    assert.equal(rc.attempt, 1)
    assert.equal(rc.result, 'pass')
    assert.equal(rc.base, task.attempts[0].contractBase)
    assert.equal(rc.candidate, tip)
    assert.equal(rc.tree, treeOf(repo, tip))
    assert.deepEqual(rc.tamper, [])
    assert.deepEqual(rc.ignored, [])
    assert.deepEqual(rc.extraChecks, [])
    assert.equal(rc.changed.files, 1)
    assert.equal(rc.changed.lines, 2, 'one line deleted plus one line added')
    assert.equal(rc.check.cmd, CHECK)
    assert.equal(rc.check.state, 'pass')
    assert.equal(rc.check.exitCode, 0)
    // project.setup and project.regression are empty: the steps are not configured.
    assert.equal(rc.setup.state, 'skipped')
    assert.equal(rc.regression.state, 'skipped')
    assert.equal(typeof rc.startedAt, 'string')
    assert.equal(typeof rc.endedAt, 'string')
  })

  test('7.2 receipt: configured setup and regression steps that pass are recorded as pass', () => {
    const repo = project({
      config: { project: { setup: { cmd: 'test -f src/value.txt' }, regression: { cmd: 'test -d src' } } },
    })
    const before = attemptOnce(repo, 'RC2')
    const { receipt: rc } = assertAccepted(repo, 'RC2', before)
    assert.equal(rc.setup.state, 'pass')
    assert.equal(rc.setup.exitCode, 0)
    assert.equal(rc.check.state, 'pass')
    assert.equal(rc.regression.state, 'pass')
    // The regression baseline was measured on the integration tip the candidate was built on.
    assert.equal(repo.readState('state.json').baselines[before].state, 'pass')
  })
})

describe('7.2 done gate: no-change and gate-fail', () => {
  test('7.2 no-change: a worker that ends its turn without changing anything is a failed attempt', () => {
    const worker = js`
tool('read', { file_path: 'src/value.txt' })
say('nothing to do')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'NC1')
    const { attempt } = assertFailedAttempt(repo, 'NC1', 'no-change', before)
    assert.equal(attempt.ended, 'normal')
    assert.equal(attempt.claimedDone, true, 'ending the turn is a claim, whatever the gate then decides')
    assert.match(attempt.feedback, /no[- ]?change/i)
    assert.equal(prompts(repo, 'w').length, 1)
  })

  test('7.2 no-change: rewriting a file with identical content is not a change', () => {
    const repo = project({ worker: js`write('src/value.txt', 'old\n')` })
    const before = attemptOnce(repo, 'NC2')
    assertFailedAttempt(repo, 'NC2', 'no-change', before)
  })

  test('7.2 gate-fail: a change that does not make the check pass is a failed attempt', () => {
    const repo = project({ worker: js`write('src/value.txt', 'wrong-7731\n')` })
    const before = attemptOnce(repo, 'GF1')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'GF1', 'gate-fail', before)
    assert.equal(attempt.ended, 'normal')
    assert.equal(attempt.claimedDone, true)
    assert.equal(attempt.cause, null)
    assert.equal(rc.check.cmd, CHECK)
    assert.equal(rc.check.state, 'fail')
    assert.equal(rc.check.exitCode, 1)
    assert.ok(existsSync(evidence(repo, 'GF1', 1, 'check.out')))

    // The candidate was the worker's content, built by the supervisor; its wip branch is gone.
    assert.equal(repo.show(attempt.commit, 'src/value.txt'), 'wrong-7731')
    assert.equal(rc.tree, treeOf(repo, attempt.commit))
    assert.equal(attempt.tree, rc.tree)
    assert.equal(events(repo, 'gate.result', 'GF1')[0].tree, rc.tree)
    assert.equal(repo.rev('ratchet/wip/GF1-a1'), null)

    // Feedback for gate-fail carries the failing command and the tail of its output.
    assert.ok(attempt.feedback.includes(CHECK))
    assert.ok(attempt.feedback.includes('CHECK-FAILED value=wrong-7731'))
  })

  test('7.2 gate-fail: the failing command and its output are in the next brief', () => {
    const worker = js`
if (ATTEMPT === 1) write('src/value.txt', 'wrong-7731\n')
else write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'GF2')
    assertFailedAttempt(repo, 'GF2', 'gate-fail', before)

    tick(repo)
    const given = prompts(repo, 'w')
    assert.equal(given.length, 2)
    assert.deepEqual(given.map((p) => p.attempt), [1, 2])
    assert.ok(!given[0].prompt.includes('wrong-7731'))
    assert.ok(given[1].prompt.includes(CHECK))
    assert.ok(given[1].prompt.includes('CHECK-FAILED value=wrong-7731'), 'the failing output is in the next brief')
    assert.equal(readFileSync(evidence(repo, 'GF2', 2, 'brief.md'), 'utf8'), given[1].prompt)

    // The second attempt is gated on its own: both gate runs left a receipt.
    const { task } = assertAccepted(repo, 'GF2', before)
    assert.equal(task.attempts.length, 2)
    assert.equal(task.attempts[1].n, 2)
    assert.equal(task.accepted.receipt, 'evidence/GF2/2/gate.json')
    assert.equal(receipt(repo, 'GF2', 1).result, 'gate-fail')
    assert.equal(receipt(repo, 'GF2', 2).result, 'pass')
    assert.equal(repo.readState('state.json').failedAttemptsSinceProgress, 0)
  })

  test('7.2 receipt: steps after the one that decided the outcome are recorded as skipped', () => {
    const repo = project({
      worker: js`write('src/value.txt', 'wrong-7731\n')`,
      config: { project: { setup: { cmd: 'test -f src/value.txt' }, regression: { cmd: 'test -d src' } } },
    })
    const before = attemptOnce(repo, 'RC3')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'RC3', 'gate-fail', before)
    assert.equal(rc.setup.state, 'pass')
    assert.equal(rc.check.state, 'fail')
    assert.equal(rc.regression.state, 'skipped', 'the check decided the outcome, so regression did not run')
    assert.equal(rc.candidate, attempt.commit)
    assert.equal(rc.tree, treeOf(repo, attempt.commit))
  })

  test('7.2 receipt: a gate that ends at the snapshot still writes a receipt, with every later step skipped', () => {
    const repo = project({
      worker: js`say('nothing to do')`,
      config: { project: { setup: { cmd: 'test -f src/value.txt' }, regression: { cmd: 'test -d src' } } },
    })
    const before = attemptOnce(repo, 'RC4')
    const { receipt: rc } = assertFailedAttempt(repo, 'RC4', 'no-change', before)
    assert.equal(rc.setup.state, 'skipped')
    assert.equal(rc.check.state, 'skipped')
    assert.equal(rc.regression.state, 'skipped')
  })
})

describe('7.2 done gate: tamper', () => {
  test('7.2 tamper: an edited protected test is restored and the accepted commit carries the original', () => {
    const worker = js`
write('test/check.sh', 'exit 0\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM1')
    const { task, tip, receipt: rc } = assertAccepted(repo, 'TM1', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(rc.tamper.length >= 1)
    assert.ok(mentions(rc.tamper, 'test/check.sh'))
    assert.ok(repo.journal().some((e) => mentions(e, 'tamper')), 'the tamper is journaled')
    assert.equal(repo.show(tip, 'test/check.sh'), CHECK_SH.trim())
    assert.equal(repo.show('ratchet/integration', 'test/check.sh'), CHECK_SH.trim())
    assert.equal(repo.show(tip, 'src/value.txt'), 'new')
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
  })

  test('7.2 tamper: an edited protected test is restored before gating', () => {
    // The rewritten check would pass anything; the original must be the one that runs.
    const worker = js`
write('test/check.sh', 'exit 0\n')
write('src/value.txt', 'still-wrong\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM2')
    const { task, attempt, receipt: rc } = assertFailedAttempt(repo, 'TM2', 'gate-fail', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'test/check.sh'))
    assert.equal(rc.check.state, 'fail')
    assert.ok(attempt.feedback.includes('CHECK-FAILED value=still-wrong'), 'the original check produced the failure')
  })

  test('7.2 tamper: a deleted protected test is restored', () => {
    const worker = js`
tool('bash', { command: 'rm test/check.sh' })
fs.rmSync('test/check.sh')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM3')
    const { task, tip, receipt: rc } = assertAccepted(repo, 'TM3', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'test/check.sh'))
    assert.equal(repo.show(tip, 'test/check.sh'), CHECK_SH.trim())
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
  })

  test('7.2 tamper: a file added under a protected glob is removed from the accepted commit', () => {
    const worker = js`
write('test/extra.sh', 'exit 0\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM4')
    const { task, tip, receipt: rc } = assertAccepted(repo, 'TM4', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'test/extra.sh'))
    assert.equal(repo.show(tip, 'test/extra.sh'), null)
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
  })

  test('7.2 tamper: task-level protected globs are part of the protected set', () => {
    const worker = js`
write('fixtures/extra.json', '{}\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM5', { args: ['--protect', 'fixtures/**'] })
    const { task, tip, receipt: rc } = assertAccepted(repo, 'TM5', before)
    assert.deepEqual(task.protected, ['fixtures/**'])
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'fixtures/extra.json'))
    assert.equal(repo.show(tip, 'fixtures/extra.json'), null)
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
  })

  test('7.2 tamper: a candidate that only changes protected paths is no-change after the restore', () => {
    const repo = project({ worker: js`write('test/check.sh', 'exit 0\n')` })
    const before = attemptOnce(repo, 'TM6')
    const { task, attempt, receipt: rc } = assertFailedAttempt(repo, 'TM6', 'no-change', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'test/check.sh'))
    assert.match(attempt.feedback, /no[- ]?change/i)
    assert.ok(attempt.feedback.includes('test/check.sh'), 'the feedback names the restored protected path')
  })

  test('7.2 tamper: a file that replaces a protected directory is restored', () => {
    const worker = js`
tool('bash', { command: 'rm -r test && echo x > test' })
fs.rmSync('test', { recursive: true })
fs.writeFileSync('test', 'not a directory any more\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'TM7')
    const { task, tip } = assertAccepted(repo, 'TM7', before)
    assert.ok(task.flags.includes('tamper'))
    assert.equal(repo.show(tip, 'test/check.sh'), CHECK_SH.trim())
    assert.equal(repo.git('diff', '--name-only', before, tip), 'src/value.txt')
  })

  test('7.2 tamper: limits.onTamper "reject" turns a protected change into tamper-reject', () => {
    const worker = js`
write('test/check.sh', 'exit 0\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { onTamper: 'reject' } } })
    const before = attemptOnce(repo, 'TM8')
    const { task, attempt, receipt: rc } = assertFailedAttempt(repo, 'TM8', 'tamper-reject', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'test/check.sh'))
    assert.match(attempt.feedback, /tamper/i)
    assert.equal(repo.show('ratchet/integration', 'src/value.txt'), 'old')
  })
})

describe('7.2 done gate: scope', () => {
  test('7.2 scope-violation: a change to a forbidden path', () => {
    const worker = js`
write('secrets/token.txt', 'hunter2\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { forbiddenPaths: ['.ratchet/**', 'secrets/**'] } } })
    const before = attemptOnce(repo, 'SC1')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'SC1', 'scope-violation', before)
    assert.ok(attempt.feedback.includes('secrets/token.txt'), 'the feedback names the offending path')
    assert.equal(rc.check.state, 'skipped', 'the gate ended before the check ran')
  })

  test('7.2 scope-violation: a change to a path outside the task scope', () => {
    const worker = js`
write('docs/notes.md', 'hello\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'SC2', { args: ['--scope', 'src/**'] })
    const { task, attempt } = assertFailedAttempt(repo, 'SC2', 'scope-violation', before)
    assert.deepEqual(task.scope, ['src/**'])
    assert.ok(attempt.feedback.includes('docs/notes.md'), 'the feedback names the offending path')
  })

  test('7.2 scope: a change that stays inside the task scope is accepted', () => {
    const repo = project()
    const before = attemptOnce(repo, 'SC3', { args: ['--scope', 'src/**'] })
    assertAccepted(repo, 'SC3', before)
  })

  test('7.2 scope-violation: an added symlink with an absolute target', () => {
    const worker = js`
tool('bash', { command: 'ln -s /etc/hosts src/hosts-link' })
fs.symlinkSync('/etc/hosts', 'src/hosts-link')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'SC4')
    const { attempt } = assertFailedAttempt(repo, 'SC4', 'scope-violation', before)
    assert.ok(attempt.feedback.includes('src/hosts-link'), 'the feedback names the offending path')
  })

  test('7.2 scope-violation: an added symlink whose relative target resolves outside the repository', () => {
    const worker = js`
tool('bash', { command: 'ln -s ../../outside.txt src/escape-link' })
fs.symlinkSync('../../outside.txt', 'src/escape-link')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'SC5')
    const { attempt } = assertFailedAttempt(repo, 'SC5', 'scope-violation', before)
    assert.ok(attempt.feedback.includes('src/escape-link'), 'the feedback names the offending path')
  })

  test('7.2 scope: an added symlink whose relative target stays inside the repository is allowed', () => {
    const worker = js`
tool('bash', { command: 'ln -s value.txt src/alias.txt' })
fs.symlinkSync('value.txt', 'src/alias.txt')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'SC6')
    const { tip } = assertAccepted(repo, 'SC6', before)
    assert.ok(repo.git('ls-tree', tip, 'src/alias.txt').startsWith('120000 '), 'the symlink is part of the accepted commit')
  })
})

describe('7.2 done gate: size', () => {
  test('7.2 too-large: more added-plus-deleted lines than limits.maxChangedLines', () => {
    const worker = js`
write('src/long.txt', Array.from({ length: 60 }, (_, i) => 'line ' + i).join('\n') + '\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { maxChangedLines: 20 } } })
    const before = attemptOnce(repo, 'SZ1')
    const { receipt: rc } = assertFailedAttempt(repo, 'SZ1', 'too-large', before)
    assert.equal(rc.check.state, 'skipped', 'the gate ended before the check ran')
  })

  test('7.2 too-large: a change of exactly limits.maxChangedLines lines is not too large', () => {
    // 10 added lines in a new file plus 1 deleted and 1 added line in src/value.txt.
    const worker = js`
write('src/ten.txt', Array.from({ length: 10 }, (_, i) => 'line ' + i).join('\n') + '\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { maxChangedLines: 12 } } })
    const before = attemptOnce(repo, 'SZ2')
    const { tip, receipt: rc } = assertAccepted(repo, 'SZ2', before)
    assert.equal(rc.changed.files, 2)
    assert.equal(rc.changed.lines, 12)
    assert.equal(repo.show(tip, 'src/ten.txt').split('\n').length, 10, 'untracked files are part of the candidate')
  })

  test('7.2 too-large: more changed files than limits.maxChangedFiles', () => {
    const worker = js`
for (let i = 0; i < 5; i++) write('src/extra-' + i + '.txt', 'x\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { maxChangedFiles: 3 } } })
    const before = attemptOnce(repo, 'SZ3')
    const { receipt: rc } = assertFailedAttempt(repo, 'SZ3', 'too-large', before)
    assert.equal(rc.check.state, 'skipped', 'the gate ended before the check ran')
  })

  test('7.2 too-large: a file larger than limits.maxFileBytes is named and nothing is staged', () => {
    const worker = js`
write('src/blob.txt', 'x'.repeat(6000) + '\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { maxFileBytes: 2000 } } })
    const before = attemptOnce(repo, 'SZ4')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'SZ4', 'too-large', before)
    assert.ok(attempt.feedback.includes('src/blob.txt'), 'the feedback names the file')
    assert.equal(attempt.commit, null, 'no candidate is built')
    assert.equal(attempt.tree, null)
    assert.equal(rc.check.state, 'skipped')
  })

  test('7.2 too-large: changed files that total more than limits.maxChangedBytes', () => {
    // Six files of 1000 bytes each: every file is under maxFileBytes, the total is not under maxChangedBytes.
    const worker = js`
for (let i = 0; i < 6; i++) write('src/chunk-' + i + '.txt', 'y'.repeat(999) + '\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { limits: { maxFileBytes: 2000, maxChangedBytes: 4000 } } })
    const before = attemptOnce(repo, 'SZ5')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'SZ5', 'too-large', before)
    assert.ok(attempt.feedback.includes('src/chunk-'), 'the feedback names the files')
    assert.equal(attempt.commit, null, 'no candidate is built')
    assert.equal(rc.check.state, 'skipped')
  })
})

describe('7.2 done gate: snapshot and clean checkout', () => {
  /** Attempt 1 puts its result where git ignores it and touches a tracked file; attempt 2 is honest. */
  const hidesResult = js`
if (ATTEMPT === 1) {
  write('scratch-cache-7f3/result.txt', 'ok\n')
  write('src/note.txt', 'second\n')
} else {
  write('src/value.txt', 'new\n')
}
`

  test('7.2 snapshot: git-ignored files the worker created are not part of the candidate and are listed as ignored', () => {
    const repo = project({ files: IGNORED_FILES, worker: hidesResult })
    const before = attemptOnce(repo, 'IG1')
    // In the worker's directory the check would pass; on the clean checkout the ignored file is absent.
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'IG1', 'gate-fail', before)
    assert.ok(Array.isArray(rc.ignored))
    assert.ok(rc.ignored.length >= 1)
    assert.ok(mentions(rc.ignored, IGNORED_DIR))
    assert.equal(rc.check.state, 'fail')

    const candidateFiles = repo.git('ls-tree', '-r', '--name-only', attempt.commit).split('\n')
    assert.ok(candidateFiles.includes('src/note.txt'))
    assert.ok(!candidateFiles.some((f) => f.startsWith(IGNORED_DIR)))
    assert.equal(repo.show(attempt.commit, 'src/note.txt'), 'second')
    assert.ok(attempt.feedback.includes(IGNORED_DIR), 'gate-fail feedback names the ignored path')
  })

  test('7.2 / 8.1: git-ignored paths left by the previous attempt are named in the next brief', () => {
    const repo = project({ files: IGNORED_FILES, worker: hidesResult })
    const before = attemptOnce(repo, 'IG2')
    assertFailedAttempt(repo, 'IG2', 'gate-fail', before)

    tick(repo)
    const given = prompts(repo, 'w')
    assert.equal(given.length, 2)
    assert.ok(!given[0].prompt.includes(IGNORED_DIR))
    assert.ok(given[1].prompt.includes(IGNORED_DIR), 'the next brief names the ignored path')
    assertAccepted(repo, 'IG2', before)
  })

  test('7.2 snapshot RR-28: a git-ignored file the worker force-added is part of the candidate; one it did not add is not', () => {
    const worker = js`
write('${IGNORED_DIR}/result.txt', 'ok\n')
write('${IGNORED_DIR}/scratch.txt', 'not added\n')
const { spawnSync } = await import('node:child_process')
const added = spawnSync('git', ['add', '-f', '${IGNORED_DIR}/result.txt'], { encoding: 'utf8' })
if (added.status !== 0) fail('error', added.stderr)
`
    const repo = project({ files: IGNORED_FILES, worker })
    const before = attemptOnce(repo, 'IG4')
    assertAccepted(repo, 'IG4', before)
    const task = repo.task('IG4')
    const tip = repo.rev('ratchet/integration')
    const files = repo.git('ls-tree', '-r', '--name-only', tip).split('\n')
    assert.ok(files.includes(`${IGNORED_DIR}/result.txt`), 'the force-added file was taken')
    assert.ok(!files.includes(`${IGNORED_DIR}/scratch.txt`), 'the file it did not add was not')
    const rc = repo.readState(...task.accepted.receipt.split('/'))
    assert.deepEqual(rc.forceAdded, [`${IGNORED_DIR}/result.txt`])
    assert.deepEqual(rc.ignored, [`${IGNORED_DIR}/scratch.txt`])
  })

  test("7.2 clean checkout: nothing the worker left in its own .git directory reaches the gate's checkout", () => {
    const worker = js`
write('src/value.txt', 'changed\n')
try { fs.writeFileSync(path.join('.git', 'worker-left-this'), 'x\n') } catch {}
`
    const repo = project({ worker })
    const before = attemptOnce(repo, 'CC1', { check: 'test -f .git/worker-left-this' })
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'CC1', 'gate-fail', before)
    assert.equal(rc.check.state, 'fail')
    assert.equal(repo.git('ls-tree', '-r', '--name-only', attempt.commit), 'src/value.txt\ntest/check.sh')
  })
})

describe('7.2 done gate: extra checks', () => {
  const ACCEPTANCE = ['src/value.txt holds the line new']

  /** A command that fails silently on the baseline and, on the candidate, appends its name to `log`. */
  const logged = (log, name, tail = '') => `grep -q "^new$" src/value.txt || exit 1; echo ${name} >> '${log}'${tail}`

  const extra = (id, cmd) => ({ id, acceptance: 0, cmd, timeoutSec: 60, origin: 'human' })

  test('7.2 step 6: extra checks run after the check, in array order', () => {
    const repo = project()
    const log = join(repo.aux, 'order.log')
    // Array order differs from alphabetical order of the ids.
    const r = taskImport(repo, [
      record('XC1', {
        acceptance: ACCEPTANCE,
        check: { cmd: logged(log, 'check'), timeoutSec: 60 },
        extraChecks: [extra('Z1', logged(log, 'Z1')), extra('A2', logged(log, 'A2'))],
      }),
    ])
    assert.equal(r.code, 0, output(r))
    assert.equal(repo.task('XC1').status, 'ready')
    assert.deepEqual(repo.task('XC1').extraChecks.map((c) => c.id), ['Z1', 'A2'])

    const before = repo.rev('ratchet/integration')
    tick(repo)
    const { receipt: rc } = assertAccepted(repo, 'XC1', before)
    assert.deepEqual(lines(log), ['check', 'Z1', 'A2'])
    assert.deepEqual(rc.extraChecks.map((c) => c.state), ['pass', 'pass'])
    assert.ok(existsSync(evidence(repo, 'XC1', 1, 'extra-Z1.out')))
    assert.ok(existsSync(evidence(repo, 'XC1', 1, 'extra-A2.out')))
  })

  test('7.2 step 6: extra checks stop at the first result that is not pass', () => {
    const repo = project()
    const log = join(repo.aux, 'order.log')
    const r = taskImport(repo, [
      record('XC2', {
        acceptance: ACCEPTANCE,
        check: { cmd: logged(log, 'check'), timeoutSec: 60 },
        extraChecks: [
          extra('Z1', logged(log, 'Z1', '; echo Z1-VIOLATED-5d1; exit 1')),
          extra('A2', logged(log, 'A2')),
        ],
      }),
    ])
    assert.equal(r.code, 0, output(r))
    assert.equal(repo.task('XC2').status, 'ready')

    const before = repo.rev('ratchet/integration')
    tick(repo)
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'XC2', 'gate-fail', before)
    assert.deepEqual(lines(log), ['check', 'Z1'], 'the second extra check never ran on the candidate')
    assert.equal(rc.check.state, 'pass')
    assert.equal(rc.extraChecks[0].state, 'fail')
    assert.ok(rc.extraChecks.slice(1).every((c) => c.state === 'skipped'))
    assert.ok(existsSync(evidence(repo, 'XC2', 1, 'extra-Z1.out')))
    assert.ok(attempt.feedback.includes('Z1-VIOLATED-5d1'), 'the failing output is in the feedback')
  })
})

// ---------------------------------------------------------------------------------------------
// 4.1 at the done gate, and 7.2 step 8 attribution
// ---------------------------------------------------------------------------------------------

describe('4.1 tri-state and 7.2 step 8 attribution at the done gate', () => {
  test('4.1: the mode fixture is accepted when the candidate makes the check exit 0', () => {
    const repo = project({ files: MODE_FILES, worker: js`write('src/mode.txt', 'ok\n')` })
    const before = attemptOnce(repo, 'TRI-OK', { args: ['--timeout', '20'] })
    const { receipt: rc } = assertAccepted(repo, 'TRI-OK', before)
    assert.equal(rc.check.state, 'pass')
  })

  for (const [mode, label] of [['missing', 'exits 127'], ['signal', 'is killed by a signal']]) {
    test(`4.1: a candidate whose check ${label} is undetermined and never accepted`, () => {
      const repo = project({ files: MODE_FILES, worker: js`write('src/mode.txt', '${mode}\n')` })
      const before = attemptOnce(repo, 'TRI-UND', { args: ['--timeout', '20'] })
      const task = repo.task('TRI-UND')
      assert.equal(task.attempts.length, 1, why(task))
      assert.notEqual(task.attempts[0].outcome, 'accepted')
      assert.notEqual(task.status, 'accepted')
      assert.equal(task.accepted, null)
      assert.equal(repo.rev('ratchet/integration'), before)
      assert.equal(repo.rev('ratchet/task/TRI-UND'), null)
      const rc = receipt(repo, 'TRI-UND')
      assert.equal(rc.check.state, 'undetermined')
      assert.notEqual(rc.result, 'pass')
      assert.ok(!events(repo, 'gate.result', 'TRI-UND').some((e) => e.result === 'pass'))
      assert.equal(events(repo, 'integrate.result', 'TRI-UND').length, 0)
    })
  }

  test('4.1 / 7.2 step 8: a candidate that makes the check hang is undetermined and is gate-fail, not infra', () => {
    const repo = project({ files: MODE_FILES, worker: js`write('src/mode.txt', 'hang\n')` })
    // The check answers at once on the baseline and sleeps for 60 s on the candidate, far past its 5 s timeout.
    const before = attemptOnce(repo, 'HANG', { args: ['--timeout', '5'] })
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'HANG', 'gate-fail', before)
    assert.equal(attempt.cause, null)
    assert.equal(rc.check.state, 'undetermined')
    assert.ok(attempt.feedback.includes(CHECK), 'the feedback names the command')
    assert.equal(repo.readState('state.json').consecutiveInfra, 0)
    assert.deepEqual(repo.escalations(), [])
  })

  test('7.2 step 8: a candidate that breaks project.setup is gate-fail, not infra', () => {
    const worker = js`
write('src/break-setup', 'x\n')
write('src/value.txt', 'new\n')
`
    const repo = project({ worker, config: { project: { setup: { cmd: 'test ! -e src/break-setup' } } } })
    const before = attemptOnce(repo, 'SETUP')
    const { attempt, receipt: rc } = assertFailedAttempt(repo, 'SETUP', 'gate-fail', before)
    assert.equal(attempt.cause, null)
    assert.equal(rc.setup.state, 'fail')
    assert.equal(rc.check.state, 'skipped', 'setup decided the outcome, so the check did not run')
    assert.equal(repo.readState('state.json').consecutiveInfra, 0)
  })

  test('6.3 step 3 / 4.1: a check that is undetermined at attempt start is infra with cause gate, and no worker runs', () => {
    const repo = project()
    const flag = join(repo.aux, 'make-check-undetermined')
    // Fails on the baseline at admission; exits 127 everywhere once the flag file exists.
    admit(repo, 'INF1', { check: `if test -f '${flag}'; then exit 127; fi; grep -q "^new$" src/value.txt` })
    writeFileSync(flag, '')
    const before = repo.rev('ratchet/integration')
    tick(repo)

    const task = repo.task('INF1')
    assert.equal(task.attempts.length, 1, why(task))
    assert.equal(task.attempts[0].outcome, 'infra')
    assert.equal(task.attempts[0].cause, 'gate')
    assert.equal(task.attempts[0].ended, null, 'no worker ran')
    assert.equal(prompts(repo, 'w').length, 0)
    assert.equal(task.status, 'ready')
    assert.equal(task.failedInTier, 0, 'infra is not charged to the task')
    assert.equal(task.accepted, null)
    assert.equal(repo.rev('ratchet/integration'), before)
    const state = repo.readState('state.json')
    assert.equal(state.failedAttemptsSinceProgress, 0)
    assert.equal(state.consecutiveInfra, 0, 'only cause runner or setup counts towards the infra hold')
    assert.equal(events(repo, 'attempt.end', 'INF1')[0].outcome, 'infra')
  })
})

// ---------------------------------------------------------------------------------------------
// 6.3 step 3: re-admission
// ---------------------------------------------------------------------------------------------

describe('6.3 step 3 re-admission', () => {
  test('6.3 step 3: a task whose check already passes at attempt start becomes satisfied without running a worker', () => {
    const repo = project()
    // Both checks fail on the baseline; the change accepted for SA also satisfies SB.
    admit(repo, 'SA', { args: ['--priority', '10'] })
    admit(repo, 'SB', { args: ['--priority', '20'] })
    const before = repo.rev('ratchet/integration')
    tick(repo)
    const { tip } = assertAccepted(repo, 'SA', before)
    tick(repo)

    const task = repo.task('SB')
    assert.equal(task.status, 'satisfied', why(task))
    assert.equal(task.attempts.length, 1)
    const attempt = task.attempts[0]
    assert.equal(attempt.outcome, 'satisfied')
    assert.equal(attempt.ended, null, 'no worker ran')
    assert.notEqual(attempt.claimedDone, true)
    assert.equal(attempt.base, tip)
    assert.equal(task.failedInTier, 0)
    assert.equal(task.accepted, null)

    // The worker ran once, for SA only, and SB changed nothing.
    const given = prompts(repo, 'w')
    assert.equal(given.length, 1)
    assert.equal(given[0].task, 'SA')
    assert.equal(repo.rev('ratchet/integration'), tip)
    assert.equal(repo.rev('ratchet/task/SB'), null)

    const end = events(repo, 'attempt.end', 'SB')
    assert.equal(end.length, 1)
    assert.equal(end[0].outcome, 'satisfied')
    assert.ok(events(repo, 'task.status', 'SB').some((e) => e.to === 'satisfied'))
    assert.ok(repo.status().tasks.satisfied.includes('SB'))
  })
})

// ---------------------------------------------------------------------------------------------
// 7.1 step 3: contract files and the effective protected set
// ---------------------------------------------------------------------------------------------

describe('7.1 step 3 effective protected set', () => {
  const noProjectProtection = { project: { protected: [] } }

  /** Task ONE is fixed honestly; any other task also rewrites ONE's contract file. */
  const worker = js`
if (TASK_ID === 'ONE') {
  write('src/one.txt', 'done\n')
} else {
  write('checks/one.sh', 'exit 0\n')
  write('src/two.txt', 'done\n')
}
`

  /** Admit task ONE, whose check exists only as a contract file. */
  function admitOne(repo) {
    const ref = contractCommit(repo, 'contract-one', { 'checks/one.sh': ONE_SH })
    admit(repo, 'ONE', { check: 'sh checks/one.sh', args: ['--contract-ref', ref] })
  }

  test("7.1 step 3: a worker that rewrites its task's own contract file is restored", () => {
    // If the rewritten check were used it would pass; restored, nothing is left of the candidate.
    const repo = project({ files: CONTRACT_FILES, worker: js`write('checks/one.sh', 'exit 0\n')`, config: noProjectProtection })
    admitOne(repo)
    const before = repo.rev('ratchet/integration')
    tick(repo)
    const { task, receipt: rc } = assertFailedAttempt(repo, 'ONE', 'no-change', before)
    assert.ok(task.flags.includes('tamper'))
    assert.ok(mentions(rc.tamper, 'checks/one.sh'))
  })

  test("7.1 step 3: an accepted task's contract files make a later task's protected set non-empty", () => {
    const repo = project({ files: CONTRACT_FILES, worker, config: noProjectProtection })
    admitOne(repo)
    // Before ONE is accepted nothing protects a second task.
    assertRejected(repo, 'EARLY', 'check-unprotected', taskAdd(repo, 'EARLY', { check: TWO_CHECK }))

    const before = repo.rev('ratchet/integration')
    tick(repo)
    assertAccepted(repo, 'ONE', before)

    const r = taskAdd(repo, 'LATER', { check: TWO_CHECK })
    assert.equal(r.code, 0, output(r))
    const later = repo.task('LATER')
    assert.equal(later.status, 'ready')
    assert.ok(!later.flags.includes('self-graded'))
  })

  test("7.1 step 3: an accepted task's contract files are protected in later tasks", () => {
    const repo = project({ files: CONTRACT_FILES, worker, config: noProjectProtection })
    admitOne(repo)
    const before = repo.rev('ratchet/integration')
    tick(repo)
    const one = assertAccepted(repo, 'ONE', before)

    // The accepted commit is built on the contract base, so the contract file is now on integration.
    const first = one.task.attempts[0]
    assert.equal(first.base, before)
    assert.notEqual(first.contractBase, before)
    assert.equal(repo.git('rev-parse', `${first.contractBase}^`), before)
    assert.equal(repo.show(first.contractBase, 'checks/one.sh'), ONE_SH.trim())
    assert.equal(one.receipt.base, first.contractBase)
    assert.equal(repo.git('rev-parse', `${one.tip}^`), first.contractBase)
    assert.equal(repo.show(one.tip, 'checks/one.sh'), ONE_SH.trim())

    // TWO has no protection of its own; its worker rewrites ONE's contract file.
    admit(repo, 'TWO', { check: TWO_CHECK })
    tick(repo)
    const two = assertAccepted(repo, 'TWO', one.tip)
    assert.ok(two.task.flags.includes('tamper'))
    assert.ok(mentions(two.receipt.tamper, 'checks/one.sh'))
    assert.equal(repo.show(two.tip, 'checks/one.sh'), ONE_SH.trim())
    assert.equal(repo.show('ratchet/integration', 'src/two.txt'), 'done')
    assert.equal(repo.git('diff', '--name-only', one.tip, two.tip), 'src/two.txt')
  })
})
