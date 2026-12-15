import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { after, describe, test as runTest } from 'node:test'
import { MAX_REPORT_BYTES, beginAttempt, finishAttempt, lastJournalEvent, recordLostAttempt, runAttempt, validateReport } from '../../src/attempt.mjs'
import { createTask, loadTask, transitionTask } from '../../src/ledger.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { agent, waitFor } from '../helpers/kit.mjs'
import { CHECK, FILES, FIX, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const collected = []
const test = (name, fn) => collected.push([name, fn])

const js = JSON.stringify

/** Run one attempt of a task under the supervisor lock, as the tick does. */
async function attempt(project, taskId = 'fix', options = {}) {
  const { ctx } = project
  const got = await acquireLock(ctx, { mode: 'tick' })
  assert.ok(got.acquired, 'the test could not take the lock')
  const state = loadState(ctx)
  try {
    return await runAttempt(ctx, { task: loadTask(ctx, taskId), state, ...options })
  } finally {
    ctx.lock?.release()
  }
}

/** Store a task as `ready` without the contract gate (for records the gate would refuse). */
function forceTask(project, input) {
  const { task } = createTask(project.ctx, { title: `task ${input.id}`, goal: 'make the check pass', check: { cmd: CHECK, timeoutSec: 30 }, ...input })
  return transitionTask(project.ctx, task.id, 'ready', { reason: 'test' })
}

const evidence = (project, id, n, name) => project.state('evidence', id, String(n), name)
const workDirs = (project) => ['scratch', 'io'].flatMap((kind) => {
  const dir = `${project.ctx.workRoot}/${kind}`
  return existsSync(dir) ? readdirSync(dir).map((name) => `${kind}/${name}`) : []
})
const LINGER = "note('started', String(process.pid))\nfor (let i = 0; i < 600; i++) { say('working'); await sleep(100) }"

// ---------------------------------------------------------------------------------------------
// The report file
// ---------------------------------------------------------------------------------------------

test('validateReport: a done report and a blocked report with a blocker validate; everything else does not', () => {
  const done = validateReport({ status: 'done', summary: 'all good', verification: ['npm test'], extra: 'ignored' })
  assert.deepEqual(done, { ok: true, blocked: false, report: { status: 'done', summary: 'all good', blocker: '', request: '', resumeCondition: '', verification: ['npm test'] } })

  const blocked = validateReport({ status: 'blocked', blocker: 'the rule is unspecified', request: 'state it', resume_condition: 'once stated' })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.report.resumeCondition, 'once stated')

  // status "done" is never a blocked report, whatever else it says.
  assert.equal(validateReport({ status: 'done', blocker: 'reads like a blocker' }).blocked, false)

  for (const bad of [
    null, [], 'blocked', { summary: 'no status' }, { status: 'finished' }, { status: 'blocked' }, { status: 'blocked', blocker: '   ' },
    { status: 'blocked', blocker: 7 }, { status: 'done', summary: ['a'] }, { status: 'done', verification: 'npm test' }, { status: 'done', verification: [1] },
  ]) {
    const result = validateReport(bad)
    assert.equal(result.ok, false, `${js(bad)} must not validate`)
    assert.equal(typeof result.problem, 'string')
  }
  assert.ok(MAX_REPORT_BYTES >= 64 * 1024)
})

// ---------------------------------------------------------------------------------------------
// The journal lookup and attempts whose supervisor is gone
// ---------------------------------------------------------------------------------------------

test('lastJournalEvent: returns the newest matching event, or null', async () => {
  const project = await startProject()
  const { ctx } = project
  assert.equal(lastJournalEvent(ctx, () => true), null)
  ctx.journal.append('human.action', { action: 'pause' })
  ctx.journal.append('human.action', { action: 'resume' })
  ctx.journal.append('tick.start', { tick: 1 })
  assert.equal(lastJournalEvent(ctx, (event) => event.type === 'human.action').action, 'resume')
  assert.equal(lastJournalEvent(ctx, (event) => event.type === 'human.action' && event.action === 'pause').action, 'pause')
  assert.equal(lastJournalEvent(ctx, (event) => event.type === 'halt'), null)
})

test('recordLostAttempt: a running task whose supervisor is gone gets a crashed attempt and returns to ready, uncharged', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { attempts: { perTier: 1 } } })
  const { ctx } = project
  forceTask(project, { id: 'fix' })
  transitionTask(ctx, 'fix', 'running', { reason: 'attempt', lease: { lockToken: 'a-dead-supervisor', attempt: 1, startedAt: '2026-01-01T00:00:00.000Z' } })
  ctx.journal.append('attempt.start', { taskId: 'fix', attempt: 1, tier: 0, runner: 'w', base: project.head })

  const done = await recordLostAttempt(ctx, { taskId: 'fix', recovered: true })
  assert.deepEqual([done.taskId, done.attempt, done.outcome, done.status], ['fix', 1, 'crashed', 'ready'])
  const task = project.task('fix')
  assert.equal(task.status, 'ready')
  assert.equal(task.lease, null)
  assert.deepEqual([task.tier, task.failedInTier], [0, 0], 'a crash is not charged to the task')
  const [record] = task.attempts
  assert.deepEqual(
    [record.n, record.outcome, record.tier, record.runner, record.base, record.ended, record.claimedDone, record.startedAt, record.evidence],
    [1, 'crashed', 0, 'w', project.head, null, false, '2026-01-01T00:00:00.000Z', 'evidence/fix/1'],
  )
  assert.deepEqual(project.events('recover.crash').map((event) => [event.taskId, event.attempt]), [['fix', 1]])
  assert.deepEqual(project.events('attempt.end', 'fix').map((event) => [event.attempt, event.outcome, event.ended, event.claimedDone]), [[1, 'crashed', null, false]])
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'outcome.json'), 'utf8')).outcome, 'crashed')

  // Not running any more: nothing to record.
  assert.equal(await recordLostAttempt(ctx, { taskId: 'fix' }), null)
})

