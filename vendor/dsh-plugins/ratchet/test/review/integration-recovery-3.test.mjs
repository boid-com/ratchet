/**
 * Review finding integration-recovery-3: `blocked`/`failed` is written before its escalation, with
 * fallible steps in between and no repair.
 *
 * DESIGN.md section 5.2: `blocked` means "Needs a human decision (an escalation is open)" and `failed`
 * means "Attempts exhausted on every tier (an escalation is open)". Section 6.3 (Counting): a
 * `verify-fail` that finds `verifyRounds == verification.maxRounds` "sets the task `blocked` with a
 * `verify-disputed` escalation". Section 6.2: a `ready` task with a dead dependency "becomes `blocked`
 * ... and one escalation". Section 9.7: "Opening one runs `notify.cmd`".
 *
 * The code writes the status first and opens the escalation afterwards. Anything that stops the
 * supervisor in between (a git failure that is thrown, a SIGKILL) leaves the task `blocked` with no
 * escalation, and no later tick repairs it: recovery only looks at `running` tasks and the dead-dependency
 * sweep only at `ready`/`proposed` ones.
 *
 * Test 1 needs no crash: a late verification that ends in `verify-fail` at `maxRounds` blocks the task,
 * then deletes the wip branch; a held `packed-refs.lock` (another git process of the human, or a stale
 * lock) makes that deletion fail, E_GIT ends the tick, and the escalation is never opened.
 *
 * Test 2 simulates the crash of scenario 1 at the one point a test can reach from outside: `notify.cmd`
 * of the first dead-dependency escalation SIGKILLs the supervisor (as an OOM kill or power loss would at
 * that moment). The sweep had already moved both dependents to `blocked`; the second one never gets its
 * escalation.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, configure, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const js = (value) => JSON.stringify(value)
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)
const output = (r) => `exit ${r.code} signal ${r.signal}\n${r.stdout}\n${r.stderr}`
const shq = (s) => `'${s.replaceAll("'", "'\\''")}'`

/** Every open escalation about one task. */
const openFor = (repo, taskId) => repo.escalations().filter((e) => e.status === 'open' && e.taskId === taskId)

function snapshot(repo, ids) {
  return JSON.stringify({
    tasks: ids.map((id) => {
      const t = repo.task(id)
      return { id, status: t.status, statusReason: t.statusReason, verifyRounds: t.verifyRounds, attempts: t.attempts.map((a) => [a.n, a.outcome]) }
    }),
    escalations: repo.escalations().map((e) => ({ id: e.id, kind: e.kind, taskId: e.taskId, status: e.status })),
    tickErrors: repo.journal().filter((e) => e.type === 'tick.error').map((e) => `${e.step}: ${e.message}`),
    halted: existsSync(repo.state('HALT')),
  }, null, 1)
}

// ---------------------------------------------------------------------------------------------------
// Test 1: late verify-fail at maxRounds, then a failing wip-branch deletion
// ---------------------------------------------------------------------------------------------------

const TASK = 'add'
const BASE_FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}
/** Passes the check (add(1, 2) is 3) and breaks the second acceptance statement. */
const BAD = 'export function add(a, b) { return Math.abs(a) + Math.abs(b) }\n'
const PROBE = [
  "import { add } from './src/add.mjs'",
  'const got = add(-1, -1)',
  'if (got !== -2) {',
  "  console.log('RATCHET-VIOLATION: input add(-1,-1); expected -2; observed ' + got)",
  '  process.exitCode = 1',
  '}',
  '',
].join('\n')
const CE_NEG = { title: 'negative operands', acceptance: 1, cmd: `${NODE} probe-neg.mjs`, timeoutSec: 30, files: { 'probe-neg.mjs': PROBE } }

/** First call: no verdict (undetermined, the task is held `gated`). Later calls: a reproducible counterexample. */
const VERIFIER = `
const step = bump('real')
if (step === 1) {
  say('I looked around and wrote no verdict.')
} else {
  out('verdict', ${js({ verdict: 'fail', counterexamples: [CE_NEG], ambiguities: [] })})
}
`

