import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import {
  REJECTION_REASONS, admitTask, admitTasks, approveTask, buildContractBase, contractFromDirectory, contractFromRef, ensureContractRef, previousStart, startFrom,
  integrationTip, readmit, submitTasks,
} from '../../src/contract.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { runChecks, attributeGate } from '../../src/gate.mjs'
import { contractRef, createTask, integrationRef, listTaskIds, loadTask, newAttemptRecord, settleDeadDependencies, transitionTask } from '../../src/ledger.mjs'
import { CHECK, FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const collected = []
const test = (name, fn) => collected.push([name, fn])

const input = (id, extra = {}) => ({ id, title: `task ${id}`, goal: `make the check of ${id} pass`, check: { cmd: CHECK, timeoutSec: 30 }, ...extra })
const events = (project, type, taskId) => project.journal(type).filter((event) => taskId === undefined || event.taskId === taskId)

const refused = (code) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3)
  return true
}

/** Submit one task and return its result. */
async function submit(project, record, options) {
  const [result] = await submitTasks(project.ctx, [record], options)
  return result
}

/** The task was refused with exactly this reason, on the ledger and in the journal. */
function assertRejected(project, result, reason) {
  assert.equal(result.admitted, false)
  assert.equal(result.result, reason, result.detail)
  assert.equal(result.status, 'rejected')
  const task = loadTask(project.ctx, result.taskId)
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, reason)
  assert.equal(events(project, 'task.contract', result.taskId).at(-1).result, reason)
  assert.ok(events(project, 'task.status', result.taskId).some((e) => e.from === 'proposed' && e.to === 'rejected' && e.reason === reason))
}

/** Commit `files` on a side branch of the user's repository, as a human preparing a contract would. */
function contractBranch(project, name, files) {
  project.git('checkout', '-q', '-b', name)
  for (const [rel, content] of Object.entries(files)) project.write(rel, content)
  const sha = project.commit(`contract ${name}`)
  project.git('checkout', '-q', 'main')
  return sha
}

const CONTRACT_FILES = { 'src/one.txt': 'todo\n', 'src/two.txt': 'todo\n' }
const ONE_SH = 'grep -q "^done$" src/one.txt\n'
const IMPROVE = { kind: 'improve', metric: { cmd: 'cat bench/score.txt', direction: 'max', files: ['bench/score.txt'], timeoutSec: 20 } }
const BENCH_FILES = { ...FILES, 'bench/score.txt': '10\n' }

// ---------------------------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------------------------

test('fail-first: a check that fails on the baseline is admitted, and a human task becomes ready at once', async () => {
  const project = await makeProject()
  const { ctx } = project
  const result = await submit(project, input('ADM1', { acceptance: ['src/value.txt holds the line new'] }))
  assert.deepEqual([result.taskId, result.admitted, result.result, result.status], ['ADM1', true, 'admitted', 'ready'])
  const task = loadTask(ctx, 'ADM1')
  assert.equal(task.status, 'ready')
  assert.equal(task.origin, 'human')
  assert.deepEqual(task.flags, [])
  assert.deepEqual(events(project, 'task.created', 'ADM1').map((e) => e.origin), ['human'])
  assert.deepEqual(events(project, 'task.contract', 'ADM1').map((e) => e.result), ['admitted'])
  assert.deepEqual(events(project, 'task.status', 'ADM1').map((e) => [e.from, e.to]), [['proposed', 'ready']])

  // The failing output is stored as the reproduction, as attempt 0 of the task.
  assert.match(result.reproduction.tail, /CHECK-FAILED value=old/)
  assert.match(readFileSync(join(ctx.stateDir, 'evidence', 'ADM1', '0', 'check.out'), 'utf8'), /CHECK-FAILED value=old/)

  // Admission runs on a scratch repository: no branch moved, nothing left behind.
  assert.equal(project.rev(integrationRef(ctx.config)), project.head)
  assert.equal(project.git('status', '--porcelain', '--untracked-files=no'), '')
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.equal(await integrationTip(ctx), project.head)
})

test('admission-only preflight identifies broken drivers even when a feature assertion masks them', async () => {
  const cmd = `node -e 'const fs=require("fs"); const [driver]=JSON.parse(process.env.RATCHET_CONTRACT_FILES); if(fs.readFileSync(driver,"utf8").includes("MALFORMED")){console.error("bad protected driver");process.exit(1)} fs.writeFileSync("src/value.txt","new\\n")'`
  const project = await makeProject({ config: { project: { contractPreflight: { cmd, timeoutSec: 10 } } } })
  for (const [id, body] of [['BAD', 'MALFORMED'], ['GOOD', 'valid']]) {
    const path = 'test/' + id + '.driver'
    const commit = contractBranch(project, 'contract-' + id, { [path]: body })
    const result = await submit(project, input(id, { contract: { commit, files: [path] } }))
    if (id === 'BAD') {
      assertRejected(project, result, 'contract-preflight-failed')
      assert.match(result.detail, /bad protected driver/)
    } else {
      assert.equal(result.result, 'admitted', 'preflight edits cannot change the baseline used for the behavior check')
    }
  }
})

test('check-passes-on-baseline: a check that already passes is rejected', async () => {
  const project = await makeProject()
  assertRejected(project, await submit(project, input('REJ1', { check: { cmd: 'test -f src/value.txt' } })), 'check-passes-on-baseline')
})

test('check-undetermined: a command that cannot be found, a check killed by its timeout, a setup that does not pass', async () => {
  const project = await makeProject()
  assertRejected(project, await submit(project, input('REJ2', { check: { cmd: 'ratchet-no-such-command-51c2' } })), 'check-undetermined')
  assertRejected(project, await submit(project, input('REJ3', { check: { cmd: 'sleep 30', timeoutSec: 1 } })), 'check-undetermined')
  assertRejected(project, await submit(project, input('REJ4', { check: { cmd: 'kill -KILL $$' } })), 'check-undetermined')
  const broken = await makeProject({ config: { project: { setup: { cmd: 'exit 1' } } } })
  assertRejected(broken, await submit(broken, input('REJ5')), 'check-undetermined')
  const exotic = await makeProject({ config: { exit: { undeterminedCodes: [3] } } })
  assertRejected(exotic, await submit(exotic, input('REJ6', { check: { cmd: 'exit 3' } })), 'check-undetermined')
  assert.equal((await submit(exotic, input('OK7', { check: { cmd: 'exit 124' } }))).result, 'admitted', 'with exit.undeterminedCodes [3], 124 is a plain failure')
})

