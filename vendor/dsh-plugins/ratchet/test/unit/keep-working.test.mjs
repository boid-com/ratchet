// Principle 10 and R1 of the second phase: nothing waits for the human. Notices instead of holds
// (section 9.3), operator-file edits set aside instead of halting (9.6), an edited goal keeps the
// approved one (6.1 step 3), a critical audit finding steers planning (7.6, 7.7), and the time stopped
// waiting for the human is measured (10).
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { openEscalation } from '../../src/escalations.mjs'
import { sha256File } from '../../src/fsx.mjs'
import { approvedGoalText, goalStatus, keepApprovedCopy } from '../../src/goal.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { showDuration, stoppedTime, unionWithin } from '../../src/stopped.mjs'
import { failingLast } from '../../src/tick.mjs'
import { agent } from '../helpers/kit.mjs'
import { FIX, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const EXIT_OK = 0
/** A worker that makes the check of whichever task it is given pass, and that check. */
const PER_TASK = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const perTask = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
const EXIT_STOPPED = 2

/** A worker that fixes the task and, while it runs, edits an operator file the way an operator would. */
const fixAndEdit = (file, text) => `${FIX}\nfs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)})`

test('9.6 restore: LESSONS.md edited while an attempt runs is set aside and the sealed text put back; the attempt counts for nothing, nothing halts, the next tick goes on', async () => {
  const project = await startProject({ agents: { w: (repo) => agent(repo, 'w', `${FIX}\nif (bump('edit') === 1) fs.appendFileSync(${JSON.stringify(join(repo.dir, '.ratchet', 'LESSONS.md'))}, '- edited outside ratchet\\n')`) } })
  const lessons = project.ctx.paths.lessons()
  project.ctx.integrity.write(lessons, '- keep changes small\n')
  await project.addTask()
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  assert.equal(existsSync(project.state('HALT')), false, 'nothing halts')
  const task = project.task('fix')
  assert.equal(task.status, 'ready', 'the attempt counts for nothing')
  assert.equal(task.attempts[0].outcome, 'infra')
  assert.equal(readFileSync(lessons, 'utf8'), '- keep changes small\n', 'the sealed text is back')
  const aside = readdirSync(project.state('set-aside'))
  assert.equal(aside.length, 1)
  assert.match(aside[0], /^LESSONS\.md\./)
  assert.match(readFileSync(join(project.state('set-aside'), aside[0]), 'utf8'), /edited outside ratchet/, 'the edit is kept for the operator')
  const restored = project.events('operator.restored')
  assert.equal(restored.length, 1)
  assert.equal(restored[0].path, 'LESSONS.md')
  assert.equal(project.events('tick.stopped').at(-1).reason, 'operator-edit')
  const notes = readFileSync(project.state('NOTES.md'), 'utf8')
  assert.match(notes, /from ratchet/)
  assert.match(notes, /ratchet lessons set --file/, 'the note names the command that applies the edit')
  assert.equal(project.events('integrity.violation').length, 0)

  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.task('fix').status, 'accepted', 'the next tick carries on')
})

test('9.6 restore: a config.json edited between ticks is put back at the next tick, which runs', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  const config = project.ctx.paths.config()
  const before = readFileSync(config, 'utf8')
  appendFileSync(config, ' ')
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  assert.equal(readFileSync(config, 'utf8'), before)
  assert.equal(project.task('fix').status, 'accepted')
  assert.equal(project.events('operator.restored').length, 1)
})

test('9.6 restore: a sealed copy that does not match its entry halts as before', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  assert.equal(await project.tick(), EXIT_OK)
  writeFileSync(project.state('sealed/config.json'), '{}\n')
  appendFileSync(project.ctx.paths.config(), ' ')
  assert.equal(await project.tick(), EXIT_STOPPED)
  assert.ok(existsSync(project.state('HALT')))
  assert.equal(project.events('operator.restored').length, 0)
})

test('9.6 limits.onOperatorEdit "halt": a hand edit halts the supervisor', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { limits: { onOperatorEdit: 'halt' } } })
  await project.addTask()
  appendFileSync(project.ctx.paths.config(), ' ')
  assert.equal(await project.tick(), EXIT_STOPPED)
  assert.ok(existsSync(project.state('HALT')))
  assert.equal(project.task('fix').status, 'ready', 'no attempt ran')
})

