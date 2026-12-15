import { requirementTrace } from '../../src/discovery.mjs'
// ratchet progress (section 10.1): goal areas from GOAL.md, a task's area, plain failure reasons, the text.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { areaOf, attentionReport, goalAreas, internalTermsIn, outcomeWords, plainReason, progressLines, progressReport, testFixWords } from '../../src/progress.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { evaluateHolds } from '../../src/holds.mjs'
import { dependencyState, loadTasks, replaceTask, transitionTask } from '../../src/ledger.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const GOAL = `# GOAL
## Success criteria (judged on the running game)
1. **Menu system**: title → how-to-play → options → level select, navigable by keyboard
   *and* touch; a pause menu; settings persist.
2. **Levels**: ≥12 levels from a per-level data table — themes, palettes, fog.
3. **Mechanics**: ≥5 new ones: barge, submerging turtles, long-hop, time pickup, shield.
4. **Audio**: procedural music, ambience and sound effects.
## Constraints
- strict TS
`

test('10.1 the goal areas are the bold labels of the numbered success criteria, with their wrapped text', () => {
  const areas = goalAreas(GOAL)
  assert.deepEqual(areas.map((area) => area.name), ['Menu system', 'Levels', 'Mechanics', 'Audio'])
  assert.match(areas[0].text, /pause menu/, 'continuation lines belong to the criterion')
  assert.deepEqual(goalAreas('no criteria here'), [])
})

test('10.1 a task goes to the area whose criterion it shares the most distinctive words with; keywords help', () => {
  const areas = goalAreas(GOAL)
  const task = (title, goal = '') => ({ title, goal })
  assert.equal(areaOf(task('Pause menu with resume and quit'), areas), 'Menu system')
  assert.equal(areaOf(task('Barge: a rideable platform on the road'), areas), 'Mechanics')
  assert.equal(areaOf(task('Twelve themed levels from the data table'), areas), 'Levels')
  assert.equal(areaOf(task('Refactor the build script'), areas), 'Other')
  assert.equal(areaOf(task('Hiss when the frog drowns'), areas, { Audio: ['hiss'] }), 'Audio', 'progress.areas keywords')
})

test('10.1 failure reasons are plain words', () => {
  assert.match(plainReason({ outcome: 'gate-fail', ended: 'killed', killReason: 'stall' }), /ran out of time/)
  assert.match(plainReason({ outcome: 'scope-violation' }), /files the task was not allowed/)
  assert.match(plainReason({ outcome: 'verify-fail' }), /independent review/)
  assert.equal(plainReason(undefined), 'no attempt yet')
  // A try the operator cancelled (section 11.9) is recorded aborted; it says so, not "interrupted".
  assert.match(outcomeWords({ outcome: 'aborted', ended: 'killed', killReason: 'cancel' }), /^stopped by hand \(task cancel\), this try only; not counted as a failure$/)
  assert.match(outcomeWords({ outcome: 'aborted', ended: 'killed', killReason: 'aborted' }), /cancelled/, 'an aborted try without its kill reason names a cancel among its causes')
})

test('10.1 the text has no internal terms', () => {
  const now = Date.parse('2026-11-16T12:00:00Z')
  const lines = progressLines({
    areas: [{ name: 'Menu system', done: 2, awaitingOperatorReview: 1, queued: 3, recent: [{ id: 'T1', title: 'Pause menu', at: '2026-11-16T11:30:00Z' }], now: [{ id: 'T2', title: 'Touch menus', startedAt: '2026-11-16T11:50:00Z' }], next: [{ id: 'T3', title: 'Level select' }] }],
    needsYou: [{ id: 'E0001', question: 'Should the shield stack?' }],
    struggling: [{ id: 'T9', title: 'Turtles dive', attempts: 3, reason: 'the worker ran out of time before finishing' }],
    pace: { sinceHours: 24, finished: 2, lastFinishedMinutesAgo: 30 },
  }, { now })
  const text = lines.join('\n')
  assert.match(text, /Menu system: 2 finished, 1 available for operator review, 1 being built, 3 planned/)
  assert.match(text, /done 30 min ago: Pause menu/)
  assert.match(text, /being built now \(10 min in\): Touch menus/)
  assert.match(text, /Should the shield stack\?/)
  assert.match(text, /Turtles dive: 3 tries; last time the worker ran out of time/)
  for (const term of ['gate', 'ledger', 'hold', 'dispatch', 'tick', 'escalation', 'integration', 'attempt', 'tier']) {
    assert.doesNotMatch(text.toLowerCase(), new RegExp(`\\b${term}`), `no "${term}"`)
  }
})

test('7.9 a task whose test was wrong is described in plain words', () => {
  const broken = (status) => ({ status: 'blocked', statusReason: 'check-broken', testFixes: status === null ? [] : [{ status }] })
  assert.equal(testFixWords(broken('due')), 'the test for this task was wrong and is being fixed')
  assert.equal(testFixWords(broken(null)), 'the test for this task was wrong and is being fixed')
  assert.match(testFixWords(broken('awaiting-approval')), /ready for the operator to review/)
  assert.match(testFixWords(broken('failed')), /could not be fixed automatically/)
  assert.equal(testFixWords({ status: 'ready', statusReason: 'test-fixed' }), null)
  for (const status of ['due', 'awaiting-approval', 'failed']) assert.deepEqual(internalTermsIn(testFixWords(broken(status))), [])
  const lines = progressLines({ areas: [], needsYou: [], struggling: [], fixingTests: [{ id: 'T1', title: 'Pause menu', words: testFixWords(broken('due')) }], pace: { sinceHours: 24, finished: 0, lastFinishedMinutesAgo: null } }, { now: Date.now() })
  assert.match(lines.join('\n'), /Tests being fixed:\n {2}Pause menu: the test for this task was wrong and is being fixed/)
})

test('an accepted replacement clears obsolete work without asking the product owner or dropping dependencies', async () => {
  const p = await makeProject({ config: { humanQueue: { maxOpenEscalations: 1, onFull: 'hold' } } })
  const { ctx } = p
  for (const id of ['old', 'old-retry']) {
    p.task({ id })
    transitionTask(ctx, id, 'blocked', { reason: 'broken test' })
    await openEscalation(ctx, { kind: 'task-blocked', taskId: id, question: 'The test file is missing.', notify: false })
  }
  p.task({ id: 'next', deps: ['old', 'old-retry'] })
  p.task({ id: 'replacement' })
  const before = progressReport(ctx)
  assert.deepEqual(before.needsYou, [])
  assert.equal(before.operatorIssues.length, 2)
  assert.equal(before.areas.flatMap((area) => area.next).some(({ id }) => id === 'next'), false)
  assert.ok((await evaluateHolds(ctx, { state: p.state() })).some(({ kind }) => kind === 'escalations'))

  await assert.rejects(replaceTask(ctx, 'old', 'replacement'), /must have an accepted change/)
  transitionTask(ctx, 'replacement', 'running', { lease: { lockToken: 'test', attempt: 1, startedAt: ctx.clock.iso() } })
  transitionTask(ctx, 'replacement', 'accepted', { change: (task) => {
    task.accepted = { commit: p.head, tree: p.treeOf(p.head), base: p.head, at: ctx.clock.iso(), receipt: 'evidence/replacement/gate.json' }
  } })
  for (const id of ['old', 'old-retry']) await replaceTask(ctx, id, 'replacement')

  const afterReport = progressReport(ctx)
  assert.deepEqual(afterReport.needsYou, [])
  assert.deepEqual(afterReport.operatorIssues, [])
  assert.deepEqual(p.reload('next').deps, ['old', 'old-retry'])
  assert.deepEqual(afterReport.areas.flatMap((area) => area.next).map(({ id }) => id), ['next'])
  assert.equal((await evaluateHolds(ctx, { state: p.state() })).some(({ kind }) => kind === 'escalations'), false)

  const discovery = { phase: 'building', questions: [{ id: 'style', required: true, answer: null, prompt: 'Which art direction do you prefer?' }], elements: [] }
  assert.equal(attentionReport(ctx, loadTasks(ctx), discovery).userDecisions[0].question, 'Which art direction do you prefer?')

  // If the accepted change is later rolled back, neither old dependency is satisfied.
  transitionTask(ctx, 'replacement', 'ready', { reason: 'regression-batch', by: 'regression-batch', change: (task) => { task.accepted = null } })
  assert.equal(dependencyState(p.reload('next'), new Map(loadTasks(ctx).map((task) => [task.id, task]))).state, 'waiting')
})

test('discovery trace counts explicit task links to approved positive scope and preserves legacy gaps', () => {
  const plan = { revision: 'approved', requirements: [{id:'route', disposition:'required'}, {id:'art', disposition:'required'}, {id:'extra', disposition:'optional'}], elements:[{id:'game', requirements:['route','extra']}] }
  const row = (id, status, requirements) => ({ id, status, requirements, element:'game' })
  const trace = requirementTrace(plan, [row('A','accepted',['route','route']), row('B','ready',['route']), row('C','merged'), row('D','superseded',['route']), row('E','ready',['extra']), row('F','ready',['art'])])
  assert.deepEqual(trace, { revision: 'approved', requirements: [{id:'route',finished:['A'],open:['B']}, {id:'art',finished:[],open:[]}], unlinked:['C','F'] })
})

test('exact acceptance labels from imported briefs link to their parent once, within the approved element', () => {
  const requirements = [
    { id: 'R11', disposition: 'required', acceptance: ['R11-02: Continue fairly', 'R11-05: Recover saves', 'X: shared label'] },
    { id: 'R19', disposition: 'required', acceptance: ['X: shared label'] },
  ]
  const plan = { requirements, elements: [{ id: 'game', requirements: ['R11'] }] }
  const task = (id, refs) => ({ id, element: 'game', status: 'ready', requirements: refs })
  const trace = requirementTrace(plan, [task('linked', ['R11-02','R11-05']), task('unknown',['R11-99']), task('ambiguous',['X']), task('outside',['R19'])])
  assert.deepEqual(trace.requirements[0].open, ['linked'])
  assert.deepEqual(trace.unlinked, ['unknown','ambiguous','outside'])
})
