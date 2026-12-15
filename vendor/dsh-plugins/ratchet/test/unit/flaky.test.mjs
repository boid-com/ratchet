/**
 * FLOW.md F8: the flaky ledger. A check that fails and then passes on the supervisor's one rerun is a
 * recorded defect, never a clean pass; a first failure never becomes a pass; only a check with an open record
 * may be judged on its rerun, and that acceptance says so; the suite gets no new rerun and the contract gate
 * none at all; the third occurrence asks for the race to be found. Off by default.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import {
  askForRaces, askToConfirm, closeFlaky, commandHash, confirmFlaky, flakyFileName, listFlaky, loadFlaky, openFlaky, recordFlaky, settleFlaky,
} from '../../src/flaky.mjs'
import { submitTasks } from '../../src/contract.mjs'
import { openEscalations, resolveEscalation } from '../../src/escalations.mjs'
import { runChecks, runDoneGate } from '../../src/gate.mjs'
import { FLOW_TASK_FLAGS, loadTasks, TASK_FLAGS, withFlags } from '../../src/ledger.mjs'
import { packageLookups } from '../../src/requirement-audit.mjs'
import { requirementTable, requirementsOf } from '../../src/requirement-table.mjs'
import { cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const collected = []
const test = (name, fn) => collected.push([name, fn])

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}
const honest = (dir) => set(dir, 'src/value.txt', 'new\n')
const RECORD = { flaky: { mode: 'record' } }

/** A check that fails on odd runs and passes on even ones: every first run fails, every rerun passes. */
const flakyCheck = (counter) => `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; echo "run $n"; test $((n % 2)) -eq 0`

async function gated({ config = {}, check = null, prepare = null } = {}) {
  const project = await makeProject({ config })
  const counter = join(project.root, 'runs')
  const task = project.task({ id: 'T0001', ...(check === null ? { check: { cmd: flakyCheck(counter), timeoutSec: 20 } } : { check }) }, { status: 'running' })
  if (prepare !== null) await prepare(project)
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: null })
  return { project, ctx: project.ctx, gate, receipt: project.readState('evidence', 'T0001', '1', 'gate.json'), counter }
}

test('off by default: a failing check runs once, as before, and nothing is recorded', async () => {
  const { project, gate, receipt } = await gated()
  assert.equal(project.ctx.config.flaky.mode, 'off')
  assert.equal(gate.result, 'gate-fail')
  assert.deepEqual(gate.flags, [])
  assert.equal(receipt.check.rerun, undefined)
  assert.equal(existsSync(join(project.ctx.stateDir, 'evidence', 'T0001', '1', 'check-rerun.out')), false)
  assert.equal(existsSync(project.ctx.paths.flakyDir()), false)
  assert.deepEqual(project.journal('flaky.recorded'), [])
})

test('a check the ledger does not know fails the try even when its rerun passes: the rerun only learns', async () => {
  const { project, gate, receipt } = await gated({ config: RECORD })
  assert.equal(gate.result, 'gate-fail', 'a first failure never becomes a pass')
  assert.deepEqual(gate.flags, ['flaky'])
  assert.deepEqual(receipt.check.rerun, {
    first: { state: 'fail', exitCode: 1, evidence: 'check.out' },
    second: { state: 'pass', exitCode: 0, evidence: 'check-rerun.out' },
  })
  assert.match(gate.feedback, /its own check failed and then passed when the supervisor ran it again\. That does not count as a pass/)
  const record = loadFlaky(project.ctx, 'check:T0001:main')
  assert.equal(record.count, 1)
  assert.equal(record.state, 'open')
  assert.deepEqual(record.owner, { area: null, taskId: 'T0001' })
  assert.match(record.occurrences[0].output, /run 1/)
  assert.equal(record.occurrences[0].load.length, 3)
  assert.deepEqual(project.journal('flaky.recorded').map((e) => [e.id, e.count, e.taskId, e.attempt]), [['check:T0001:main', 1, 'T0001', 1]])
})