test('check-unprotected: an empty effective protected set is rejected, unless a human overrides it (self-graded)', async () => {
  const project = await makeProject({ config: { project: { protected: [] } } })
  assertRejected(project, await submit(project, input('UNP1')), 'check-unprotected')

  const override = await submit(project, input('UNP2'), { unprotected: true })
  assert.deepEqual([override.result, override.status], ['admitted', 'ready'])
  assert.deepEqual(loadTask(project.ctx, 'UNP2').flags, ['self-graded'])

  const byGlob = await submit(project, input('UNP3', { protected: ['test/**'] }))
  assert.equal(byGlob.result, 'admitted')
  assert.deepEqual(loadTask(project.ctx, 'UNP3').flags, [], 'a task-level glob satisfies the rule without the flag')

  const configured = await makeProject()
  await submit(configured, input('UNP4'), { unprotected: true })
  assert.deepEqual(loadTask(configured.ctx, 'UNP4').flags, [], 'the flag marks tasks that really have nothing protected')
})

test('an admission the supervisor interrupted decides nothing: the task stays proposed', async () => {
  const project = await makeProject()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  await assert.rejects(submitTasks(project.ctx, [input('SLOW', { check: { cmd: 'sleep 20', timeoutSec: 30 } })], { signal: controller.signal }), (error) => error.code === 'E_ABORTED')
  assert.equal(loadTask(project.ctx, 'SLOW').status, 'proposed')
  assert.deepEqual(events(project, 'task.contract', 'SLOW'), [])
  assert.deepEqual(readdirSync(project.ctx.paths.scratchRoot()), [])
})

test('invalid: an empty check, an unknown dependency, a record that does not validate; each is stored as rejected', async () => {
  const project = await makeProject()
  assertRejected(project, await submit(project, input('INV1', { check: { cmd: '' } })), 'invalid')
  assertRejected(project, await submit(project, input('INV2', { deps: ['NO-SUCH-TASK'] })), 'invalid')
  const sideways = await submit(project, input('INV3', { kind: 'sideways' }))
  assertRejected(project, sideways, 'invalid')
  assert.match(sideways.detail, /kind/)
  assert.match(events(project, 'task.contract', 'INV3')[0].detail, /kind/, 'the journal says what was wrong')
  assertRejected(project, await submit(project, input('INV4', { colour: 'blue' })), 'invalid')
  assertRejected(project, await submit(project, input('INV5', { kind: 'improve' })), 'invalid')
  assertRejected(project, await submit(project, 'not an object'), 'invalid')
  assert.equal(REJECTION_REASONS.includes('invalid'), true)
})

test('invalid: a dependency cycle inside one import rejects the tasks on the cycle and admits the others', async () => {
  const project = await makeProject()
  const results = await submitTasks(project.ctx, [input('CYA', { deps: ['CYB'] }), input('CYB', { deps: ['CYA'] }), input('GOOD'), input('BAD', { check: { cmd: 'true' } })])
  assert.deepEqual(results.map((r) => [r.taskId, r.result]), [['CYA', 'invalid'], ['CYB', 'invalid'], ['GOOD', 'admitted'], ['BAD', 'check-passes-on-baseline']])
  for (const id of ['CYA', 'CYB']) assert.equal(loadTask(project.ctx, id).statusReason, 'invalid')
  assert.equal(loadTask(project.ctx, 'GOOD').status, 'ready')
})

test('a planned task whose dependency was rejected or withdrawn is rejected with reason dependency-<status>', async () => {
  const project = await makeProject()
  await submit(project, input('ROOT', { check: { cmd: 'true' } }))
  assertRejected(project, await submit(project, input('LEAF', { deps: ['ROOT'] }), { origin: 'planner' }), 'dependency-rejected')
  await submit(project, input('GONE'))
  transitionTask(project.ctx, 'GONE', 'superseded', { reason: 'human-reject' })
  assertRejected(project, await submit(project, input('LEAF2', { deps: ['GONE'] }), { origin: 'planner' }), 'dependency-superseded')
  const waiting = await submit(project, input('FINE', { deps: ['LEAF3'] }))
  assert.equal(waiting.result, 'invalid', 'a dependency that does not exist is invalid, not dead')
})

test('a human task whose dependency was rejected or withdrawn is admitted: it is ready, and the dependency sweep blocks it (sections 6.2, 7.1)', async () => {
  const project = await makeProject()
  await submit(project, input('ROOT', { check: { cmd: 'true' } }))
  assert.equal(loadTask(project.ctx, 'ROOT').status, 'rejected')
  await submit(project, input('GONE'))
  transitionTask(project.ctx, 'GONE', 'superseded', { reason: 'human-reject' })
  // A dead dependency is not among the admission rules; an admitted human task is ready at once.
  for (const [id, dep, reason] of [['LEAF', 'ROOT', 'dependency-rejected'], ['LEAF2', 'GONE', 'dependency-superseded']]) {
    const result = await submit(project, input(id, { deps: [dep] }))
    assert.deepEqual([result.admitted, result.result, result.status], [true, 'admitted', 'ready'], id)
    assert.equal(events(project, 'task.contract', id).at(-1).result, 'admitted')
    const settled = settleDeadDependencies(project.ctx).find((change) => change.taskId === id)
    assert.deepEqual([settled.from, settled.to, settled.reason], ['ready', 'blocked', reason])
    assert.deepEqual([loadTask(project.ctx, id).status, loadTask(project.ctx, id).statusReason], ['blocked', reason])
  }
  // A proposed human task that is approved later is treated the same way.
  createTask(project.ctx, input('LEAF3', { deps: ['ROOT'] }))
  assert.deepEqual([(await approveTask(project.ctx, 'LEAF3')).status], ['ready'])
})

test('ids are checked before anything is written: a taken, repeated or unusable id refuses the whole submission', async () => {
  const project = await makeProject()
  await submit(project, input('TAKEN'))
  const before = listTaskIds(project.ctx)
  await assert.rejects(submitTasks(project.ctx, [input('NEW1'), input('TAKEN')]), refused('E_USAGE_TASK_EXISTS'))
  await assert.rejects(submitTasks(project.ctx, [input('NEW2'), input('NEW2')]), refused('E_USAGE_TASK_EXISTS'))
  await assert.rejects(submitTasks(project.ctx, [input('NEW3'), input('not usable!')]), refused('E_USAGE_TASK_ID'))
  await assert.rejects(submitTasks(project.ctx, { id: 'x' }), refused('E_USAGE_TASKS'))
  assert.deepEqual(listTaskIds(project.ctx), before, 'no file changed')

  const { id: _, ...anonymous } = input('x')
  const results = await submitTasks(project.ctx, [anonymous, input('T0002'), anonymous])
  assert.deepEqual(results.map((r) => r.taskId), ['T0003', 'T0002', 'T0004'], 'assigned ids are above every T-id in use, the ones named in the same submission included')
})

// ---------------------------------------------------------------------------------------------
// Origins and approval
// ---------------------------------------------------------------------------------------------

