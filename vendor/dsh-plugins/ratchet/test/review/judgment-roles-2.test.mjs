/**
 * Review finding judgment-roles-2: under `plan.approval: "contract-gate"`, a plan whose admission was
 * interrupted leaves its planned tasks `proposed` for ever. `submitTasks` stores every planned task as
 * `proposed` first and gates them one by one; an interruption (here `ratchet halt` while the first task's
 * fail-first check runs) throws `E_ABORTED` and leaves every task ungated. Nothing in the tick gates a
 * `proposed` task again (only the human's `ratchet task approve` does), `planDue` is false while any task
 * is `proposed`, and `whatIsDue` counts nothing about a `proposed` task as due. So after `ratchet unhalt`
 * every tick is idle: no task runs, no new plan runs, no escalation is opened, nothing is notified.
 *
 * DESIGN.md:
 * - 7.1: "Admitted tasks become `ready` immediately when the task's origin is `human` or `plan.approval`
 *   is `contract-gate`; otherwise they stay `proposed` until `ratchet task approve`."
 * - 7.7: "For each proposed task the supervisor creates a contract commit ..., then runs the contract
 *   gate. ... The rest are `proposed` (or `ready` under `approval: "contract-gate"`)."
 * - 7.7: automatic planning runs only "when no task is `ready`, `running`, `gated` or `proposed`".
 * - 6.1 "Sentinels during a tick": on `HALT` the supervisor stops; `unhalt` lets it work again.
 * - Principle 8 / 9.3: stop rules are code; a loop that can no longer make progress must say so (role
 *   retry cap, escalations), not idle silently.
 *
 * The test passes once the supervisor, under contract-gate approval, either gates the orphaned planned
 * tasks again (they become `ready` or `rejected`) or opens an escalation that names them.
 *
 * Black-box: everything goes through the CLI and the files under .ratchet/.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, counter, initProject, makeRepo, ratchetAsync, waitFor } from '../helpers/kit.mjs'

after(() => cleanup())

test('judgment-roles-2: a plan interrupted during admission under contract-gate approval must not leave its tasks proposed with nothing due and no escalation', async () => {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n' } })
  // The fail-first check of the first planned task is slow the first time it runs (so the operator's
  // HALT lands while the contract gate runs it) and fast afterwards.
  const marker = join(repo.aux, 'admission-started')
  const aCheck = `if [ ! -e '${marker}' ]; then : > '${marker}'; sleep 30; fi\ntest -f src/a.txt\n`
  const plan = {
    tasks: [
      { title: 'add a', goal: 'src/a.txt exists', acceptance: ['src/a.txt exists'], check: { cmd: 'sh test/a.check.sh', timeoutSec: 60 }, contractFiles: ['test/a.check.sh'] },
      { title: 'add b', goal: 'src/b.txt exists', acceptance: ['src/b.txt exists'], check: { cmd: 'sh test/b.check.sh', timeoutSec: 60 }, contractFiles: ['test/b.check.sh'] },
    ],
  }
  const planner = agent(repo, 'p', `bump()
write('test/a.check.sh', ${JSON.stringify(aCheck)})
write('test/b.check.sh', ${JSON.stringify('test -f src/b.txt\n')})
out('plan', ${JSON.stringify(plan)})`)
  const worker = agent(repo, 'w', "bump()\nwrite('src/a.txt', 'a\\n')\nwrite('src/b.txt', 'b\\n')")
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], planner: 'p' },
      runners: { w: worker, p: planner },
      plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */, approval: 'contract-gate' },
    },
  })

  // Tick 1: the ledger is empty, so a plan is due. The planner proposes two tasks; while the contract
  // gate runs the first task's fail-first check, the operator halts the supervisor.
  const first = ratchetAsync(repo, ['tick'])
  await waitFor(() => existsSync(marker), { timeoutMs: 90_000 })
  const halted = repo.run(['halt', 'operator: stop for a moment'])
  assert.equal(halted.code, 0, `ratchet halt: ${halted.stderr}`)
  const stopped = await first.done
  assert.equal(stopped.code, 2, `the halted tick exits 2\n${stopped.stderr}`)
  assert.equal(counter(repo, 'p'), 1, 'the planner ran once')

  const planned = repo.tasks().filter((task) => task.origin === 'planner')
  assert.equal(planned.length, 2, 'both planned tasks were stored before the gate ran')
  assert.deepEqual(planned.map((task) => task.status), ['proposed', 'proposed'], 'the interrupted admission left both planned tasks proposed')
  assert.deepEqual(repo.journal().filter((event) => event.type === 'task.contract'), [], 'no contract-gate verdict was recorded for either task')

  // The operator lets the supervisor work again. Three further ticks.
  const unhalted = repo.run(['unhalt'])
  assert.equal(unhalted.code, 0, `ratchet unhalt: ${unhalted.stderr}`)
  const seqBefore = repo.journal().at(-1).seq
  const codes = []
  for (let i = 0; i < 3; i += 1) codes.push(repo.run(['tick']).code)
  assert.deepEqual(codes, [0, 0, 0])

  const later = repo.journal().filter((event) => event.seq > seqBefore)
  const idleTicks = later.filter((event) => event.type === 'tick.idle').length
  const stuck = repo.tasks().filter((task) => task.origin === 'planner' && task.status === 'proposed').map((task) => task.id)
  const open = repo.escalations().filter((entry) => entry.status === 'open')
  const named = open.filter((entry) => stuck.every((id) => JSON.stringify(entry).includes(id)))
  const checkpoint = existsSync(repo.state('CHECKPOINT.md')) ? readFileSync(repo.state('CHECKPOINT.md'), 'utf8') : ''
  const waitingLine = /Nothing waits for the human\./.test(checkpoint)

  assert.ok(
    stuck.length === 0 || named.length > 0,
    `under plan.approval "contract-gate" the planned tasks ${stuck.join(', ')} are still proposed after 3 ticks, with no contract-gate verdict and no escalation naming them. `
      + `Ticks after unhalt: ${idleTicks} of 3 idle; planner runs: ${counter(repo, 'p')}; worker runs: ${counter(repo, 'w')}; open escalations: ${open.length}; `
      + `checkpoint says "Nothing waits for the human.": ${waitingLine}. The loop is wedged silently.`,
  )
})