/** An earlier occurrence of T0001's check, and a person's confirmation of it for the command `cmd`. */
const confirmed = (cmd) => (p) => {
  recordFlaky(p.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 0, output: 'an earlier failure' })
  confirmFlaky(p.ctx, { id: 'check:T0001:main', by: 'ui:owner', reason: 'the worker pool is slow to start', cmdHash: commandHash(cmd(p)) })
}
const sameCheck = (p) => flakyCheck(join(p.root, 'runs'))

test('an open record nobody confirmed: the try is still judged on its first run, so worker-made flakiness never passes', async () => {
  const { project, gate } = await gated({
    config: RECORD,
    prepare: (p) => recordFlaky(p.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 0, output: 'an earlier failure' }),
  })
  assert.equal(gate.result, 'gate-fail')
  assert.deepEqual(gate.flags, ['flaky'])
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 2, 'recorded, never passed')
})

test('a check with an open record a person confirmed is judged on its rerun: it passes, flagged accepted-after-rerun, both runs in the receipt, one more occurrence', async () => {
  const { project, gate, receipt } = await gated({ config: RECORD, prepare: confirmed(sameCheck) })
  assert.equal(gate.result, 'pass')
  assert.deepEqual(gate.flags, ['flaky', 'accepted-after-rerun'])
  assert.equal(receipt.check.state, 'pass')
  assert.equal(receipt.check.rerun.first.state, 'fail')
  assert.equal(receipt.check.rerun.second.state, 'pass')
  assert.equal(gate.feedback, null)
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 2, 'a failure followed by a pass is an occurrence, never a clean pass')
  // The try is recorded with these flags: each must be a task flag the ledger knows (the trial found this).
  for (const flag of gate.flags) assert.ok(TASK_FLAGS.includes(flag) || FLOW_TASK_FLAGS.includes(flag), flag)
  assert.deepEqual(withFlags({ flags: [] }, gate.flags).flags, ['flaky', 'accepted-after-rerun'])
})

test("flaky.judge first (the owner's other choice): a confirmed check still fails the try, and is recorded", async () => {
  const { project, gate } = await gated({ config: { flaky: { mode: 'record', judge: 'first' } }, prepare: confirmed(sameCheck) })
  assert.equal(gate.result, 'gate-fail')
  assert.deepEqual(gate.flags, ['flaky'])
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 2)
})

test('a confirmation is for one command: after the check command changes, a fail-then-pass is not accepted', async () => {
  const { project, gate } = await gated({ config: RECORD, prepare: confirmed(() => 'sh test/check.sh --the-command-the-person-saw') })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 2)
})

test('each run of a check gets its own empty TMPDIR: code that counts its runs there does not pass on the second', async () => {
  const cmd = 'if [ -e "$TMPDIR/seen" ]; then exit 0; fi; touch "$TMPDIR/seen"; echo first run here; exit 1'
  const { project, gate, receipt } = await gated({ config: RECORD, check: { cmd, timeoutSec: 20 }, prepare: confirmed(() => cmd) })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(receipt.check.rerun.second.state, 'fail', 'the rerun found no mark of the first run')
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 1, 'a rerun that fails records nothing')
})

test('the rerun runs in a fresh copy of the candidate: a check that only passes warm is not flaky, even confirmed', async () => {
  // Fails cold and leaves a mark in its copy: a second run in the same copy would pass (review probe).
  const cmd = 'if [ -e .warm ]; then exit 0; fi; touch .warm; echo cold; exit 1'
  const { project, gate, receipt } = await gated({ config: RECORD, check: { cmd, timeoutSec: 20 }, prepare: confirmed(() => cmd) })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(receipt.check.rerun.second.state, 'fail', 'the fresh copy had no mark')
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').count, 1, 'nothing recorded')
})

test('a task made to find a race gets no rerun: its acceptance closes the record', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'runs')
  const cmd = flakyCheck(counter)
  const task = project.task({ id: 'T0001', check: { cmd, timeoutSec: 20 }, finding: { kind: 'flaky', key: 'flaky:check:T0009:main', paths: [] } }, { status: 'running' })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 0, output: 'x' })
  confirmFlaky(project.ctx, { id: 'check:T0001:main', by: 'ui:owner', reason: 'r', cmdHash: commandHash(cmd) })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: null })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(project.readState('evidence', 'T0001', '1', 'gate.json').check.rerun, undefined)
})