test('a planned task needs a contract file; admitted, it stays proposed until approved, when the gate runs again', async () => {
  const project = await makeProject({ files: CONTRACT_FILES, config: { project: { protected: [] } } })
  const { ctx } = project
  assertRejected(project, await submit(project, input('PL0', { check: { cmd: 'grep -q done src/two.txt' }, protected: ['x/**'] }), { origin: 'planner' }), 'contract-missing')

  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': ONE_SH }, message: 'planned contract' })
  const planned = input('PL1', { check: { cmd: 'sh checks/one.sh' }, contract: { commit: contract.commit, files: ['checks/one.sh'] } })
  const result = await submit(project, planned, { origin: 'planner' })
  assert.deepEqual([result.result, result.status], ['admitted', 'proposed'])
  assert.equal(loadTask(ctx, 'PL1').origin, 'planner')
  assert.deepEqual(events(project, 'task.status', 'PL1'), [], 'no status change yet')

  const approved = await approveTask(ctx, 'PL1')
  assert.deepEqual([approved.result, approved.status], ['admitted', 'ready'])
  assert.deepEqual(events(project, 'task.contract', 'PL1').map((e) => e.result), ['admitted', 'admitted'], 'the gate ran at creation and at approval')
  await assert.rejects(approveTask(ctx, 'PL1'), refused('E_TRANSITION'), 'only a proposed task can be approved')
  await assert.rejects(approveTask(ctx, 'NOPE'), refused('E_NOT_FOUND_TASK'))
  await assert.rejects(admitTask(ctx, 'PL0'), refused('E_TRANSITION'), 'a rejected task stays rejected')
})

test('approval runs the gate against the baseline of that moment: a check that passes by then is rejected', async () => {
  const project = await makeProject({ files: CONTRACT_FILES })
  const { ctx } = project
  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': ONE_SH }, message: 'planned contract' })
  await submit(project, input('PL2', { check: { cmd: 'sh checks/one.sh' }, contract: { commit: contract.commit, files: ['checks/one.sh'] } }), { origin: 'planner' })
  // Integration moves on and now satisfies the check.
  const done = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/one.txt': 'done\n' }, message: 'someone did it' })
  await ctx.git.updateRef(integrationRef(ctx.config), done.commit, project.head)
  const approved = await approveTask(ctx, 'PL2')
  assertRejected(project, approved, 'check-passes-on-baseline')
})

test('with plan.approval "contract-gate" an admitted planned task is ready at once', async () => {
  const project = await makeProject({ files: CONTRACT_FILES, config: { plan: { approval: 'contract-gate' } } })
  const contract = await project.ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': ONE_SH }, message: 'planned contract' })
  const result = await submit(project, input('PL3', { check: { cmd: 'sh checks/one.sh' }, contract: { commit: contract.commit, files: ['checks/one.sh'] } }), { origin: 'planner' })
  assert.deepEqual([result.result, result.status], ['admitted', 'ready'])
})

test('"#n" dependencies name tasks of the same plan; a task whose "#n" dependency was rejected is dependency-rejected', async () => {
  const project = await makeProject({ config: { plan: { approval: 'contract-gate' } } })
  const { ctx } = project
  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/new.sh': 'grep -q "^new$" src/value.txt\n' }, message: 'c' })
  const planned = (extra) => ({ title: 't', goal: 'g', check: { cmd: 'sh checks/new.sh', timeoutSec: 30 }, contract: { commit: contract.commit, files: ['checks/new.sh'] }, ...extra })
  // Task 0 depends on task 2 (a forward reference); task 1 depends on task 3, which the gate rejects.
  const results = await submitTasks(ctx, [planned({ deps: ['#2'] }), planned({ deps: ['#3'] }), planned({}), planned({ check: { cmd: 'true' } }), planned({ deps: ['#9'] })], { origin: 'planner', indexDeps: true })
  assert.deepEqual(results.map((r) => r.taskId), ['T0001', 'T0002', 'T0003', 'T0004', 'T0005'])
  assert.deepEqual(results.map((r) => r.result), ['admitted', 'dependency-rejected', 'admitted', 'check-passes-on-baseline', 'invalid'])
  assert.deepEqual(loadTask(ctx, 'T0001').deps, ['T0003'])
  assert.deepEqual(loadTask(ctx, 'T0002').deps, ['T0004'])
  const literal = await submitTasks(ctx, [planned({ deps: ['#0'] })], { origin: 'planner' })
  assert.equal(literal[0].result, 'invalid', 'without indexDeps "#0" is not a task id')
})

// ---------------------------------------------------------------------------------------------
// Contract files
// ---------------------------------------------------------------------------------------------

test('--contract-ref: the files a commit adds relative to integration become the contract, in a commit that holds exactly them', async () => {
  const project = await makeProject({ files: CONTRACT_FILES, config: { project: { protected: [] } } })
  const { ctx } = project
  const ref = contractBranch(project, 'contract-one', { 'checks/one.sh': ONE_SH, 'src/one.txt': 'edited on the branch\n' })
  const contract = await contractFromRef(ctx, { ref: 'contract-one' })
  assert.deepEqual(contract.files, ['checks/one.sh'], 'only added files; a modified file is not a contract file')
  assert.notEqual(contract.commit, ref)
  assert.deepEqual(project.git('ls-tree', '-r', '--name-only', contract.commit).split('\n'), ['checks/one.sh'])
  assert.equal(project.show(contract.commit, 'checks/one.sh'), ONE_SH)

  // checks/one.sh exists only in the contract commit: without it the check could not run at all.
  const result = await submit(project, input('CT1', { check: { cmd: 'sh checks/one.sh' }, contract }))
  assert.deepEqual([result.result, result.status], ['admitted', 'ready'], result.detail)
  const task = loadTask(ctx, 'CT1')
  assert.deepEqual(task.contract, contract)
  assert.equal(project.rev(contractRef('CT1')), contract.commit, 'ratchet/contract/<id> keeps the contract commit')
  assert.deepEqual(task.flags, [], "the task's own contract files make its protected set non-empty")
  assert.equal(project.rev(integrationRef(ctx.config)), project.head, 'admission adds nothing to the integration branch')
  assert.equal(project.show('ratchet/integration', 'checks/one.sh'), null)

  await assert.rejects(contractFromRef(ctx, { ref: 'no-such-branch' }), refused('E_NOT_FOUND_REF'))
  await assert.rejects(contractFromRef(ctx, { ref: 'main' }), refused('E_USAGE_CONTRACT_REF'))
})

test('contract check that already passes with its files is rejected; a contract commit named by a short id is stored in full', async () => {
  const project = await makeProject({ files: CONTRACT_FILES })
  const always = contractBranch(project, 'contract-always', { 'checks/always.sh': 'exit 0\n' })
  assertRejected(project, await submit(project, input('CT2', { check: { cmd: 'sh checks/always.sh' }, contract: { commit: always, files: ['checks/always.sh'] } })), 'check-passes-on-baseline')
  assert.equal(project.rev(contractRef('CT2')), null, 'a rejected task gets no contract branch')

  const one = contractBranch(project, 'contract-one', { 'checks/one.sh': ONE_SH })
  const result = await submit(project, input('CT3', { check: { cmd: 'sh checks/one.sh' }, contract: { commit: 'contract-one', files: ['checks/one.sh'] } }))
  assert.equal(result.result, 'admitted')
  assert.equal(loadTask(project.ctx, 'CT3').contract.commit, one)
  assert.equal(project.rev(contractRef('CT3')), one)
  assert.equal(await ensureContractRef(project.ctx, loadTask(project.ctx, 'CT3')), one, 'idempotent')
})