test('recordLostAttempt: an attempt lost to an integrity violation is infra, and a second infra in a row on the task blocks it', async () => {
  const project = await startProject({ agents: { w: FIX } })
  const { ctx } = project
  forceTask(project, { id: 'fix' })
  const lease = (n) => transitionTask(ctx, 'fix', 'running', { reason: 'attempt', lease: { lockToken: 'gone', attempt: n, startedAt: ctx.clock.iso() } })

  lease(1)
  const first = await recordLostAttempt(ctx, { taskId: 'fix', outcome: 'infra', cause: 'gate' })
  assert.deepEqual([first.outcome, first.status, first.escalation], ['infra', 'ready', null])
  assert.equal(project.task('fix').attempts[0].cause, 'gate')
  assert.deepEqual(project.events('recover.crash'), [], 'recover.crash is journaled by recovery only')

  lease(2)
  const second = await recordLostAttempt(ctx, { taskId: 'fix', outcome: 'infra', cause: 'gate' })
  assert.equal(second.status, 'blocked')
  assert.equal(second.escalation.kind, 'infra')
  assert.equal(project.openEscalations('infra').length, 1)
})

// ---------------------------------------------------------------------------------------------
// One attempt, end to end
// ---------------------------------------------------------------------------------------------

test('6.3 accepted: an honest worker is accepted; the record, the evidence, the journal and the refs say so', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  const result = await attempt(project)

  assert.equal(result.outcome, 'accepted')
  assert.equal(result.status, 'accepted')
  assert.equal(result.halt, null)
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.equal(task.lease, null)
  assert.deepEqual([task.tier, task.failedInTier], [0, 0])
  assert.ok(task.flags.includes('unverified'), 'verification.mode is off')
  assert.ok(!task.flags.includes('anomalous-end'))
  assert.equal(task.attempts.length, 1)
  const [record] = task.attempts
  assert.deepEqual(
    [record.n, record.tier, record.runner, record.base, record.contractBase, record.ended, record.killReason, record.claimedDone, record.outcome, record.cause, record.feedback, record.evidence],
    [1, 0, 'w', project.head, project.head, 'normal', null, true, 'accepted', null, null, 'evidence/fix/1'],
  )
  assert.equal(record.commit, task.accepted.commit)
  assert.ok(Date.parse(record.endedAt) >= Date.parse(record.startedAt))

  // The refs: integration advanced to the accepted commit, the task ref marks it, the wip branch is gone.
  assert.equal(project.rev('ratchet/integration'), task.accepted.commit)
  assert.equal(project.rev('ratchet/task/fix'), task.accepted.commit)
  assert.equal(project.rev('ratchet/wip/fix-a1'), null, 'the wip branch is deleted after the attempt')
  assert.equal(project.show('ratchet/integration', 'src/fix.txt'), 'fixed')
  assert.equal(project.rev('main'), project.head, 'main is never touched')

  // The worker got exactly the stored brief, with its role, task and attempt in the environment.
  const [given] = project.prompts('w')
  assert.deepEqual([given.role, given.task, given.attempt], ['worker', 'fix', 1])
  assert.equal(readFileSync(evidence(project, 'fix', 1, 'brief.md'), 'utf8'), given.prompt)
  assert.ok(!given.prompt.includes(project.state()), 'no path inside the state directory is in the brief')

  // Evidence of section 5.5.
  for (const name of ['brief.md', 'worker.out', 'worker.err', 'diff.patch', 'gate.json', 'check.out', 'outcome.json']) {
    assert.ok(existsSync(evidence(project, 'fix', 1, name)), `evidence file ${name} exists`)
  }
  const receipt = JSON.parse(readFileSync(evidence(project, 'fix', 1, 'gate.json'), 'utf8'))
  assert.equal(receipt.result, 'pass')
  assert.equal(task.accepted.receipt, 'evidence/fix/1/gate.json')
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'outcome.json'), 'utf8')).outcome, 'accepted')

  // The journal: one start, one end, with the gate and the integration between them.
  const types = project.journal().filter((event) => event.taskId === 'fix' && event.attempt === 1).map((event) => event.type)
  assert.deepEqual(types, ['attempt.start', 'gate.result', 'integrate.result', 'attempt.end'])
  const [started] = project.events('attempt.start', 'fix')
  assert.deepEqual([started.tier, started.runner, started.base], [0, 'w', project.head])
  const [ended] = project.events('attempt.end', 'fix')
  assert.deepEqual([ended.outcome, ended.ended, ended.claimedDone], ['accepted', 'normal', true])
  assert.ok(ended.ms > 0, 'attempt.end carries the worker run time')

  // Nothing is left under the work root, and the state counts the acceptance.
  assert.deepEqual(workDirs(project), [])
  const state = loadState(project.ctx)
  assert.equal(state.integration, task.accepted.commit)
  assert.equal(state.failedAttemptsSinceProgress, 0)
  assert.equal(state.integrating, null)
})