/** A record a worker might plant: confirmed, for T0001's check, under the name `name`. */
const plant = (p, name) => {
  const record = {
    id: 'check:T0001:main', state: 'open', count: 5, firstAt: 'x', lastAt: 'x', owner: { area: null, taskId: 'T0001' }, occurrences: [],
    task: null, escalation: null, confirmAsk: null, confirmedAt: 'x', confirmedBy: 'ui:owner', confirmReason: 'forged',
    confirmedCmd: commandHash(sameCheck(p)), closedAt: null, closedBy: null, reason: null,
  }
  mkdirSync(p.ctx.paths.flakyDir(), { recursive: true })
  writeFileSync(p.ctx.paths.flaky(name), JSON.stringify(record))
}

test('a planted record never lets a rerun decide: the gate stops on the integrity violation, nothing is accepted', async () => {
  await assert.rejects(gated({ config: RECORD, prepare: (p) => plant(p, flakyFileName('check:T0001:main')) }), /integrity violation: flaky\//)
})

test("a record is read only from the file named by its id's hash", async () => {
  const project = await makeProject({ config: RECORD })
  plant(project, '0000000000000000.json')
  assert.deepEqual(listFlaky(project.ctx, { all: true }), [])
  assert.equal(openFlaky(project.ctx).size, 0)
})

test("another task's confirmed record has no effect on this task's check", async () => {
  const { gate } = await gated({
    config: RECORD,
    prepare: (p) => {
      recordFlaky(p.ctx, { id: 'check:T0002:main', taskId: 'T0002', attempt: 0, output: 'x' })
      confirmFlaky(p.ctx, { id: 'check:T0002:main', by: 'ui:owner', reason: 'r', cmdHash: commandHash(sameCheck(p)) })
    },
  })
  assert.equal(gate.result, 'gate-fail')
})

test('the first occurrence asks a person to confirm, once: until then every try is judged on its first run', async () => {
  const project = await makeProject({ config: RECORD })
  project.task({ id: 'T0001' }, { status: 'ready' })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 1, output: 'cold', rerunOutput: 'warm' })
  const [ask] = await askToConfirm(project.ctx, { tasks: loadTasks(project.ctx) })
  const escalation = project.readState('escalations', `${ask.escalation}.json`)
  assert.equal(escalation.kind, 'flaky')
  assert.match(escalation.question, /every try of it is judged on its first run/)
  assert.match(escalation.question, /the task that would gain/)
  assert.match(escalation.recommendation, /ratchet flaky confirm check:T0001:main/)
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').confirmAsk, ask.escalation)
  assert.deepEqual(await askToConfirm(project.ctx, { tasks: loadTasks(project.ctx) }), [], 'asked once')
  assert.deepEqual(project.journal('flaky.escalated').map((e) => [e.id, e.ask]), [['check:T0001:main', 'confirm']])
})

test('the contract gate never reruns: a check that fails and then would pass is admitted on its one failing run', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'runs')
  const [result] = await submitTasks(project.ctx, [{ title: 'add it', goal: 'make the check pass', check: { cmd: flakyCheck(counter), timeoutSec: 20 } }], { origin: 'human' })
  assert.equal(result.admitted, true, result.result)
  const dir = join(project.ctx.stateDir, 'evidence', result.taskId, '0')
  assert.equal(existsSync(join(dir, 'check-rerun.out')), false)
  assert.deepEqual(listFlaky(project.ctx, { all: true }), [])
})

test('flaky.outputChars 0 keeps no output', async () => {
  const project = await makeProject({ config: { flaky: { mode: 'record', outputChars: 0 } } })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 1, output: 'long output', rerunOutput: 'more' })
  const [occurrence] = loadFlaky(project.ctx, 'check:T0001:main').occurrences
  assert.deepEqual([occurrence.output, occurrence.rerunOutput], ['', ''])
})