test('9.6 restore: a DECISIONS.md made by hand where none was sealed is set aside', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  const decisions = project.ctx.paths.decisions()
  writeFileSync(decisions, '# Decisions\n\n- made by hand\n')
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  assert.equal(existsSync(decisions), false, 'an unsealed operator file is set aside and removed')
  assert.equal(project.events('operator.restored').length, 1)
})

test('6.1 step 3 keep-approved: an edited GOAL.md does not halt; briefs keep the approved goal; the notice goal-edited is set until approval', async () => {
  const project = await startProject({ agents: { w: PER_TASK }, goal: '# Goal\n\nThe approved goal text, alpha.\n' })
  await project.addTask(perTask('one'))
  assert.equal(await project.tick(), EXIT_OK)
  assert.ok(existsSync(project.state('sealed/GOAL.md')), 'tick step 3 keeps a copy of the approved goal')

  writeFileSync(project.ctx.paths.goal(), '# Goal\n\nAn edited goal text, beta.\n')
  assert.equal(goalStatus(project.ctx).state, 'edited')
  assert.match(approvedGoalText(project.ctx), /alpha/)
  await project.addTask(perTask('two'))
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  assert.equal(existsSync(project.state('HALT')), false)
  assert.equal(project.task('two').status, 'accepted')
  const brief = project.prompts('w').at(-1).prompt
  assert.match(brief, /alpha/, 'the worker gets the approved goal')
  assert.doesNotMatch(brief, /beta/)
  assert.deepEqual(loadState(project.ctx).notices.map((notice) => notice.kind), ['goal-edited'])
  assert.equal(loadState(project.ctx).holds.length, 0)
  assert.equal(project.events('notice').filter((event) => event.kind === 'goal-edited').length, 1)

  // What "ratchet goal approve" does.
  project.ctx.integrity.writeJson(project.ctx.paths.goalLock(), { sha256: sha256File(project.ctx.paths.goal()), approvedAt: project.ctx.clock.iso() })
  keepApprovedCopy(project.ctx, readFileSync(project.ctx.paths.goal()))
  await project.addTask(perTask('three'))
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(loadState(project.ctx).notices.length, 0)
  assert.equal(project.events('notice.cleared').filter((event) => event.kind === 'goal-edited').length, 1)
  assert.match(project.prompts('w').at(-1).prompt, /beta/, 'the newly approved goal reaches the next brief')
})

test('6.1 step 3 goal.onEdit "halt": an edited GOAL.md halts', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { goal: { onEdit: 'halt' } } })
  await project.addTask()
  writeFileSync(project.ctx.paths.goal(), '# Goal\n\nchanged\n')
  assert.equal(await project.tick(), EXIT_STOPPED)
  assert.ok(existsSync(project.state('HALT')))
})

test('6.1 step 3: an edited goal without an approved copy halts (a goal approved before copies existed)', async () => {
  const project = await startProject({ agents: { w: FIX } })
  await project.addTask()
  writeFileSync(project.ctx.paths.goal(), '# Goal\n\nchanged before any tick\n')
  assert.equal(await project.tick(), EXIT_STOPPED)
})

/** Open `n` questions that are about no task. */
async function openQuestions(ctx, n) {
  for (let i = 0; i < n; i += 1) {
    await openEscalation(ctx, { kind: 'plan', taskId: null, question: `question ${i}?`, recommendation: '', context: {}, notify: false })
  }
}

test('9.3 notice escalations: more open questions than the limit stop nothing by default', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { humanQueue: { maxOpenEscalations: 1 } } })
  await openQuestions(project.ctx, 2)
  await project.addTask()
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.task('fix').status, 'accepted', 'the task ran')
  const state = loadState(project.ctx)
  assert.deepEqual(state.holds, [])
  assert.deepEqual(state.notices.map((notice) => notice.kind), ['escalations'])
  assert.equal(project.events('notice').length, 1)
  assert.equal(project.events('hold').length, 0)
})

test('9.3 humanQueue.onFull "hold": more open questions than the limit stop new attempts', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { humanQueue: { maxOpenEscalations: 1, onFull: 'hold' } } })
  await openQuestions(project.ctx, 2)
  await project.addTask()
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.task('fix').status, 'ready', 'no attempt started')
  assert.deepEqual(loadState(project.ctx).holds.map((hold) => hold.kind), ['escalations'])
})