test('6.3/5.2: a late verify-fail at maxRounds whose wip-branch deletion fails leaves the task blocked with no escalation, for good', () => {
  const repo = makeRepo({ files: BASE_FILES })
  const notifyLog = join(repo.aux, 'notify.log')
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], verifier: 'v' },
      runners: {
        w: agent(repo, 'w', `write('src/add.mjs', ${js(BAD)})`),
        v: agent(repo, 'v', VERIFIER),
      },
      verification: { mode: 'required', maxRounds: 0 },
      tick: { maxAttempts: 1 },
      notify: { cmd: `printf '%s %s\\n' "$RATCHET_EVENT" "$RATCHET_MESSAGE" >> ${shq(notifyLog)}` },
    },
  })
  let r = repo.run(['task', 'add', '--id', TASK, '--title', 'Implement add', '--goal', 'add(a, b) returns the sum',
    '--check', `${NODE} test/add.check.mjs`, '--accept', 'add(1, 2) returns 3', '--accept', 'add(-1, -1) returns -2'])
  assert.equal(r.code, 0, `task add: ${output(r)}`)

  // Tick 1: the worker's candidate passes the done gate; the verifier writes no verdict: gated.
  r = repo.run(['tick'])
  assert.equal(r.code, 0, `tick 1: ${output(r)}`)
  assert.equal(repo.task(TASK).status, 'gated', snapshot(repo, [TASK]))
  assert.notEqual(repo.rev(`ratchet/wip/${TASK}-a1`), null)

  // Another git process in the project repository holds packed-refs.lock (git gc, git pack-refs, an IDE,
  // or a lock a killed git left behind). Creating refs still works; deleting one does not.
  const lock = join(repo.dir, '.git', 'packed-refs.lock')
  writeFileSync(lock, '')

  // Tick 2: late verification reproduces the counterexample; verifyRounds (0) == maxRounds (0), so the
  // task becomes blocked and a verify-disputed escalation is due. The wip-branch deletion fails.
  r = repo.run(['tick'])
  const tick2 = output(r)

  // The other git process finishes.
  rmSync(lock, { force: true })

  // Later ticks run normally.
  for (let i = 3; i <= 4; i++) {
    r = repo.run(['tick'])
    assert.equal(r.code, 0, `tick ${i}: ${output(r)}`)
  }

  const why = `${snapshot(repo, [TASK])}\ntick 2: ${tick2}\nnotify.log:\n${existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8') : '(none)'}`
  const task = repo.task(TASK)
  assert.equal(task.status, 'blocked', why)
  assert.equal(task.statusReason, 'verify-disputed', why)
  const open = openFor(repo, TASK)
  assert.ok(open.length >= 1, `section 5.2: a blocked task has an open escalation; section 6.3: verify-fail at maxRounds opens verify-disputed\n${why}`)
  assert.equal(open[0].kind, 'verify-disputed', why)
})

// ---------------------------------------------------------------------------------------------------
// Test 2: SIGKILL inside the dead-dependency sweep, between the status writes and the escalations
// ---------------------------------------------------------------------------------------------------

test('6.2/5.2: a supervisor killed during the dead-dependency sweep leaves a blocked dependent with no escalation, and no later tick opens it', () => {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/x.txt': 'x\n' } })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', "write('src/x.txt', 'y\\n')") },
    },
  })
  const add = (id, deps = []) => {
    const r = repo.run(['task', 'add', '--id', id, '--title', id, '--goal', `src/${id}.txt exists`, '--check', `test -f src/${id}.txt`, ...deps.flatMap((d) => ['--dep', d])])
    assert.equal(r.code, 0, `task add ${id}: ${output(r)}`)
  }
  add('dep')
  add('a', ['dep'])
  add('b', ['dep'])
  let r = repo.run(['task', 'reject', 'dep'])
  assert.equal(r.code, 0, `task reject: ${output(r)}`)
  assert.equal(repo.task('dep').status, 'superseded')

  // The first notification kills the supervisor with SIGKILL (standing in for an OOM kill or a power
  // loss at that moment); later notifications do nothing.
  const mark = join(repo.aux, 'killed-once')
  configure(repo, { notify: { cmd: `if [ ! -e ${shq(mark)} ]; then : > ${shq(mark)}; kill -9 $PPID; fi` } })

  r = repo.run(['tick'])
  assert.equal(r.signal, 'SIGKILL', `tick 1 is killed by the first notification: ${output(r)}`)

  for (let i = 2; i <= 3; i++) {
    r = repo.run(['tick'])
    assert.equal(r.code, 0, `tick ${i}: ${output(r)}`)
  }

  const why = snapshot(repo, ['dep', 'a', 'b'])
  for (const id of ['a', 'b']) {
    assert.equal(repo.task(id).status, 'blocked', why)
    assert.equal(repo.task(id).statusReason, 'dependency-superseded', why)
  }
  for (const id of ['a', 'b']) {
    assert.equal(openFor(repo, id).length, 1, `section 6.2: blocked task ${id} has one escalation; section 5.2: blocked means an escalation is open\n${why}`)
  }
})