test('a suite test whose TAP line names nothing is recorded as the whole suite, and the cycle goes on', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'suite-runs')
  // The baseline passes, the candidate's run fails, its rerun passes: flaky, with no test name.
  const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; echo 1..1; if [ $n -eq 2 ]; then echo 'not ok 1'; exit 1; fi; echo 'ok 1'`
  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd, timeoutSec: 20, format: 'tap', passCountRegex: '' } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: null })
  assert.deepEqual(gate.flags, ['flaky'])
  assert.deepEqual([...openFlaky(project.ctx).keys()], ['suite:regression:*'])
})

test('a rerun that fails again is a failure, as today, and nothing is recorded', async () => {
  const { project, gate, receipt } = await gated({ config: RECORD, check: { cmd: 'echo broken; exit 1', timeoutSec: 20 } })
  assert.equal(gate.result, 'gate-fail')
  assert.deepEqual(gate.flags, [])
  assert.equal(receipt.check.rerun.second.state, 'fail')
  assert.doesNotMatch(gate.feedback, /does not count as a pass/)
  assert.deepEqual(listFlaky(project.ctx, { all: true }), [])
})

test('a pass never lowers the count; a person closes a record, and a new occurrence opens it again', async () => {
  const project = await makeProject({ config: RECORD })
  const id = 'check:T0005:main'
  recordFlaky(project.ctx, { id, taskId: 'T0005', attempt: 1, output: 'one' })
  recordFlaky(project.ctx, { id, taskId: 'T0005', attempt: 2, output: 'two' })
  assert.equal(openFlaky(project.ctx).get(id).count, 2)
  const { record: closed, settled } = closeFlaky(project.ctx, { id, by: 'ui:owner', reason: 'the clock was mocked' })
  assert.deepEqual([closed.state, closed.closedBy, closed.reason], ['closed', 'ui:owner', 'the clock was mocked'])
  assert.deepEqual(settled, [], 'a record that asked nothing settles nothing')
  assert.equal(openFlaky(project.ctx).has(id), false)
  assert.equal(listFlaky(project.ctx, { all: true })[0].count, 2, 'closing keeps the count')
  assert.throws(() => closeFlaky(project.ctx, { id, by: 'human' }), /already closed/)
  recordFlaky(project.ctx, { id, taskId: 'T0005', attempt: 3, output: 'three' })
  assert.deepEqual([loadFlaky(project.ctx, id).state, loadFlaky(project.ctx, id).count], ['open', 3])
  // A confirmation does not survive a close: the record opened again is unconfirmed.
  confirmFlaky(project.ctx, { id, by: 'ui:owner', reason: 'r', cmdHash: commandHash('x') })
  closeFlaky(project.ctx, { id, by: 'ui:owner', reason: 'fixed' })
  recordFlaky(project.ctx, { id, taskId: 'T0005', attempt: 4, output: 'four' })
  assert.deepEqual([openFlaky(project.ctx).get(id).confirmed, loadFlaky(project.ctx, id).confirmedCmd], [false, null])
  assert.deepEqual(project.journal('flaky.closed').map((e) => [e.id, e.by]), [[id, 'ui:owner'], [id, 'ui:owner']])
  assert.deepEqual(project.journal('flaky.confirmed').map((e) => [e.id, e.by]), [[id, 'ui:owner']])
})

test('the suite gets no new rerun: its verdict is unchanged, and with the ledger on the test it names is recorded', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'suite-runs')
  const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; test $n -ne 2`
  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd, timeoutSec: 20, format: 'exit', passCountRegex: '' } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: null })
  assert.deepEqual([gate.result, gate.cause, gate.flags], ['infra', 'gate', ['flaky']], 'the verdict of today')
  assert.equal(project.journal('gate.flaky').length, 1)
  assert.deepEqual([...openFlaky(project.ctx).keys()], ['suite:regression:*'], 'an exit-code suite names no test')
})

test('the contract gate never reruns: runChecks without the ledger runs a failing check once', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'runs')
  const task = project.task({ id: 'T0001', check: { cmd: flakyCheck(counter), timeoutSec: 20 } }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const out = join(project.root, 'admit')
  mkdirSync(out)
  const series = await runChecks(project.ctx, { task, cwd: dir, outputFile: (name) => join(out, `${name}.out`), stopAtFirst: false })
  assert.equal(series.check.state, 'fail')
  assert.equal(series.check.rerun, undefined)
  assert.deepEqual(readdirSync(out), ['check.out'])
})