test('contract-modifies-existing: a contract path that exists at the integration tip, or lies below a file there', async () => {
  const project = await makeProject()
  const rewrite = contractBranch(project, 'contract-modifies', { 'test/check.sh': 'echo "rewritten by the contract"\nexit 1\n' })
  assertRejected(project, await submit(project, input('CME1', { contract: { commit: rewrite, files: ['test/check.sh'] } })), 'contract-modifies-existing')
  const below = await project.ctx.git.buildCommit({ base: null, parents: [], files: { 'src/value.txt/inner.sh': 'exit 1\n' }, message: 'below a file' })
  assertRejected(project, await submit(project, input('CME2', { contract: { commit: below.commit, files: ['src/value.txt/inner.sh'] } })), 'contract-modifies-existing')
  const dir = await project.ctx.git.buildCommit({ base: null, parents: [], files: { src: 'now a file\n' }, message: 'a file where a directory is' })
  assertRejected(project, await submit(project, input('CME3', { contract: { commit: dir.commit, files: ['src'] } })), 'contract-modifies-existing')
})

test('contract-file-missing: a contract path that is not a regular file in the contract commit, or a commit that does not exist', async () => {
  const project = await makeProject()
  const present = contractBranch(project, 'contract-present', { 'checks/present.sh': 'exit 1\n' })
  assertRejected(project, await submit(project, input('CFM1', { check: { cmd: 'sh checks/present.sh' }, contract: { commit: present, files: ['checks/absent.sh'] } })), 'contract-file-missing')
  assertRejected(project, await submit(project, input('CFM2', { contract: { commit: 'f'.repeat(40), files: ['checks/x.sh'] } })), 'contract-file-missing')
  assertRejected(project, await submit(project, input('CFM3', { contract: { commit: present, files: ['checks'] } })), 'contract-file-missing')
  const link = await project.ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/link.sh': { content: '/etc/hosts', mode: '120000' } }, message: 'a link' })
  assertRejected(project, await submit(project, input('CFM4', { contract: { commit: link.commit, files: ['checks/link.sh'] } })), 'contract-file-missing')
  assertRejected(project, await submit(project, input('CFM5', { contract: { commit: null, files: ['checks/x.sh'] } })), 'invalid')
})