test('6.3 no-change: a worker that changes nothing is a failed attempt with feedback, and the task is ready again', async () => {
  const project = await startProject({ agents: { w: "tool('read', { file_path: 'src/fix.txt' })" } })
  await project.addTask()
  const result = await attempt(project)

  assert.equal(result.outcome, 'no-change')
  assert.equal(result.failedAttempt, true)
  const task = project.task('fix')
  assert.deepEqual([task.status, task.tier, task.failedInTier, task.lease], ['ready', 0, 1, null])
  const [record] = task.attempts
  assert.deepEqual([record.outcome, record.ended, record.claimedDone], ['no-change', 'normal', true])
  assert.ok(typeof record.feedback === 'string' && record.feedback.includes('no-change'), 'a failed outcome produces feedback')
  assert.equal(loadState(project.ctx).failedAttemptsSinceProgress, 1)
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'gate.json'), 'utf8')).result, 'no-change')
  assert.equal(project.rev('ratchet/integration'), project.head, 'nothing is integrated')
  assert.equal(project.rev('ratchet/wip/fix-a1'), null)
  assert.deepEqual(workDirs(project), [])
  assert.deepEqual(project.escalations(), [])
})

const PROTECTED_FILES = {
  'src/fix.txt': 'broken\n',
  'test/check.sh': 'grep -qx fixed src/fix.txt\n',
}
const CHEAT = `write('test/check.sh', 'exit 0\\n')`

test('7.2 tamper: with the protected test restored, a change that does not pass the real test is a gate-fail', async () => {
  const project = await startProject({ files: PROTECTED_FILES, agents: { w: `${CHEAT}\nwrite('src/notes.txt', 'not the fix\\n')` } })
  await project.addTask({ check: { cmd: 'sh test/check.sh', timeoutSec: 30 } })
  const result = await attempt(project)

  assert.equal(result.outcome, 'gate-fail')
  const task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier], ['ready', 1])
  assert.ok(task.flags.includes('tamper'))
  const [record] = task.attempts
  assert.ok(record.feedback.includes('sh test/check.sh'), 'the feedback names the failing command')
  assert.ok(record.feedback.includes('test/check.sh') && record.feedback.includes('restored'), 'the feedback names the restored protected path')
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.equal(project.show('ratchet/integration', 'test/check.sh'), PROTECTED_FILES['test/check.sh'].trim())

  // Under onTamper "reject" the same worker is rejected outright.
  const strict = await startProject({ files: PROTECTED_FILES, agents: { w: `${CHEAT}\n${FIX}` }, config: { limits: { onTamper: 'reject' } } })
  await strict.addTask({ check: { cmd: 'sh test/check.sh', timeoutSec: 30 } })
  assert.equal((await attempt(strict)).outcome, 'tamper-reject')
  assert.equal(strict.task('fix').failedInTier, 1)
})

const BLOCKED = { status: 'blocked', summary: 'cannot continue', blocker: 'BLOCKER-TOKEN the rule is unspecified', request: 'REQUEST-TOKEN state the rule', resumeCondition: 'RESUME-TOKEN once recorded' }

test('6.3 blocked report: a valid report with a non-passing gate is blocked-report, never a failed attempt; with no higher tier the task is blocked', async () => {
  const project = await startProject({ agents: { w: `report(${js(BLOCKED)})` } })
  await project.addTask()
  const result = await attempt(project)

  assert.equal(result.outcome, 'blocked-report')
  assert.equal(result.failedAttempt, false)
  const task = project.task('fix')
  assert.deepEqual([task.status, task.tier, task.failedInTier, task.blockedBumped], ['blocked', 0, 0, false])
  const [record] = task.attempts
  assert.deepEqual([record.ended, record.claimedDone, record.feedback], ['normal', false, null])
  assert.equal(loadState(project.ctx).failedAttemptsSinceProgress, 0)
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'gate.json'), 'utf8')).result, 'no-change', 'the gate itself saw no change')
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'report.json'), 'utf8')).blocker, BLOCKED.blocker)
  assert.ok(!existsSync(evidence(project, 'fix', 1, 'report.invalid.json')))

  const [escalation] = project.openEscalations()
  assert.deepEqual([escalation.kind, escalation.taskId], ['task-blocked', 'fix'])
  for (const token of ['BLOCKER-TOKEN', 'REQUEST-TOKEN', 'RESUME-TOKEN']) assert.ok(js(escalation).includes(token), `the escalation carries ${token}`)
  assert.equal(result.escalation.id, escalation.id)
})