test('the third occurrence: a task through the contract gate names the check and carries the outputs; accepting it closes the record', async () => {
  const project = await makeProject({ config: RECORD })
  const counter = join(project.root, 'runs')
  project.task({ id: 'T0001', check: { cmd: flakyCheck(counter), timeoutSec: 20 } }, { status: 'ready' })
  for (const n of [1, 2, 3]) recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: n, output: `failure number ${n}` })
  const asked = await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) })
  assert.equal(asked.length, 1)
  assert.notEqual(asked[0].taskId, null, JSON.stringify(project.journal('flaky.escalated')))
  const made = project.reload(asked[0].taskId)
  assert.equal(made.origin, 'steward')
  assert.match(made.title, /Find why T0001's check fails now and then/)
  for (const n of [1, 2, 3]) assert.match(made.goal, new RegExp(`failure number ${n}`))
  assert.match(made.check.cmd, /flaky-repeat\.mjs --times 10 --cmd /)
  assert.deepEqual(made.scope, [], "an unscoped task's race task is unscoped")
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').task, made.id)
  assert.deepEqual(project.journal('flaky.escalated').map((e) => [e.id, e.count, e.taskId]), [['check:T0001:main', 3, made.id]])
  assert.deepEqual(await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) }), [], 'one task per record')
  const [confirmAsk] = await askToConfirm(project.ctx, { tasks: loadTasks(project.ctx) })
  // A pass does not close it; accepting the task does.
  settleFlaky(project.ctx, loadTasks(project.ctx).map((t) => (t.id === made.id ? { ...t, status: 'ready' } : t)))
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').state, 'open')
  settleFlaky(project.ctx, loadTasks(project.ctx).map((t) => (t.id === made.id ? { ...t, status: 'accepted' } : t)))
  assert.deepEqual([loadFlaky(project.ctx, 'check:T0001:main').state, loadFlaky(project.ctx, 'check:T0001:main').closedBy], ['closed', `task:${made.id}`])
  const question = project.readState('escalations', `${confirmAsk.escalation}.json`)
  assert.deepEqual([question.status, question.resolvedBy, question.answer], ['resolved', 'ratchet', `Closed by task:${made.id}: the task made for it was accepted.`], 'T1-1: the record is closed, so its question is settled')
})

test('when the race does not show on the tip, the contract gate refuses the task and a person gets an escalation of kind flaky', async () => {
  const project = await makeProject({ config: RECORD })
  project.task({ id: 'T0001', check: { cmd: 'true', timeoutSec: 20 } }, { status: 'ready' })
  for (const n of [1, 2, 3]) recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: n, output: `failure number ${n}` })
  const asked = await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) })
  assert.equal(asked[0].taskId, null)
  const escalation = project.readState('escalations', `${asked[0].escalation}.json`)
  assert.equal(escalation.kind, 'flaky')
  assert.match(escalation.question, /check:T0001:main failed and then passed 3 times/)
  assert.match(escalation.question, /check-passes-on-baseline/)
  assert.match(escalation.context.outputs, /failure number 3/)
  assert.equal(loadFlaky(project.ctx, 'check:T0001:main').escalation, asked[0].escalation)
})

test('NX-7: a race task is maintenance: while stewardship.maxPending of them wait, a due record waits for room, with no task and no escalation', async () => {
  const project = await makeProject({ config: { ...RECORD, stewardship: { maxPending: 1 } } })
  const counter = join(project.root, 'runs')
  project.task({ id: 'T0001', check: { cmd: flakyCheck(counter), timeoutSec: 20 } }, { status: 'ready' })
  project.task({ id: 'M0001', origin: 'steward', finding: { kind: 'budget', key: 'budget:map:frame', paths: [] } }, { status: 'ready' })
  for (const n of [1, 2, 3]) recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: n, output: `failure number ${n}` })
  assert.deepEqual(await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) }), [])
  assert.deepEqual([loadFlaky(project.ctx, 'check:T0001:main').task, loadFlaky(project.ctx, 'check:T0001:main').escalation], [null, null])
  assert.deepEqual(project.journal('flaky.escalated'), [])
  // Once the other maintenance task is done, the record is asked for.
  const room = loadTasks(project.ctx).map((t) => (t.id === 'M0001' ? { ...t, status: 'accepted' } : t))
  const [asked] = await askForRaces(project.ctx, { tasks: room })
  assert.notEqual(asked.taskId, null, JSON.stringify(project.journal('flaky.escalated')))
})