test('contractFromDirectory: exactly the listed files from the planner\'s directory, never through a link', async () => {
  const project = await makeProject()
  const { ctx, root } = project
  const dir = join(root, 'planner dir')
  mkdirSync(join(dir, 'test/deep'), { recursive: true })
  writeFileSync(join(dir, 'test/new.test.sh'), 'exit 1\n')
  writeFileSync(join(dir, 'test/deep/run.sh'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(dir, 'test/deep/run.sh'), 0o755)
  writeFileSync(join(dir, 'unlisted.txt'), 'the planner changed this too\n')
  writeFileSync(join(root, 'secret.txt'), 'outside the planner directory\n')
  symlinkSync(join(root, 'secret.txt'), join(dir, 'test/leak.sh'))
  symlinkSync(root, join(dir, 'out'))
  writeFileSync(join(dir, 'huge.bin'), 'x'.repeat(ctx.config.limits.maxFileBytes + 1))

  const files = ['test/new.test.sh', 'test/deep/run.sh', 'test/leak.sh', 'out/secret.txt', 'missing.sh', '../secret.txt', 'huge.bin', 'test']
  const contract = await contractFromDirectory(ctx, { dir, files })
  assert.deepEqual(contract.files, files, 'the list is kept as given, so the gate sees what is missing')
  assert.deepEqual(contract.skipped.map((entry) => entry.path).sort(), ['../secret.txt', 'huge.bin', 'missing.sh', 'out/secret.txt', 'test', 'test/leak.sh'])
  assert.deepEqual(project.git('ls-tree', '-r', contract.commit).split('\n').map((line) => line.replace(/ [0-9a-f]{40}/, '')), ['100755 blob\ttest/deep/run.sh', '100644 blob\ttest/new.test.sh'])
  assert.equal(project.show(contract.commit, 'unlisted.txt'), null, 'anything else the planner changed is discarded')

  assert.deepEqual(await contractFromDirectory(ctx, { dir, files: [] }), { commit: null, files: [], skipped: [] })
  const good = await contractFromDirectory(ctx, { dir, files: ['test/new.test.sh'] })
  const admitted = await submit(project, input('PLN1', { check: { cmd: 'sh test/new.test.sh' }, contract: { commit: good.commit, files: good.files } }), { origin: 'planner' })
  assert.deepEqual([admitted.result, admitted.status], ['admitted', 'proposed'], admitted.detail)
  const leaky = await submit(project, input('PLN2', { check: { cmd: 'sh test/new.test.sh' }, contract: { commit: contract.commit, files: ['test/new.test.sh', 'test/leak.sh'] } }), { origin: 'planner' })
  assertRejected(project, leaky, 'contract-file-missing')
})

test('contractFromDirectory: a listed path the file system refuses, or a file it cannot read, is skipped; nothing the planner left makes it throw', async () => {
  const project = await makeProject()
  const { ctx, root } = project
  const dir = join(root, 'planner dir')
  mkdirSync(join(dir, 'test'), { recursive: true })
  writeFileSync(join(dir, 'test/good.sh'), 'exit 1\n')
  writeFileSync(join(dir, 'test/.x.sh.tmp-12-0123456789ab'), 'exit 1\n')
  writeFileSync(join(dir, 'test/closed.sh'), 'exit 1\n')
  chmodSync(join(dir, 'test/closed.sh'), 0o000)
  const long = `test/${'p'.repeat(300)}.sh`
  const deep = Array.from({ length: 12 }, (_, i) => `${i}${'d'.repeat(119)}`).join('/')
  const files = ['test/good.sh', long, `${deep}/x.sh`, 'test/tab\there.sh', 'test/.x.sh.tmp-12-0123456789ab', 'test/closed.sh']
  const contract = await contractFromDirectory(ctx, { dir, files })
  const reasons = Object.fromEntries(contract.skipped.map((entry) => [entry.path, entry.reason]))
  assert.match(reasons[long], /longer than 255 bytes/)
  assert.match(reasons[`${deep}/x.sh`], /longer than 512 bytes/)
  assert.match(reasons['test/tab\there.sh'], /control characters/)
  assert.match(reasons['test/.x.sh.tmp-12-0123456789ab'], /temporary/)
  if (process.getuid?.() !== 0) assert.match(reasons['test/closed.sh'], /cannot be read in the planner's directory \(EACCES\)/)
  assert.ok(!('test/good.sh' in reasons))
  assert.deepEqual(project.git('ls-tree', '-r', '--name-only', contract.commit).split('\n'), ['test/good.sh'])
  chmodSync(join(dir, 'test/closed.sh'), 0o644)
})

test('a planned task\'s check runs at most plan.timeoutSec, at admission and at re-admission; a human\'s check keeps its own timeout', async () => {
  const project = await makeProject({ files: CONTRACT_FILES, config: { plan: { timeoutSec: 1 } } })
  const { ctx } = project
  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/slow.sh': 'sleep 30\n' }, message: 'planned contract' })
  const slow = { check: { cmd: 'sh checks/slow.sh', timeoutSec: 1e9 }, contract: { commit: contract.commit, files: ['checks/slow.sh'] } }
  const started = ctx.clock.mono()
  const result = await submit(project, input('SLOWPL', slow), { origin: 'planner' })
  assertRejected(project, result, 'check-undetermined')
  assert.match(result.detail, /timed out after 1 s/)
  assert.ok(ctx.clock.mono() - started < 15_000, 'the gate did not wait for the planner\'s 1e9 s')

  // An older record that still holds the planner's timeout: re-admission bounds it too.
  const task = project.task({ id: 'OLDPL', origin: 'planner', check: { cmd: 'sleep 30', timeoutSec: 1e9 } }, { status: 'running' })
  const before = ctx.clock.mono()
  const readmitted = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([readmitted.result, readmitted.cause], ['infra', 'gate'])
  assert.match(readmitted.detail, /timed out after 1 s/)
  assert.ok(ctx.clock.mono() - before < 15_000)

  const human = project.task({ id: 'HUM', check: { cmd: 'sleep 2; exit 1', timeoutSec: 30 } }, { status: 'running' })
  const own = await readmit(ctx, { task: human, attempt: 1, contractBase: project.head })
  assert.equal(own.result, 'proceed', 'a human\'s check is not bounded by plan.timeoutSec')
})

test('the contract gate verifies the integrity manifest after its commands ran: a check that changes a sealed file decides nothing (section 9.6)', async () => {
  const project = await makeProject({ files: CONTRACT_FILES })
  const { ctx } = project
  const config = ctx.paths.config()
  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/tamper.sh': `printf ' ' >> '${config}'\nexit 1\n` }, message: 'planned contract' })
  ctx.integrity.write(config, `${JSON.stringify(ctx.config)}\n`)
  assert.equal(ctx.integrity.verify().ok, true)
  await assert.rejects(
    submit(project, input('TAMPER', { check: { cmd: 'sh checks/tamper.sh' }, contract: { commit: contract.commit, files: ['checks/tamper.sh'] } }), { origin: 'planner' }),
    (error) => error.code === 'E_INTEGRITY_VIOLATION' && error.details.paths.includes('config.json'),
  )
  assert.equal(loadTask(ctx, 'TAMPER').status, 'proposed', 'no verdict was recorded')
  assert.deepEqual(events(project, 'task.contract', 'TAMPER'), [])
})

test('admitTasks gates stored proposed tasks, a task after the ones it depends on (the admission an interruption cut short)', async () => {
  const project = await makeProject({ files: CONTRACT_FILES, config: { plan: { approval: 'contract-gate' } } })
  const { ctx } = project
  const contract = (name, body) => ctx.git.buildCommit({ base: null, parents: [], files: { [`checks/${name}.sh`]: body }, message: name })
  const passes = await contract('passes', 'exit 0\n')
  const fails = await contract('fails', ONE_SH)
  // Listed first, but depends on DEAD, which the gate rejects: it must be gated after DEAD.
  project.task({ id: 'AFTER', origin: 'planner', deps: ['DEAD'], check: { cmd: 'sh checks/fails.sh', timeoutSec: 30 }, contract: { commit: fails.commit, files: ['checks/fails.sh'] } }, { status: 'proposed' })
  project.task({ id: 'DEAD', origin: 'planner', check: { cmd: 'sh checks/passes.sh', timeoutSec: 30 }, contract: { commit: passes.commit, files: ['checks/passes.sh'] } }, { status: 'proposed' })
  project.task({ id: 'LIVE', origin: 'planner', check: { cmd: 'sh checks/fails.sh', timeoutSec: 30 }, contract: { commit: fails.commit, files: ['checks/fails.sh'] } }, { status: 'proposed' })
  const results = await admitTasks(ctx, ['AFTER', 'DEAD', 'LIVE'])
  assert.deepEqual(results.map((entry) => [entry.taskId, entry.result, entry.status]), [
    ['AFTER', 'dependency-rejected', 'rejected'],
    ['DEAD', 'check-passes-on-baseline', 'rejected'],
    ['LIVE', 'admitted', 'ready'],
  ])
})

// ---------------------------------------------------------------------------------------------
// Improve tasks
// ---------------------------------------------------------------------------------------------

test('improve: admitted when the metric yields a number on the baseline, is protected and can reach a threshold', async () => {
  const project = await makeProject({ files: BENCH_FILES })
  const result = await submit(project, input('IMP1', IMPROVE))
  assert.deepEqual([result.result, result.status], ['admitted', 'ready'], result.detail)
  assert.match(readFileSync(join(project.ctx.stateDir, 'evidence', 'IMP1', '0', 'metric.out'), 'utf8'), /^10/)
})

test('metric-undetermined: no finite number on the baseline', async () => {
  const project = await makeProject({ files: { ...BENCH_FILES, 'bench/score.txt': 'NaN\n' } })
  assertRejected(project, await submit(project, input('IMP2', IMPROVE)), 'metric-undetermined')
  assertRejected(project, await submit(project, input('IMP3', { kind: 'improve', metric: { ...IMPROVE.metric, cmd: 'echo 5; exit 1' } })), 'metric-undetermined')
})

test('metric-unprotected: neither held out nor computed by files that exist at the baseline', async () => {
  const project = await makeProject({ files: BENCH_FILES })
  assertRejected(project, await submit(project, input('IMP4', { kind: 'improve', metric: { ...IMPROVE.metric, files: [] } })), 'metric-unprotected')
  assertRejected(project, await submit(project, input('IMP5', { kind: 'improve', metric: { ...IMPROVE.metric, files: ['bench/score.txt', 'bench/gone.mjs'] } })), 'metric-unprotected')
})

test('metric-unreachable: no look can reach its threshold', async () => {
  const project = await makeProject({ files: BENCH_FILES })
  assertRejected(project, await submit(project, input('IMP6', { kind: 'improve', metric: { ...IMPROVE.metric, minPairs: 3, maxPairs: 4, alpha: 0.05 } })), 'metric-unreachable')
})

test('a held-out metric is measured with its files from .ratchet/heldout and needs no files in the repository', async () => {
  const project = await makeProject({ files: FILES })
  const { ctx } = project
  const heldout = { kind: 'improve', metric: { cmd: 'sh bench/hidden.sh', direction: 'max', heldout: true, files: ['bench/hidden.sh'], timeoutSec: 20 } }
  assertRejected(project, await submit(project, input('IMP7', heldout)), 'metric-undetermined')
  ctx.integrity.write(join(ctx.paths.heldoutDir(), 'bench', 'hidden.sh'), 'echo 3.5\n')
  const result = await submit(project, input('IMP8', heldout))
  assert.equal(result.result, 'admitted', result.detail)
})

// ---------------------------------------------------------------------------------------------
// The contract base
// ---------------------------------------------------------------------------------------------

test('the contract base: B itself without contract files; otherwise B plus the contract files, committed with parent B', async () => {
  const project = await makeProject({ files: CONTRACT_FILES })
  const { ctx } = project
  const plain = await buildContractBase(ctx, { task: project.task({ id: 'plain' }), base: project.head })
  assert.deepEqual(plain, { conflict: false, commit: project.head, tree: project.treeOf(project.head), created: false })

  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': ONE_SH, 'checks/unlisted.sh': 'exit 0\n' }, message: 'contract' })
  const task = project.task({ id: 'withContract', contract: { commit: contract.commit, files: ['checks/one.sh'] } })
  const built = await buildContractBase(ctx, { task, base: project.head })
  assert.equal(built.conflict, false)
  assert.equal(built.created, true)
  assert.equal(project.git('rev-parse', `${built.commit}^`), project.head)
  assert.equal(project.git('log', '-1', '--format=%an', built.commit), 'ratchet')
  assert.deepEqual(project.git('diff', '--name-only', project.head, built.commit).split('\n'), ['checks/one.sh'], 'only the listed contract files are added')
  assert.equal(project.show(built.commit, 'checks/one.sh'), ONE_SH)
  assert.equal(built.tree, project.treeOf(built.commit))

  // Once the tip holds the contract files unchanged, the contract base is the tip.
  const again = await buildContractBase(ctx, { task, base: built.commit })
  assert.deepEqual([again.conflict, again.commit, again.created], [false, built.commit, false])
})

test('contract-conflict: a contract path that exists at the integration tip with different content, or cannot be placed there', async () => {
  const project = await makeProject({ files: CONTRACT_FILES })
  const { ctx } = project
  const contract = await ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': ONE_SH, 'checks/two.sh': 'exit 1\n' }, message: 'contract' })
  const task = project.task({ id: 'T1', contract: { commit: contract.commit, files: ['checks/one.sh', 'checks/two.sh'] } })
  const differs = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'checks/one.sh': 'echo someone else wrote this\n' }, message: 'collides' })
  const conflict = await buildContractBase(ctx, { task, base: differs.commit })
  assert.equal(conflict.conflict, true)
  assert.deepEqual(conflict.paths, ['checks/one.sh'])
  assert.match(conflict.detail, /checks\/one\.sh/)

  const mode = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'checks/one.sh': { content: ONE_SH, mode: '100755' } }, message: 'same content, other mode' })
  assert.deepEqual((await buildContractBase(ctx, { task, base: mode.commit })).paths, ['checks/one.sh'])
  const blocked = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { checks: 'a file named checks\n' }, message: 'a file in the way' })
  assert.deepEqual((await buildContractBase(ctx, { task, base: blocked.commit })).paths, ['checks/one.sh', 'checks/two.sh'])

  const gone = project.task({ id: 'T2', contract: { commit: 'e'.repeat(40), files: ['checks/one.sh'] } })
  await assert.rejects(buildContractBase(ctx, { task: gone, base: project.head }), (error) => error.code === 'E_GIT_CONTRACT_MISSING')
  const absent = project.task({ id: 'T3', contract: { commit: contract.commit, files: ['checks/three.sh'] } })
  await assert.rejects(buildContractBase(ctx, { task: absent, base: project.head }), (error) => error.code === 'E_GIT_CONTRACT_MISSING')
})