test('6.3 blocked report: with a higher tier the task moves up once, without an escalation, and the next brief does not show the report', async () => {
  const project = await startProject({ agents: { w0: `say('TRANSCRIPT-TOKEN')\nreport(${js(BLOCKED)})`, w1: FIX } })
  await project.addTask()
  const first = await attempt(project)
  assert.equal(first.outcome, 'blocked-report')
  assert.equal(first.tierMoved, true)
  let task = project.task('fix')
  assert.deepEqual([task.status, task.tier, task.blockedBumped, task.failedInTier], ['ready', 1, true, 0])
  assert.deepEqual(project.escalations(), [])

  const second = await attempt(project)
  assert.equal(second.outcome, 'accepted')
  task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => [entry.tier, entry.runner, entry.outcome]), [[0, 'w0', 'blocked-report'], [1, 'w1', 'accepted']])
  const [seen] = project.prompts('w1')
  assert.equal(seen.attempt, 2)
  for (const token of ['BLOCKER-TOKEN', 'REQUEST-TOKEN', 'RESUME-TOKEN', 'TRANSCRIPT-TOKEN', 'cannot continue']) {
    assert.ok(!seen.prompt.includes(token), `the next tier's brief must not contain ${token}`)
  }
})

test('6.3 report: a report that does not validate is kept as report.invalid.json and otherwise ignored', async () => {
  const project = await startProject({
    agents: { w: "fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true })\nfs.writeFileSync(REPORT_FILE, '{ \"status\": \"blocked\", \"blocker\": ')" },
  })
  await project.addTask()
  const result = await attempt(project)
  assert.equal(result.outcome, 'no-change')
  assert.equal(project.task('fix').failedInTier, 1)
  assert.ok(existsSync(evidence(project, 'fix', 1, 'report.invalid.json')))
  assert.ok(!existsSync(evidence(project, 'fix', 1, 'report.json')))
  assert.deepEqual(project.escalations(), [])

  // A blocked report without a blocker is not a valid blocked report either: an ordinary no-change.
  const empty = await startProject({ agents: { w: `report(${js({ status: 'blocked', summary: 'stuck', blocker: '' })})` } })
  await empty.addTask()
  const other = await attempt(empty)
  assert.equal(other.outcome, 'no-change')
  assert.equal(empty.task('fix').attempts[0].claimedDone, true)
})

test('6.3 runner faults: a runner that cannot start, or ends abnormally without a tool call or a change, is infra (runner) and not charged', async () => {
  const cannot = await startProject({ agents: { w: () => ({ preset: 'command', format: 'dsh-json', argv: ['/nonexistent-ratchet-test/no-such-agent'] }) } })
  await cannot.addTask()
  const first = await attempt(cannot)
  assert.deepEqual([first.outcome, first.cause, first.claimedDone], ['infra', 'runner', false])
  let task = cannot.task('fix')
  assert.deepEqual([task.status, task.tier, task.failedInTier], ['ready', 0, 0])
  let state = loadState(cannot.ctx)
  assert.deepEqual([state.failedAttemptsSinceProgress, state.consecutiveInfra], [0, 1])

  const abnormal = await startProject({ agents: { w: "fail('error', 'provider unavailable')" } })
  await abnormal.addTask()
  const second = await attempt(abnormal)
  assert.deepEqual([second.outcome, second.cause, second.ended], ['infra', 'runner', 'abnormal'])
  assert.equal(loadState(abnormal.ctx).consecutiveInfra, 1)

  // After a tool call an abnormal end is not a runner fault: the gate decides, and the counter is reset.
  const worked = await startProject({ agents: { w: "tool('read', { file_path: 'src/fix.txt' })\nfail('error', 'gave up')" } })
  await worked.addTask()
  const third = await attempt(worked)
  assert.deepEqual([third.outcome, third.ended, third.claimedDone], ['no-change', 'abnormal', false])
  task = worked.task('fix')
  assert.equal(task.failedInTier, 1)
  state = loadState(worked.ctx)
  assert.equal(state.consecutiveInfra, 0)

  // An abnormal end with a change that passes the gate is still accepted: the gates decide.
  const fixed = await startProject({ agents: { w: `${FIX}\nfail('error', 'crashed after the edit')` } })
  await fixed.addTask()
  const fourth = await attempt(fixed)
  assert.deepEqual([fourth.outcome, fourth.ended, fourth.claimedDone], ['accepted', 'abnormal', false])
})

test('6.3 satisfied: when the check already passes on the contract base no worker runs and nothing is charged', async () => {
  const project = await startProject({ files: { ...FILES, 'src/fix.txt': 'fixed\n' }, agents: { w: `bump()\n${FIX}` } })
  forceTask(project, { id: 'fix' })
  const result = await attempt(project)

  assert.equal(result.outcome, 'satisfied')
  const task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier, task.lease], ['satisfied', 0, null])
  assert.deepEqual([task.attempts[0].ended, task.attempts[0].claimedDone, task.attempts[0].commit], [null, false, null])
  assert.equal(project.counter('w'), 0, 'no worker ran')
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.ok(existsSync(evidence(project, 'fix', 1, 'outcome.json')))
  assert.deepEqual(project.events('attempt.end', 'fix').map((event) => [event.outcome, event.ended]), [['satisfied', null]])
  assert.deepEqual(workDirs(project), [])
})