test('9.3 notice review-queue: accepted work waiting for review does not stop the next task', async () => {
  const project = await startProject({
    agents: { w: "if (TASK_ID === 'one') write('src/fix.txt', 'fixed\\n'); else write('src/two.txt', 'fixed\\n')" },
    config: { humanQueue: { maxAwaitingReview: 0 } },
  })
  await project.addTask({ id: 'one' })
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.task('one').status, 'accepted')
  await project.addTask({ id: 'two', check: { cmd: 'grep -qx fixed src/two.txt', timeoutSec: 30 } })
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.task('two').status, 'accepted', 'the second task ran with accepted work waiting')
  assert.deepEqual(loadState(project.ctx).notices.map((notice) => notice.kind), ['review-queue'])
  assert.deepEqual(loadState(project.ctx).holds, [])
})

test('9.3 notice no-progress: failures do not stop dispatch; failing tasks go last; the question closes itself when work gets through', async () => {
  const project = await startProject({
    agents: { w: "if (TASK_ID === 'good') write('src/good.txt', 'fixed\\n')" },
    config: { progress: { noProgressFailedAttempts: 2 }, attempts: { perTier: 5 } },
  })
  await project.addTask({ id: 'bad' })
  await project.addTask({ id: 'good', priority: 200, check: { cmd: 'grep -qx fixed src/good.txt', timeoutSec: 30 } })
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.events('hold').length, 0, 'no hold')
  assert.ok(project.events('notice').some((event) => event.kind === 'no-progress'), 'the notice was set')
  assert.ok(project.events('notice.cleared').some((event) => event.kind === 'no-progress'), 'and cleared once work got through')
  assert.equal(project.task('good').status, 'accepted', 'work went on; the failing task went to the back')
  const opened = project.events('escalation.open').filter((event) => event.kind === 'no-progress')
  assert.equal(opened.length, 1)
  assert.equal(project.openEscalations('no-progress').length, 0, 'the question closed itself')
})

test('6.2 failingLast: while no-progress is a notice, tasks that failed since the last progress come last', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const state = { notices: [{ kind: 'no-progress' }], failedTasksSinceProgress: ['a'] }
  assert.deepEqual(failingLast(state, tasks).map((task) => task.id), ['b', 'c', 'a'])
  assert.deepEqual(failingLast({ notices: [], failedTasksSinceProgress: ['a'] }, tasks).map((task) => task.id), ['a', 'b', 'c'])
})

const AUDITOR = (named) => `out('audit', { verdict: 'continue', findings: [{ severity: 'critical', claim: 'the save store the menus need does not exist', tasks: ${JSON.stringify(named)},
  evidence: [{ type: 'cmd', cmd: 'echo "RATCHET-VIOLATION: input src/save.txt expected present observed missing"; exit 1', expect: 'fail' }] }], questions: [] })`
const PLANNER = `note('plan-prompts', prompt.includes('the save store the menus need does not exist') ? 'has-finding' : 'no-finding')
fs.mkdirSync('test', { recursive: true }); fs.writeFileSync('test/save-check.sh', 'test -f src/save.txt\\n')
out('plan', { tasks: [{ title: 'build the save store', goal: 'src/save.txt exists', acceptance: ['src/save.txt exists'], check: { cmd: 'sh test/save-check.sh', timeoutSec: 30 }, contractFiles: ['test/save-check.sh'] }] })`