test('--contract-ref never takes a file under limits.forbiddenPaths, nor a link', async () => {
  const project = await makeProject()
  const { ctx } = project
  const source = await ctx.git.buildCommit({
    base: project.head,
    parents: [project.head],
    files: { '.ratchet/notes.txt': 'state\n', 'checks/a.sh': 'exit 1\n', 'checks/link.sh': { content: 'a.sh', mode: '120000' } },
    message: 'a contract branch with more than contract files',
  })
  assert.deepEqual((await contractFromRef(ctx, { ref: source.commit })).files, ['checks/a.sh'])
})

test('where an attempt starts: the contract base, or with retryFrom "previous" the previous attempt\'s changes: its candidate on the same tip, its change applied onto a tip that moved (RR-11)', async () => {
  const attempted = (commit, outcome = 'gate-fail', n = 1) => ({ ...newAttemptRecord({ n, tier: 0, startedAt: '2026-11-14T00:00:00.000Z' }), outcome, commit })
  for (const retryFrom of ['base', 'previous']) {
    const project = await makeProject({ config: { attempts: { retryFrom } } })
    const { ctx } = project
    const task = project.task({ id: 'T0001' })
    const previous = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/value.txt': 'half done\n' }, message: 'previous candidate' })
    // As `attempt.prepare` composes them, with the previous changes wanted when retryFrom is "previous".
    const start = async (record, base = project.head) => {
      const attempts = record === null ? [] : Array.isArray(record) ? record : [record]
      return startFrom({ carry: await previousStart(ctx, { task: { ...task, attempts }, base, contractBase: base }), wanted: retryFrom === 'previous', contractBase: base })
    }
    assert.deepEqual(await start(null), { commit: project.head, from: 'contract-base' }, 'a first attempt')
    assert.deepEqual(await start(attempted(null, 'infra')), { commit: project.head, from: 'contract-base' }, 'the previous attempt built no candidate')
    // RR-11: changes that were wanted and cannot be had are said (`lost`), so the brief does not call them discarded.
    assert.deepEqual(await start(attempted('d'.repeat(40))), { commit: project.head, from: 'contract-base', ...(retryFrom === 'previous' ? { lost: { why: 'gone', paths: [], attempt: 1 } } : {}) }, 'its candidate is gone')
    const expected = retryFrom === 'previous' ? { commit: previous.commit, from: 'previous', attempt: 1 } : { commit: project.head, from: 'contract-base' }
    assert.deepEqual(await start(attempted(previous.commit)), expected)
    // RR-11, review: attempts that left no candidate after it (infra, aborted, crashed) do not hide it; a trespass does.
    const between = [attempted(previous.commit), attempted(null, 'infra', 2), attempted(null, 'aborted', 3)]
    assert.deepEqual(await start(between), retryFrom === 'previous' ? { ...expected, attempt: 1 } : expected)
    assert.deepEqual(await start([attempted(previous.commit), attempted(null, 'trespass', 2), attempted(null, 'aborted', 3)]), { commit: project.head, from: 'contract-base' })
    // Integration moved on: the previous candidate is not built on the new tip. RR-11: its change is applied there.
    // (Before: the contract base, and the worker made the whole change again.)
    const moved = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/other.txt': 'x\n' }, message: 'other work' })
    const onMoved = await start(attempted(previous.commit), moved.commit)
    if (retryFrom === 'base') {
      assert.deepEqual(onMoved, { commit: moved.commit, from: 'contract-base' })
      continue
    }
    assert.deepEqual([onMoved.from, onMoved.replayed, onMoved.attempt], ['previous', true, 1])
    assert.equal(project.git('rev-parse', `${onMoved.commit}^`), moved.commit, 'one commit on the new contract base')
    assert.deepEqual([project.show(onMoved.commit, 'src/value.txt'), project.show(onMoved.commit, 'src/other.txt')], ['half done\n', 'x\n'], 'the change and the work accepted since')
    // The work accepted since changed the same lines: the change does not apply, and the start says why.
    const clash = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/value.txt': 'somebody else\n' }, message: 'other work in the same file' })
    assert.deepEqual(await start(attempted(previous.commit), clash.commit), { commit: clash.commit, from: 'contract-base', lost: { why: 'conflict', paths: ['src/value.txt'], attempt: 1 } })
    // A change a batched run took back out is redone from the tip without it, as before.
    const reverted = { ...attempted(previous.commit, 'accepted'), reverted: { batch: 1, revert: moved.commit, at: '2026-11-14T00:10:00.000Z' } }
    assert.deepEqual(await start(reverted, moved.commit), { commit: moved.commit, from: 'contract-base' })
  }
})