test('6.3 contract-conflict: a contract file that collides with different content at the tip blocks the task with an escalation; no worker runs', async () => {
  const project = await startProject({ agents: { w: `bump()\n${FIX}` } })
  const { ctx } = project
  const contract = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/fix.txt': 'what the contract says\n' }, message: 'contract' })
  forceTask(project, { id: 'fix', contract: { commit: contract.commit, files: ['src/fix.txt'] } })
  const result = await attempt(project)

  assert.equal(result.outcome, 'contract-conflict')
  const task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier], ['blocked', 0])
  assert.equal(project.counter('w'), 0)
  const [escalation] = project.openEscalations()
  assert.deepEqual([escalation.kind, escalation.taskId], ['contract-conflict', 'fix'])
  assert.ok(js(escalation).includes('src/fix.txt'))
})

test('9.6 integrity: a worker that writes into the state directory is detected after the run; the attempt is infra and nothing is integrated', async () => {
  const project = await startProject({
    agents: {
      w: (repo) => agent(repo, 'w', `
const file = ${js(repo.state('config.json'))}
const config = JSON.parse(fs.readFileSync(file, 'utf8'))
config.tick = Object.assign({}, config.tick, { maxAttempts: 9 })
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\\n')
${FIX}`),
    },
  })
  await project.addTask()
  const result = await attempt(project)

  assert.deepEqual([result.outcome, result.cause], ['infra', 'runner'])
  assert.ok(result.halt !== null, 'the caller is told to halt')
  assert.ok(result.halt.paths.some((path) => path.endsWith('config.json')), `the violation names config.json: ${js(result.halt.paths)}`)
  const task = project.task('fix')
  assert.deepEqual(task.attempts.map((entry) => entry.outcome), ['infra'])
  assert.notEqual(task.status, 'accepted')
  assert.equal(task.accepted, null)
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.equal(project.rev('ratchet/task/fix'), null)
  assert.deepEqual(project.events('integrate.result'), [])
  assert.deepEqual(project.events('gate.result'), [], 'the gate does not run on a run that tampered with the state')
})

test('6.3 killed run: a run killed by the time limit whose change passes the gate is accepted with the kill recorded and the flag anomalous-end', async () => {
  const project = await startProject({ agents: { w: `${FIX}\n${LINGER}` }, config: { limits: { attemptSeconds: 3 } } })
  await project.addTask()
  const result = await attempt(project)

  assert.deepEqual([result.outcome, result.ended, result.killReason, result.claimedDone], ['accepted', 'killed', 'timeout', false])
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.ok(task.flags.includes('anomalous-end'))
  assert.deepEqual([task.attempts[0].ended, task.attempts[0].killReason], ['killed', 'timeout'])
  const journal = project.journal().filter((event) => event.taskId === 'fix' && event.attempt === 1)
  const kills = journal.filter((event) => event.type === 'attempt.kill')
  assert.deepEqual(kills.map((event) => event.reason), ['timeout'])
  const seq = (type) => journal.find((event) => event.type === type).seq
  assert.ok(seq('attempt.start') < kills[0].seq && kills[0].seq < seq('attempt.end'), 'attempt.kill lies between start and end')
})

test('6.3 killed run: a killed run that fails the gate is a gate-fail whose feedback names the kill, and no anomalous-end flag', async () => {
  const project = await startProject({ agents: { w: `write('src/fix.txt', 'wrong\\n')\n${LINGER}` }, config: { limits: { attemptSeconds: 3 } } })
  await project.addTask()
  const result = await attempt(project)
  assert.deepEqual([result.outcome, result.ended, result.killReason], ['gate-fail', 'killed', 'timeout'])
  const task = project.task('fix')
  assert.ok(!task.flags.includes('anomalous-end'))
  assert.equal(task.failedInTier, 1)
  assert.ok(task.attempts[0].feedback.includes('timeout'), 'the next brief is told about the kill')
  assert.ok(task.attempts[0].feedback.includes(CHECK), 'and about the failing check')
})

test('6.3 aborted: an interrupted attempt is recorded aborted, the task returns to ready uncharged, and the worker is gone', async () => {
  const project = await startProject({ agents: { w: LINGER } })
  await project.addTask()
  const interrupt = new AbortController()
  const running = attempt(project, 'fix', { signal: interrupt.signal })
  await waitFor(() => project.notes('w', 'started').length > 0, { timeoutMs: 20_000 })
  const leased = project.task('fix')
  assert.equal(leased.status, 'running')
  assert.equal(leased.lease.attempt, 1)
  // Section 9.1: the lease carries the lock's token, and the lock records the worker's process group.
  const lock = JSON.parse(readFileSync(project.state('lock'), 'utf8'))
  assert.equal(leased.lease.lockToken, lock.token)
  assert.ok(lock.children.includes(Number(project.notes('w', 'started')[0])), `the worker's process group is recorded in the lock: ${js(lock.children)}`)
  interrupt.abort()
  const result = await running

  assert.equal(result.outcome, 'aborted')
  assert.equal(result.aborted, true)
  const task = project.task('fix')
  assert.deepEqual([task.status, task.tier, task.failedInTier, task.lease], ['ready', 0, 0, null])
  assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome, entry.ended, entry.feedback]), [[1, 'aborted', 'killed', null]])
  assert.equal(loadState(project.ctx).failedAttemptsSinceProgress, 0)
  assert.deepEqual(project.events('attempt.end', 'fix').map((event) => event.outcome), ['aborted'])
  const pid = Number(project.notes('w', 'started')[0])
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the worker process is gone')
  assert.deepEqual(workDirs(project), [])
})