/** A task whose reviewer-added check V1 runs its held-out probe: fails on odd runs, passes on even ones. */
async function hiddenFlaky({ config = RECORD, prepare = null } = {}) {
  const project = await makeProject({ config })
  const counter = join(project.root, 'hidden-runs')
  project.ctx.integrity.write(join(project.ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probe.sh'), `${flakyCheck(counter)}\n`)
  const task = project.task({ id: 'T0001', extraChecks: [{ id: 'V1', origin: 'verifier', acceptance: 0, cmd: 'sh probe.sh', timeoutSec: 20 }] }, { status: 'running' })
  if (prepare !== null) prepare(project)
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: null })
  return { project, gate, dir, receipt: project.readState('evidence', 'T0001', '1', 'gate.json') }
}

test('NX-9: a reviewer\'s hidden check that fails and then passes is rerun in a fresh copy with its held-out files, and recorded; the try still fails on it', async () => {
  const { project, gate, dir, receipt } = await hiddenFlaky()
  assert.equal(gate.result, 'verify-fail', 'a first failure never becomes a pass')
  assert.deepEqual(gate.flags, ['flaky'])
  const [entry] = receipt.extraChecks
  assert.deepEqual([entry.id, entry.rerun?.first.state, entry.rerun?.second.state], ['V1', 'fail', 'pass'])
  assert.equal(loadFlaky(project.ctx, 'check:T0001:V1').count, 1)
  assert.match(gate.feedback, /extra check V1 failed and then passed when the supervisor ran it again/)
  assert.equal(existsSync(join(dir, 'probe.sh')), false, 'the held-out probe never reaches the worker\'s directory')
})

test('NX-9: a hidden check a person confirmed as flaky is judged on its rerun, as any check is', async () => {
  const { gate } = await hiddenFlaky({
    prepare: (p) => {
      recordFlaky(p.ctx, { id: 'check:T0001:V1', taskId: 'T0001', attempt: 0, output: 'an earlier failure' })
      confirmFlaky(p.ctx, { id: 'check:T0001:V1', by: 'ui:owner', reason: 'the probe races the server start', cmdHash: commandHash('sh probe.sh') })
    },
  })
  assert.equal(gate.result, 'pass')
  assert.deepEqual(gate.flags, ['flaky', 'accepted-after-rerun'])
})

test('NX-9: a flaky hidden check is never handed to a worker as a race task: a person is asked', async () => {
  const project = await makeProject({ config: RECORD })
  project.task({ id: 'T0001', extraChecks: [{ id: 'V1', origin: 'verifier', acceptance: 0, cmd: 'sh probe.sh', timeoutSec: 20 }] }, { status: 'ready' })
  for (const n of [1, 2, 3]) recordFlaky(project.ctx, { id: 'check:T0001:V1', taskId: 'T0001', attempt: n, output: `failure number ${n}` })
  const [asked] = await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) })
  assert.equal(asked.taskId, null)
  assert.equal(loadTasks(project.ctx).length, 1, 'no task names the hidden command')
  assert.match(project.readState('escalations', `${asked.escalation}.json`).question, /a reviewer's hidden check/)
})

test('a flaky record is sealed: one written outside ratchet is an integrity violation', async () => {
  const project = await makeProject({ config: RECORD })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 1, output: 'x' })
  assert.equal(project.ctx.integrity.verify({ restore: false }).ok, true)
  const forged = flakyFileName('check:T0002:main')
  writeFileSync(project.ctx.paths.flaky(forged), JSON.stringify({ id: 'check:T0002:main', state: 'open', count: 9 }))
  const result = project.ctx.integrity.verify({ restore: false })
  assert.equal(result.ok, false)
  assert.ok(result.paths.includes(`flaky/${forged}`), JSON.stringify(result.paths))
})