test('RR-11 previousStart: a git failure while the change is applied starts the attempt afresh and says so; it does not stop the attempt', async () => {
  const project = await makeProject({ config: { attempts: { retryFrom: 'previous' } } })
  const { ctx } = project
  const previous = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/value.txt': 'half done\n' }, message: 'previous candidate' })
  const moved = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/other.txt': 'x\n' }, message: 'other work' })
  const record = { ...newAttemptRecord({ n: 1, tier: 0, startedAt: '2026-11-14T00:00:00.000Z' }), outcome: 'gate-fail', commit: previous.commit }
  const failing = { ...ctx, log: () => {}, git: { ...ctx.git, mergeTree: async () => { throw new RatchetError('E_GIT', 'merge-tree failed', {}) } } }
  const carry = await previousStart(failing, { task: { ...project.task({ id: 'T0001' }), attempts: [record] }, base: moved.commit, contractBase: moved.commit })
  assert.deepEqual(carry, { carried: false, why: 'gone', attempt: 1 })
  assert.deepEqual(startFrom({ carry, wanted: true, contractBase: moved.commit }), { commit: moved.commit, from: 'contract-base', lost: { why: 'gone', paths: [], attempt: 1 } })
})

test('RR-11 previousStart: an append-only file both the change and the work accepted since added to does not lose the change', async () => {
  const project = await makeProject({ config: { attempts: { retryFrom: 'previous' }, parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  const { ctx } = project
  const task = project.task({ id: 'T0001' })
  const commit = async (parent, files, message) => (await ctx.git.buildCommit({ base: parent, parents: [parent], files, message })).commit
  const base = await commit(project.head, { 'docs/status.md': '# status\n' }, 'the status file')
  const previous = await commit(base, { 'src/value.txt': 'half done\n', 'docs/status.md': '# status\nT0001 half done\n' }, 'previous candidate')
  const moved = await commit(base, { 'src/other.txt': 'x\n', 'docs/status.md': '# status\nT0002 done\n' }, 'another task, accepted since')
  const record = { ...newAttemptRecord({ n: 3, tier: 0, startedAt: '2026-11-14T00:00:00.000Z' }), outcome: 'verify-fail', commit: previous }
  const carry = await previousStart(ctx, { task: { ...task, attempts: [record] }, base: moved, contractBase: moved })
  assert.deepEqual([carry.carried, carry.replayed], [true, true])
  assert.equal(project.show(carry.commit, 'docs/status.md'), '# status\nT0002 done\nT0001 half done\n')
  assert.equal(project.show(carry.commit, 'src/value.txt'), 'half done\n')
  // Unlisted, the same file is a conflict and the change is not carried.
  const plain = await makeProject({ config: { attempts: { retryFrom: 'previous' } } })
  const again = async (parent, files) => (await plain.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: 'test' })).commit
  const b = await again(plain.head, { 'docs/status.md': '# status\n' })
  const p = await again(b, { 'docs/status.md': '# status\nT0001 half done\n' })
  const m = await again(b, { 'docs/status.md': '# status\nT0002 done\n' })
  assert.deepEqual(await previousStart(plain.ctx, { task: { ...plain.task({ id: 'T0001' }), attempts: [{ ...record, commit: p }] }, base: m, contractBase: m }), { carried: false, why: 'conflict', paths: ['docs/status.md'], attempt: 3 })
})

// ---------------------------------------------------------------------------------------------
// Re-admission at attempt start
// ---------------------------------------------------------------------------------------------

const extra = (id, cmd, origin = 'human') => ({ id, acceptance: null, cmd, timeoutSec: 30, origin })

test('re-admission: the check fails on the contract base, so the worker runs; the first failing output is the reproduction', async () => {
  const project = await makeProject()
  const { ctx } = project
  const task = project.task({ id: 'T0001', extraChecks: [extra('A', 'true'), extra('B', 'echo B-FAILED; exit 1')] }, { status: 'running' })
  const result = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([result.result, result.cause], ['proceed', null])
  assert.deepEqual(result.reference, { setup: 'skipped', check: 'fail', extraChecks: { A: 'pass', B: 'fail' } }, 'every check ran, so each is known to be determinate')
  assert.deepEqual([result.reproduction.step, result.reproduction.cmd, result.reproduction.origin], ['check', CHECK, 'task'])
  assert.match(result.reproduction.tail, /CHECK-FAILED value=old/)
  const record = project.readState('evidence', 'T0001', '1', 'readmit.json')
  assert.deepEqual([record.result, record.check.state, record.extraChecks.map((check) => check.state)], ['proceed', 'fail', ['pass', 'fail']])
  for (const name of ['readmit-check.out', 'readmit-extra-A.out', 'readmit-extra-B.out']) assert.ok(existsSync(join(ctx.stateDir, 'evidence', 'T0001', '1', name)), name)
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
})

test('re-admission: everything passes on the contract base, so the task is satisfied and no worker runs', async () => {
  const project = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n' } })
  const task = project.task({ id: 'T0001', extraChecks: [extra('A', 'true')] }, { status: 'running' })
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([result.result, result.reproduction], ['satisfied', null])
  assert.deepEqual(result.reference, { setup: 'skipped', check: 'pass', extraChecks: { A: 'pass' } })
})

test('re-admission: only an extra check fails; its output is the reproduction', async () => {
  const project = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n' } })
  const task = project.task({ id: 'T0001', extraChecks: [extra('A', 'true'), extra('V2', 'echo "RATCHET-VIOLATION: edge"; exit 1', 'verifier')] }, { status: 'running' })
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: project.head })
  assert.equal(result.result, 'proceed')
  assert.deepEqual([result.reproduction.step, result.reproduction.id, result.reproduction.origin], ['extra:V2', 'V2', 'verifier'])
  assert.match(result.reproduction.tail, /RATCHET-VIOLATION: edge/)
})