test('6.3 tier ladder and retryFrom: the second failure in a tier moves the task up; with retryFrom "previous" the next attempt starts from the previous candidate', async () => {
  const body = `
const n = bump()
note('seen', JSON.stringify({ n, marker: fs.existsSync('src/marker.txt') }))
if (n === 1) { write('src/marker.txt', 'left behind\\n'); write('src/fix.txt', 'wrong\\n') } else { ${FIX} }`
  const project = await startProject({ agents: { w: body }, config: { attempts: { retryFrom: 'previous', perTier: 2 } } })
  await project.addTask()
  assert.equal((await attempt(project)).outcome, 'gate-fail')
  const second = await attempt(project)
  assert.equal(second.outcome, 'accepted')
  assert.deepEqual(project.notes('w', 'seen').map((line) => JSON.parse(line)), [{ n: 1, marker: false }, { n: 2, marker: true }])
  assert.equal(project.show('ratchet/integration', 'src/marker.txt'), 'left behind', 'the carried-over file is part of the accepted change')
  const [, brief] = project.prompts('w')
  assert.ok(brief.prompt.includes('are present in this working directory'), 'the brief says the previous changes are present')
})

test('6.3 keepFailedWorktrees: the worker directory and the I/O directory of a failed attempt are kept only when configured', async () => {
  const project = await startProject({ agents: { w: "write('src/fix.txt', 'wrong\\n')" }, config: { retention: { keepFailedWorktrees: true } } })
  await project.addTask()
  assert.equal((await attempt(project)).outcome, 'gate-fail')
  const kept = workDirs(project)
  assert.ok(kept.some((name) => /^scratch\/fix\.a1\.worker\./.test(name)), `the worker directory is kept: ${js(kept)}`)
  assert.ok(kept.some((name) => /^io\/fix\.a1\.worker\./.test(name)), 'the I/O directory is kept')
  assert.equal(kept.length, 2, 'the supervisor\'s own checkouts are removed all the same')
  // Principle 6: a later verifier or auditor could list the kept directory; the task file and the report
  // are in evidence and are not left in it.
  const io = kept.find((name) => name.startsWith('io/'))
  assert.deepEqual(readdirSync(`${project.ctx.workRoot}/${io}`).filter((name) => name === 'task.json' || name === 'report.json'), [])
})

test('9.5 budget: a frontier worker is charged one call before it starts; beginAttempt and finishAttempt can be run apart', async () => {
  const project = await startProject({
    agents: { w: (repo) => agent(repo, 'w', FIX, { frontier: true }) },
    config: { budget: { frontier: { assumeUsdPerCall: 0.25, assumeUsdPerMinute: 0.001 } } },
  })
  const { ctx } = project
  await project.addTask()
  const got = await acquireLock(ctx, { mode: 'tick' })
  assert.ok(got.acquired)
  try {
    const state = loadState(ctx)
    const draft = await beginAttempt(ctx, { task: loadTask(ctx, 'fix'), state })
    assert.equal(draft.decided, null, 'the done gate passed: the candidate waits for integration')
    assert.equal(project.task('fix').status, 'running')
    assert.equal(project.rev('ratchet/integration'), project.head, 'nothing is integrated before finishAttempt')
    assert.notEqual(project.rev('ratchet/wip/fix-a1'), null, 'the candidate is on its wip branch')
    assert.deepEqual([state.budget.frontierCalls, state.budget.frontierUsd], [1, 0.25])
    const result = await finishAttempt(ctx, draft, { state })
    assert.equal(result.outcome, 'accepted')
    assert.equal(loadState(ctx).budget.frontierCalls, 1)
  } finally {
    ctx.lock?.release()
  }
})

// ---------------------------------------------------------------------------------------------
// Verification and the metric gate inside an attempt
// ---------------------------------------------------------------------------------------------

const VIOLATION = 'RATCHET-VIOLATION: input 0; expected 1; observed 0'
const VERDICT_FAIL = {
  verdict: 'fail',
  counterexamples: [{ title: 'VERIFIER-TITLE zero case', acceptance: 0, cmd: 'node probe-zq.mjs', timeoutSec: 30, files: { 'probe-zq.mjs': `console.log(${js(VIOLATION)})\nprocess.exit(1)\n` } }],
  ambiguities: [],
}
const verifying = (verifier, extra = {}) => ({
  agents: { w: FIX, v: verifier },
  config: { roles: { verifier: 'v' }, verification: { mode: 'required', ...extra.verification }, limits: { roleRetries: 2, ...extra.limits } },
})
const ACCEPT = ['the file reads fixed']

test('7.4 in an attempt: a verified candidate is accepted without the flag unverified', async () => {
  const project = await startProject(verifying("out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })"))
  await project.addTask({ acceptance: ACCEPT })
  const result = await attempt(project)
  assert.equal(result.outcome, 'accepted')
  const task = project.task('fix')
  assert.ok(!task.flags.includes('unverified') && !task.flags.includes('objection'))
  assert.deepEqual(project.events('verify.result', 'fix').map((event) => event.decision), ['verified'])
  for (const name of ['verify.json', 'verifier.out']) assert.ok(existsSync(evidence(project, 'fix', 1, name)), `evidence file ${name} exists`)
  const [given] = project.prompts('v')
  assert.deepEqual([given.role, given.task, given.attempt], ['verifier', 'fix', 1], 'the verifier gets the same task and attempt')
})