/**
 * `ratchet <args> --json` run in process on `project`, whose configuration it first writes to disk: the command
 * line opens a project from its configuration on disk, which the unit project keeps in memory.
 */
const commandLine = (project) => {
  project.ctx.integrity.updateJson(project.ctx.paths.config(), () => project.ctx.config)
  const run = async (args, json) => {
    let stdout = ''
    let stderr = ''
    const code = await main([...args, '--repo', project.repo, ...(json ? ['--json'] : [])], { env: cleanEnv(), cwd: project.repo, stdout: { write: (t) => { stdout += t } }, stderr: { write: (t) => { stderr += t } } })
    return { code, value: json ? JSON.parse(stdout || 'null') : null, stdout, stderr }
  }
  const cli = (...args) => run(args, true)
  /** The same, as a person reads it. */
  cli.text = (...args) => run(args, false)
  return cli
}

test('capability flaky.ledger; flaky list|show|close with --json', async () => {
  assert.ok(CAPABILITIES.includes('flaky.ledger'))
  const project = await makeProject({ config: RECORD })
  project.task({ id: 'T0001' }, { status: 'ready' })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 1, output: 'the failing output', rerunOutput: 'the passing output' })
  const cli = commandLine(project)
  const list = await cli('flaky', 'list')
  assert.equal(list.code, 0, list.stderr)
  assert.deepEqual(list.value.flaky.map((r) => [r.id, r.count]), [['check:T0001:main', 1]])
  assert.equal(list.value.flaky[0].occurrences[0].output, undefined, 'list leaves the output out')
  const show = await cli('flaky', 'show', 'check:T0001:main')
  assert.equal(show.value.occurrences[0].output, 'the failing output')
  assert.match(show.value.warning, /all occurrences come from tries of T0001, the task that would gain/)
  assert.deepEqual(show.value.tasks, ['T0001'])
  assert.equal((await cli('flaky', 'confirm', 'suite:regression:*', 'x')).code, 3, 'only a task check is confirmed')
  const confirm = await cli('flaky', 'confirm', 'check:T0001:main', 'the pool is slow to start')
  assert.equal(confirm.code, 0, confirm.stderr)
  assert.equal(confirm.value.confirmedBy, 'human')
  assert.equal(confirm.value.confirmedCmd, commandHash(project.reload('T0001').check.cmd))
  assert.match(confirm.value.warning, /the task that would gain/)
  const close = await cli('flaky', 'close', 'check:T0001:main', 'found it')
  assert.equal(close.code, 0)
  assert.equal(close.value.state, 'closed')
  assert.equal((await cli('flaky', 'list')).value.flaky.length, 0)
  assert.equal((await cli('flaky', 'list', '--all')).value.flaky.length, 1)
})

