/**
 * Review finding integration-recovery-2: a deleted integration branch makes every tick exit 3 before
 * the lock, so the ref check of tick step 3 never runs.
 *
 * DESIGN.md section 7.5 (Ref check): "At tick step 3 and immediately before every advance,
 * `refs/heads/<integrationBranch>` MUST equal `state.integration` ... A difference is an integrity
 * violation (`HALT`, escalation), never a new base."
 * Section 6.1 step 3: "On a mismatch: create `HALT`, journal `integrity.violation`, open an escalation,
 * notify, exit 2."
 * Section 11 lists the exit-3 refusals; a missing integration branch is not among them (SPEC-ISSUES E1-17
 * added it for a project that was never initialised).
 *
 * After `init` the state records the integration tip. When the human merges `ratchet/integration` into
 * main and deletes the merged branch (`git branch -d`, or any delete-merged-branches clean-up), the
 * ref no longer equals `state.integration`. Today `runTick` refuses in `preflight` (src/tick.mjs) before
 * the lock, with exit 3: no `HALT`, no `integrity.violation`, no escalation, no notification, nothing in
 * the journal. Under a timer every later tick does the same, and nothing the human watches changes.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const INTEGRATION = 'refs/heads/ratchet/integration'

function expectExit(r, code, what) {
  assert.equal(r.code, code, `${what}: expected exit ${code}, got ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
}

const journalOf = (repo, type) => repo.journal().filter((e) => e.type === type)
const stateOf = (repo) => repo.readState('state.json')
const notifyLog = (repo) => join(repo.aux, 'notify.log')
const notifications = (repo) => (existsSync(notifyLog(repo)) ? readFileSync(notifyLog(repo), 'utf8').split('\n').filter(Boolean) : [])

/**
 * Two ready tasks, `fix` and `two`, one attempt per tick. The first tick accepts `fix`; the human then
 * merges the integration branch into main and deletes the merged branch.
 */
function acceptedThenBranchDeleted() {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/fix.txt': 'broken\n', 'src/two.txt': 'broken\n' } })
  const runner = agent(repo, 'w', FIX)
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'] },
      runners: { w: runner },
      tick: { maxAttempts: 1 },
      notify: { cmd: `echo "$RATCHET_EVENT" >> "${notifyLog(repo)}"` },
    },
  })
  for (const id of ['fix', 'two']) {
    expectExit(repo.run(['task', 'add', '--id', id, '--title', id, '--goal', `src/${id}.txt reads fixed`, '--check', `grep -qx fixed src/${id}.txt`]), 0, `task add ${id}`)
  }
  expectExit(repo.run(['tick']), 0, 'the first tick')
  assert.equal(repo.task('fix').status, 'accepted')
  assert.equal(repo.task('two').status, 'ready')
  const tip = repo.rev('ratchet/integration')
  assert.equal(stateOf(repo).integration, tip, 'the state records the integration tip')

  // The human merges the accepted work and deletes the merged branch, as branch clean-up does.
  repo.git('merge', '-q', '--ff-only', 'ratchet/integration')
  repo.git('branch', '-d', 'ratchet/integration')
  assert.equal(repo.rev('ratchet/integration'), null)
  return { repo, tip }
}

test('7.5 / 6.1 step 3: a tick that finds the recorded integration branch deleted halts as an integrity violation', async () => {
  const { repo, tip } = acceptedThenBranchDeleted()
  const events = repo.journal().length
  const notified = notifications(repo).length

  const r = repo.run(['tick'])
  const why = JSON.stringify({
    code: r.code,
    stderr: r.stderr.trim().split('\n').slice(0, 3),
    journalAdded: repo.journal().slice(events).map((e) => e.type),
    halt: existsSync(repo.state('HALT')),
    escalations: repo.escalations().map((e) => [e.id, e.kind, e.status]),
    notified: notifications(repo).slice(notified),
  }, null, 1)

  expectExit(r, 2, `section 6.1 step 3: a ref mismatch halts the supervisor with exit 2, not a pre-lock refusal\n${why}`)
  assert.ok(existsSync(repo.state('HALT')), `HALT is created\n${why}`)
  const violations = journalOf(repo, 'integrity.violation')
  assert.equal(violations.length, 1, `integrity.violation is journaled\n${why}`)
  assert.ok(violations[0].paths.includes(INTEGRATION), `the violation names the integration branch\n${why}`)
  const open = repo.escalations().filter((e) => e.status === 'open' && e.kind === 'integrity')
  assert.equal(open.length, 1, `one integrity escalation is open\n${why}`)
  assert.ok(notifications(repo).length > notified, `notify.cmd ran\n${why}`)

  // Never a new base: the supervisor did not recreate or move the branch, and the state still names the old tip.
  assert.equal(repo.rev('ratchet/integration'), null, 'ratchet does not recreate the branch on its own')
  assert.equal(stateOf(repo).integration, tip)
  assert.equal(repo.task('two').status, 'ready', 'no attempt started')
})

test('7.5: once the human restores the branch and unhalts, ticks run again', async () => {
  const { repo, tip } = acceptedThenBranchDeleted()

  const halted = repo.run(['tick'])
  expectExit(halted, 2, 'the tick that finds the branch deleted')
  // A second tick must not be another silent refusal either: HALT now explains it (tick.skipped, exit 2).
  const again = repo.run(['tick'])
  expectExit(again, 2, 'the tick after the halt')
  assert.ok(journalOf(repo, 'tick.skipped').length >= 1, 'the halted tick is journaled as skipped')

  repo.git('branch', 'ratchet/integration', tip)
  expectExit(repo.run(['unhalt']), 0, 'unhalt')
  expectExit(repo.run(['tick']), 0, 'the tick after the branch was restored')
  assert.equal(repo.task('two').status, 'accepted', 'the ready task runs once the branch is back')
})