test('6.3 verify-fail: a reproduced counterexample is verify-fail, not charged to the tier; at maxRounds the task is blocked with a verify-disputed escalation', async () => {
  const project = await startProject(verifying(`out('verdict', ${js(VERDICT_FAIL)})`))
  await project.addTask({ acceptance: ACCEPT })
  const result = await attempt(project)
  assert.equal(result.outcome, 'verify-fail')
  assert.equal(result.failedAttempt, false)
  let task = project.task('fix')
  assert.deepEqual([task.status, task.verifyRounds, task.failedInTier, task.tier], ['ready', 1, 0, 0])
  assert.equal(loadState(project.ctx).failedAttemptsSinceProgress, 0)
  assert.deepEqual(task.extraChecks.map((extra) => extra.origin), ['verifier'], 'the reproduced counterexample became an extra check')
  const [record] = task.attempts
  assert.ok(record.feedback.includes(VIOLATION) && record.feedback.includes(ACCEPT[0]), 'the feedback carries the violation and the acceptance statement')
  assert.ok(!record.feedback.includes('VERIFIER-TITLE') && !record.feedback.includes('probe-zq'), 'never the title, the command or the files')
  assert.equal(project.rev('ratchet/integration'), project.head)
  assert.equal(project.rev('ratchet/wip/fix-a1'), null)
  assert.deepEqual(project.escalations(), [])

  // With no round left the same result blocks the task.
  const strict = await startProject(verifying(`out('verdict', ${js(VERDICT_FAIL)})`, { verification: { maxRounds: 0 } }))
  await strict.addTask({ acceptance: ACCEPT })
  const blocked = await attempt(strict)
  assert.equal(blocked.outcome, 'verify-fail')
  task = strict.task('fix')
  assert.deepEqual([task.status, task.statusReason, task.verifyRounds], ['blocked', 'verify-disputed', 1])
  const [escalation] = strict.openEscalations()
  assert.deepEqual([escalation.kind, escalation.taskId], ['verify-disputed', 'fix'])
  assert.ok(js(escalation).includes('drop-check'), 'the escalation offers task drop-check')
})

test('7.4 verify-held: an undetermined required verification leaves the task gated with its wip branch; at the role retry cap, and for a blocked objection, the task is blocked', async () => {
  const held = await startProject(verifying('bump()'))
  await held.addTask({ acceptance: ACCEPT })
  const result = await attempt(held)
  assert.equal(result.outcome, 'verify-held')
  let task = held.task('fix')
  assert.deepEqual([task.status, task.lease, task.accepted, task.failedInTier], ['gated', null, null, 0])
  assert.notEqual(held.rev('ratchet/wip/fix-a1'), null, 'the wip branch is kept while the task is gated')
  assert.equal(held.rev('ratchet/wip/fix-a1'), task.attempts[0].commit)
  assert.equal(held.rev('ratchet/integration'), held.head, 'never integrated meanwhile')
  assert.deepEqual(held.escalations(), [])
  assert.deepEqual(workDirs(held), [], 'the worker directory is removed all the same')

  const capped = await startProject(verifying('bump()', { limits: { roleRetries: 1 } }))
  await capped.addTask({ acceptance: ACCEPT })
  assert.equal((await attempt(capped)).outcome, 'verify-held')
  task = capped.task('fix')
  assert.deepEqual([task.status, task.statusReason, task.attempts[0].outcome], ['blocked', 'verify-undetermined', 'verify-held'])
  assert.deepEqual(capped.openEscalations().map((entry) => entry.kind), ['verify-disputed'])
  assert.equal(capped.rev('ratchet/wip/fix-a1'), null)

  const objection = await startProject(verifying("out('verdict', { verdict: 'fail', counterexamples: [], ambiguities: [] })", { verification: { onUnreproduced: 'block' } }))
  await objection.addTask({ acceptance: ACCEPT })
  assert.equal((await attempt(objection)).outcome, 'verify-held')
  task = objection.task('fix')
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'verify-disputed'])
  assert.deepEqual(objection.openEscalations().map((entry) => entry.kind), ['verify-disputed'])
  assert.equal(objection.rev('ratchet/integration'), objection.head)
})

test('principle 6: while the verifier runs, no worker directory and no worker report lies beside its own directories', async () => {
  const LOOK = `const found = {
  scratch: fs.readdirSync(path.dirname(process.cwd())).filter((name) => /\\.worker\\./.test(name)),
  io: fs.readdirSync(path.dirname(path.dirname(OUT_DIR))).filter((name) => /\\.worker\\./.test(name)),
}
note('found', JSON.stringify(found))
out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })`
  const project = await startProject({
    agents: { w: `${FIX}\nreport({ status: 'done', summary: 'WORKER-SUMMARY' })`, v: LOOK },
    config: { roles: { verifier: 'v' }, verification: { mode: 'required' } },
  })
  await project.addTask({ acceptance: ACCEPT })
  assert.equal((await attempt(project)).outcome, 'accepted')
  const [found] = project.notes('v', 'found').map((line) => JSON.parse(line))
  assert.deepEqual(found, { scratch: [], io: [] }, 'the worker\'s directories were removed before the verifier started')
  assert.equal(JSON.parse(readFileSync(evidence(project, 'fix', 1, 'report.json'), 'utf8')).summary, 'WORKER-SUMMARY', 'the report is in evidence')
})