test('T1-1: flaky confirm and flaky close settle the questions that asked for them, by ratchet, in their words; one a person answered stays as it was', async () => {
  const project = await makeProject({ config: RECORD })
  for (const id of ['T0001', 'T0003']) project.task({ id }, { status: 'ready' })
  project.task({ id: 'T0002', check: { cmd: 'true', timeoutSec: 20 } }, { status: 'ready' })
  recordFlaky(project.ctx, { id: 'check:T0001:main', taskId: 'T0001', attempt: 1, output: 'cold' })
  for (const n of [1, 2, 3]) recordFlaky(project.ctx, { id: 'check:T0002:main', taskId: 'T0002', attempt: n, output: `failure ${n}` })
  recordFlaky(project.ctx, { id: 'check:T0003:main', taskId: 'T0003', attempt: 1, output: 'cold' })
  const ask = Object.fromEntries((await askToConfirm(project.ctx, { tasks: loadTasks(project.ctx) })).map((asked) => [asked.id.split(':')[1], asked.escalation]))
  const [race] = await askForRaces(project.ctx, { tasks: loadTasks(project.ctx) })
  assert.notEqual(race.escalation, null, 'the race does not show on the tip: a person is asked to find it')
  const question = (id) => project.readState('escalations', `${id}.json`)
  const settledBy = (id) => [question(id).status, question(id).resolvedBy, question(id).answer]
  const cli = commandLine(project)

  // What T1 showed: the person ran what the question recommends, and the question stayed open.
  const confirm = await cli('flaky', 'confirm', 'check:T0002:main', 'the pool is slow to start')
  assert.equal(confirm.code, 0, confirm.stderr)
  assert.deepEqual(confirm.value.settled, [ask.T0002])
  assert.deepEqual(settledBy(ask.T0002), ['resolved', 'ratchet', 'Confirmed flaky by human: the pool is slow to start.'])
  assert.equal(question(race.escalation).status, 'open', 'a confirmation lets tries pass meanwhile; the race is still to be found')

  const close = await cli('flaky', 'close', 'check:T0002:main', 'the clock was mocked')
  assert.equal(close.code, 0, close.stderr)
  assert.deepEqual(close.value.settled, [race.escalation])
  assert.deepEqual(settledBy(race.escalation), ['resolved', 'ratchet', 'Closed by human: the clock was mocked.'])

  const closeText = await cli.text('flaky', 'close', 'check:T0001:main', 'the test was removed')
  assert.equal(closeText.code, 0, closeText.stderr)
  assert.match(closeText.stdout, new RegExp(`settled ${ask.T0001}`))
  assert.deepEqual(settledBy(ask.T0001), ['resolved', 'ratchet', 'Closed by human: the test was removed.'])

  // A question a person already answered stays as the person left it.
  const answered = resolveEscalation(project.ctx, ask.T0003, { answer: 'I will read both runs tomorrow', by: 'ui:owner' })
  const late = await cli('flaky', 'confirm', 'check:T0003:main', 'it races the server start')
  assert.equal(late.code, 0, late.stderr)
  assert.deepEqual(late.value.settled, [])
  assert.deepEqual(question(ask.T0003), answered)
  assert.deepEqual(openEscalations(project.ctx).map((e) => e.id), [], 'no question counts toward humanQueue.maxOpenEscalations')
})

test('with FL-4 (the joint test): a statement proven only by a check with an open record is flaky and its requirement partly; closed, it works', async () => {
  const project = await makeProject({ config: RECORD })
  recordFlaky(project.ctx, { id: 'check:T1:main', taskId: 'T1', attempt: 1, output: 'lost a race' })
  const mission = { RA: { source: 'A', disposition: 'required', acceptance: ['RA one'], checks: [], terms: [] } }
  const tasks = [{
    id: 'T1', status: 'merged', title: 'task T1', requirements: ['RA'], acceptance: ['RA one'],
    check: { cmd: 'sh test/T1.sh', timeoutSec: 60 }, extraChecks: [],
    accepted: { commit: 'b'.repeat(40), tree: 't', base: 'b', at: '2026-11-19T00:00:00Z', receipt: 'evidence/T1/1/gate.json' },
  }]
  const ra = async (ctx) => {
    const { flaky } = await packageLookups(ctx)
    const table = requirementTable({
      requirements: requirementsOf({ mission }), tasks, tip: 'a'.repeat(40), tipResults: new Map(), flaky,
      receipts: new Map([['T1', { attempt: 1, check: { cmd: 'x', state: 'pass' }, extraChecks: [] }]]),
    })
    return { flaky, row: table.requirements.find((row) => row.id === 'RA') }
  }
  const open = await ra(project.ctx)
  assert.notEqual(open.flaky, null, 'the audit reads the ledger: its run says flakiness "recorded"')
  assert.equal(open.row.statements[0].status, 'flaky')
  assert.equal(open.row.statements[0].proofs[0].flaky, true)
  assert.equal(open.row.status, 'partly', 'not works')
  closeFlaky(project.ctx, { id: 'check:T1:main', by: 'human', reason: 'the race was found' })
  const closed = await ra(project.ctx)
  assert.deepEqual([closed.row.statements[0].status, closed.row.status], ['proven', 'works'])
  // With the ledger off, the audit has no lookup: "not-recorded", every proof's flaky stays null.
  const off = await makeProject()
  const without = await ra(off.ctx)
  assert.equal(without.flaky, null)
  assert.equal(without.row.statements[0].proofs[0].flaky, null)
})

describe('flaky ledger (FLOW.md F8)', { concurrency: 4 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