test('7.6 audit.onCritical "replan": a critical finding stops nothing, goes to the planner, and the tasks it names wait for the fix', async () => {
  const project = await startProject({
    agents: { w: '', auditor: AUDITOR(['menu']), planner: PLANNER },
    config: { roles: { auditor: 'auditor', planner: 'planner' }, plan: { approval: 'contract-gate' }, attempts: { perTier: 5 } },
  })
  await project.addTask({ id: 'menu' })
  saveState(project.ctx, { ...loadState(project.ctx), activeTicksSinceAudit: 5 })
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  const state = loadState(project.ctx)
  assert.deepEqual(state.holds, [], 'no audit hold')
  const audit = project.openEscalations('audit')
  assert.equal(audit.length, 1)
  assert.match(audit[0].question, /Work goes on/)
  assert.deepEqual(project.notes('planner', 'plan-prompts'), ['has-finding'], 'the planner got the finding')
  const planned = project.events('plan.result').at(-1)
  assert.equal(planned.admitted, 1)
  const menu = project.task('menu')
  assert.equal(menu.status, 'ready')
  assert.equal(menu.deps.length, 1, 'the named task now waits for the planned fix')
  assert.equal(project.events('task.deps')[0].by, 'audit')

  // A newer audit's question replaces the older one: one open audit question.
  saveState(project.ctx, { ...loadState(project.ctx), activeTicksSinceAudit: 5 })
  assert.equal(await project.tick(), EXIT_OK)
  assert.equal(project.openEscalations('audit').length, 1)
  assert.notEqual(project.openEscalations('audit')[0].id, audit[0].id)
})

test('7.6 audit.onCritical "hold": a critical finding holds dispatch as before', async () => {
  const project = await startProject({
    agents: { w: '', auditor: AUDITOR([]) },
    config: { roles: { auditor: 'auditor' }, audit: { onCritical: 'hold' } },
  })
  await project.addTask()
  saveState(project.ctx, { ...loadState(project.ctx), activeTicksSinceAudit: 5 })
  assert.equal(await project.tick(), EXIT_OK)
  assert.deepEqual(loadState(project.ctx).holds.map((hold) => hold.kind), ['audit'])
})

test('10 stoppedTime: halts and human holds count once when they overlap; self-clearing holds count apart; open stops run to now', () => {
  const at = (minutes) => new Date(Date.UTC(2026, 10, 15, 0, minutes)).toISOString()
  const events = [
    { ts: at(0), type: 'tick.start' },
    { ts: at(10), type: 'hold', kind: 'audit' },
    { ts: at(20), type: 'hold', kind: 'escalations' },
    { ts: at(40), type: 'hold.cleared', kind: 'escalations' },
    { ts: at(50), type: 'hold.cleared', kind: 'audit' },
    { ts: at(60), type: 'hold', kind: 'baseline' },
    { ts: at(65), type: 'hold.cleared', kind: 'baseline' },
    { ts: at(70), type: 'halt', reason: 'integrity' },
    { ts: at(80), type: 'unhalt' },
    { ts: at(90), type: 'hold', kind: 'review-queue' },
  ]
  const now = Date.parse(at(100))
  const all = stoppedTime(events, { now })
  assert.equal(all.stoppedForHuman.ms, (40 + 10 + 10) * 60000, 'audit 10-50, halt 70-80, review queue 90-now')
  assert.equal(all.stoppedForHuman.longestMs, 40 * 60000)
  assert.equal(all.stoppedForHuman.now, true)
  assert.equal(all.stoppedForHuman.share, 0.6)
  assert.equal(all.stoppedOther.ms, 5 * 60000)
  const window = stoppedTime(events, { since: Date.parse(at(45)), now })
  assert.equal(window.stoppedForHuman.ms, (5 + 10 + 10) * 60000, 'clipped to the window')
  assert.equal(stoppedTime([], { now }).stoppedForHuman.ms, 0)
  assert.equal(unionWithin([], { start: 0, end: 1 }).ms, 0)
  assert.equal(showDuration(0), '0 min')
  assert.equal(showDuration(200 * 60000), '3 h 20 min')
})

test('11 status and metrics report the notices and the time stopped waiting for the human', async () => {
  const project = await startProject({ agents: { w: FIX }, config: { humanQueue: { maxOpenEscalations: 0 } } })
  await openQuestions(project.ctx, 1)
  await project.addTask()
  assert.equal(await project.tick(), EXIT_OK)
  const { statusDocument } = await import('../../src/cli.mjs')
  const status = statusDocument(project.ctx)
  assert.deepEqual(status.notices.map((notice) => notice.kind), ['escalations'])
  assert.equal(status.stoppedForHuman.ms, 0)
  const { computeMetrics } = await import('../../src/metrics.mjs')
  const metrics = await computeMetrics(project.ctx)
  assert.equal(metrics.last24h.stoppedForHuman.ms, 0)
  assert.equal(metrics.allTime.stoppedForHuman.now, false)
})