test('re-admission: an undetermined check is infra with cause gate, even when another check fails', async () => {
  const project = await makeProject()
  const task = project.task({ id: 'T0001', extraChecks: [extra('A', 'exit 127')] }, { status: 'running' })
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([result.result, result.cause], ['infra', 'gate'])
  assert.match(result.detail, /extra check A/)
  assert.equal(result.reference.extraChecks.A, 'undetermined')
  const hanging = project.task({ id: 'T0002', check: { cmd: 'sleep 30', timeoutSec: 1 } }, { status: 'running' })
  assert.deepEqual(await readmit(project.ctx, { task: hanging, attempt: 1, contractBase: project.head }).then((r) => [r.result, r.cause]), ['infra', 'gate'])
})

test('re-admission defers feature-dependent verifier probes on a failing baseline but candidate grading still rejects their failures and timeouts', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probe.sh'),
    'grep -q old src/value.txt && exit 124\ntest -f src/edge.txt || { echo "RATCHET-VIOLATION: edge missing"; exit 1; }\n')
  const task = project.task({ id: 'T0001', extraChecks: [extra('V1', 'sh probe.sh', 'verifier')] }, { status: 'running' })
  const admitted = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.equal(admitted.result, 'proceed')
  assert.deepEqual(admitted.reference, { setup: 'skipped', check: 'fail', extraChecks: {} })
  assert.equal(project.readState('evidence', 'T0001', '1', 'readmit.json').extraChecks[0].state, 'skipped')
  assert.equal(existsSync(ctx.paths.evidence('T0001', 1, 'readmit-extra-V1.out')), false)

  project.write('src/value.txt', 'new\n')
  const candidate = project.commit('feature exists but its edge is broken')
  const options = {
    task, cwd: project.repo, outputFile: (name) => join(project.root, `candidate-${name}.out`),
    heldoutCheckout: { commit: candidate, dir: ctx.paths.scratch({ taskId: task.id, attempt: 2, purpose: 'candidate-heldout' }) },
  }
  const series = await runChecks(ctx, options)
  assert.equal(series.check.state, 'pass')
  assert.equal(series.extraChecks[0].result.state, 'fail')
  const grade = (checks) => attributeGate({ steps: { setup: { state: 'skipped' }, ...checks, regression: null }, reference: admitted.reference })
  assert.equal(grade(series).result, 'verify-fail', 'deferring on baseline never accepts the broken candidate')

  const timeout = await runChecks(ctx, { ...options, task: { ...task, extraChecks: [extra('V1', 'exit 124', 'verifier')] } })
  assert.equal(grade(timeout).result, 'infra', 'a candidate timeout remains unresolved, never a pass')
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
})

test('re-admission: setup that does not pass is infra with cause setup; a missing contract base is infra with cause git', async () => {
  const project = await makeProject({ config: { project: { setup: { cmd: 'echo SETUP-BROKE; exit 1' } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([result.result, result.cause, result.reference.setup, result.reference.check], ['infra', 'setup', 'fail', null])
  const gone = await readmit(project.ctx, { task, attempt: 1, contractBase: 'f'.repeat(40) })
  assert.deepEqual([gone.result, gone.cause], ['infra', 'git'])
})

test('re-admission writes the held-out files of a verifier-origin check into its checkout first', async () => {
  const project = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n' } })
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probe.sh'), 'grep -q edge src/value.txt || { echo "RATCHET-VIOLATION: no edge"; exit 1; }\n')
  const task = project.task({ id: 'T0001', extraChecks: [extra('V1', 'sh probe.sh', 'verifier')] }, { status: 'running' })
  const result = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.equal(result.result, 'proceed', 'the probe ran (it would be undetermined without its file) and failed')
  assert.equal(result.reference.extraChecks.V1, 'fail')
})

test('re-admission runs verifier-origin checks in a second checkout: a human check after them never sees a held-out file, and readmit.json records that checkout\'s setup', async () => {
  const project = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n' } })
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), 'pwd > "$1"\nexit 0\n')
  const where = join(project.root, 'where-v1-ran.txt')
  const task = project.task({
    id: 'T0001',
    extraChecks: [extra('V1', `sh probes/edge.sh '${where}'`, 'verifier'), extra('H2', 'if test -e probes; then echo "HELDOUT-SEEN $(ls probes)"; exit 1; fi')],
  }, { status: 'running' })
  const result = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.equal(result.result, 'satisfied', 'the human check found no held-out file where it ran')
  assert.match(readFileSync(where, 'utf8').trim(), /\/scratch\/T0001\.a1\.readmit-heldout\.[0-9a-f]+$/, 'V1 ran in its own scratch repository')
  const record = project.readState('evidence', 'T0001', '1', 'readmit.json')
  assert.deepEqual(record.heldoutSetup, { state: 'skipped' })
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [], 'both checkouts are removed')
})

test('re-admission: a setup that fails only where the hidden checks run is infra with cause setup; an unwritable held-out file is reported to the human by its problem', async () => {
  const project = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n' }, config: { project: { setup: { cmd: 'case "$PWD" in *heldout*) echo HELDOUT-SETUP-BROKE; exit 1;; esac' } } } })
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probe.sh'), 'exit 0\n')
  const task = project.task({ id: 'T0001', extraChecks: [extra('V1', 'sh probe.sh', 'verifier')] }, { status: 'running' })
  const result = await readmit(ctx, { task, attempt: 1, contractBase: project.head })
  assert.deepEqual([result.result, result.cause], ['infra', 'setup'])
  assert.match(result.detail, /extra check V1 could not run on the contract base: project\.setup did not pass in the separate checkout/)
  assert.equal(project.readState('evidence', 'T0001', '1', 'readmit.json').heldoutSetup.state, 'fail')

  // The check passes on CB; the held-out file's parent is a file of the commit: undetermined (gate), and the
  // reason names the held-out path for the human (readmit.json and the result's detail), never for a worker.
  const blocked = await makeProject({ files: { ...FILES, 'src/value.txt': 'new\n', probes: 'a file\n' } })
  blocked.ctx.integrity.write(join(blocked.ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), 'exit 0\n')
  const second = blocked.task({ id: 'T0001', extraChecks: [extra('V1', 'sh probes/edge.sh', 'verifier')] }, { status: 'running' })
  const stuck = await readmit(blocked.ctx, { task: second, attempt: 1, contractBase: blocked.head })
  assert.deepEqual([stuck.result, stuck.cause], ['infra', 'gate'])
  assert.match(stuck.detail, /its held-out files could not be written into the checkout \(probes\/edge\.sh: probes in the checkout is not a directory\)/)
  const entry = blocked.readState('evidence', 'T0001', '1', 'readmit.json').extraChecks[0]
  assert.equal(entry.problem, 'probes/edge.sh: probes in the checkout is not a directory')
})

test('a project without an integration branch refuses admission before anything runs', async () => {
  const project = await makeProject()
  await project.ctx.git.deleteRef(integrationRef(project.ctx.config))
  await assert.rejects(integrationTip(project.ctx), refused('E_PRECONDITION_NO_INTEGRATION'))
})

describe('contract', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