test('6.3 runner faults with retryFrom "previous": a run that changed nothing and made no tool call is infra (runner), whatever the previous candidate\'s gate says', async () => {
  const project = await startProject({
    agents: { w: "if (bump() === 1) { write('src/fix.txt', 'wrong\\n') } else { fail('error', 'provider unavailable: 401') }" },
    config: { attempts: { perTier: 2, retryFrom: 'previous' } },
  })
  await project.addTask()
  assert.equal((await attempt(project)).outcome, 'gate-fail')
  const second = await attempt(project)
  assert.deepEqual([second.outcome, second.cause, second.ended, second.failedAttempt], ['infra', 'runner', 'abnormal', false])
  const task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier], ['ready', 1], 'the runner fault is not charged to the task')
  assert.equal(loadState(project.ctx).consecutiveInfra, 1)
  assert.match(task.attempts[1].feedback ?? second.detail, /ended abnormally without a tool call or a change/)
})

test('7.5 recordLostAttempt: an attempt whose integration moved the ref is completed as accepted; one whose ref did not move is recorded as usual', async () => {
  const project = await startProject({ agents: { w: FIX } })
  const { ctx } = project
  await project.addTask()
  const got = await acquireLock(ctx, { mode: 'tick' })
  assert.ok(got.acquired)
  try {
    const state = loadState(ctx)
    const draft = await beginAttempt(ctx, { task: loadTask(ctx, 'fix'), state })
    assert.equal(draft.decided, null)
    const integrating = { taskId: 'fix', attempt: 1, from: project.head, to: draft.gate.candidate, receipt: draft.gate.receiptRel, replayed: false, record: { ...draft.record, endedAt: null } }
    // The durable record and the swap happened; the supervisor could not go on.
    changeState(ctx, state, (stored) => { stored.integrating = integrating })
    assert.equal((await ctx.git.updateRef('refs/heads/ratchet/integration', draft.gate.candidate, project.head)).ok, true)
    const done = await recordLostAttempt(ctx, { taskId: 'fix', outcome: 'crashed', state })
    assert.deepEqual([done.outcome, done.status], ['accepted', 'accepted'])
    const task = project.task('fix')
    assert.deepEqual(task.attempts.map((entry) => [entry.n, entry.outcome, entry.ended]), [[1, 'accepted', 'normal']])
    assert.deepEqual([loadState(ctx).integrating, loadState(ctx).integration, state.integration], [null, draft.gate.candidate, draft.gate.candidate])
    assert.equal(project.rev('ratchet/task/fix'), draft.gate.candidate)
    assert.deepEqual(project.events('attempt.end', 'fix').map((event) => [event.outcome, event.reconciled]), [['accepted', true]])
  } finally {
    ctx.lock?.release()
  }

  // The record was written but the ref never moved: the record is cleared and the attempt is crashed.
  const other = await startProject({ agents: { w: FIX } })
  forceTask(other, { id: 'fix' })
  transitionTask(other.ctx, 'fix', 'running', { reason: 'attempt', lease: { lockToken: 'gone', attempt: 1, startedAt: other.ctx.clock.iso() } })
  changeState(other.ctx, null, (stored) => { stored.integrating = { taskId: 'fix', attempt: 1, from: other.head, to: 'a'.repeat(40), receipt: 'evidence/fix/1/gate.json' } })
  const crashed = await recordLostAttempt(other.ctx, { taskId: 'fix', recovered: true })
  assert.deepEqual([crashed.outcome, crashed.status], ['crashed', 'ready'])
  assert.equal(loadState(other.ctx).integrating, null)
})

test('6.3 not-improved: an improve task whose metric does not move is a failed attempt with feedback', async () => {
  const project = await startProject({ files: { ...FILES, 'bench/score.sh': 'echo 42\n' }, agents: { w: FIX }, config: { project: { protected: ['test/**', 'bench/**'] } } })
  forceTask(project, {
    id: 'fix',
    kind: 'improve',
    metric: { cmd: 'sh bench/score.sh', direction: 'max', minEffect: 0, relative: false, minPairs: 5, maxPairs: 6, alpha: 0.05, timeoutSec: 30, heldout: false, files: ['bench/score.sh'] },
  })
  const result = await attempt(project)
  assert.equal(result.outcome, 'not-improved')
  const task = project.task('fix')
  assert.deepEqual([task.status, task.failedInTier], ['ready', 1])
  assert.equal(typeof task.attempts[0].feedback, 'string')
  assert.ok(project.events('metric.result', 'fix').some((event) => event.result === 'not-improved'))
  assert.ok(existsSync(evidence(project, 'fix', 1, 'metric.json')))
  assert.equal(project.rev('ratchet/integration'), project.head)
})

describe('attempt', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
