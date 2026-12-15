/**
 * Unit tests for src/teeth.mjs (docs/QUALITY.md section Q13): which task is measured next, the
 * measurement on the lines an accepted change added, the record and the metric.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { measureTeeth, nextTeethTask, recordTeeth, teethSummary } from '../../src/teeth.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const accepted = (id, at, extra = {}) => ({ id, accepted: { base: 'b', commit: 'c', at }, ...extra })

test('nextTeethTask: the newest accepted builder task that has no record yet', () => {
  const tasks = [
    accepted('OLD', '2026-11-19T00:00:01.000Z'),
    accepted('NEW', '2026-11-19T00:00:03.000Z'),
    accepted('REFACTOR', '2026-11-19T00:00:04.000Z', { profile: 'refactorer' }),
    accepted('TESTS', '2026-11-19T00:00:05.000Z', { profile: 'test-steward' }),
    { id: 'READY', accepted: null },
  ]
  assert.equal(nextTeethTask(tasks, {}).id, 'NEW')
  assert.equal(nextTeethTask(tasks, { teeth: { NEW: {} } }).id, 'OLD')
  assert.equal(nextTeethTask(tasks, { teeth: { NEW: {}, OLD: {} } }), null, 'maintenance tasks are not measured: their proof is of another kind')
  assert.equal(nextTeethTask([], {}), null)
})

test('teethSummary: over the tasks measured to a score', () => {
  assert.equal(teethSummary({}), null)
  assert.equal(teethSummary({ teeth: { A: { state: 'unknown', score: null } } }), null)
  const state = { teeth: { A: { state: 'measured', score: 0 }, B: { state: 'measured', score: 1 }, C: { state: 'measured', score: 0.5 }, D: { state: 'undetermined', score: null } } }
  assert.deepEqual(teethSummary(state), { tasks: 3, median: 0.5, withoutTeeth: 1 })
  assert.deepEqual(teethSummary({ teeth: { A: { state: 'measured', score: 0 }, B: { state: 'measured', score: 0.5 } } }), { tasks: 2, median: 0.25, withoutTeeth: 1 })
})

const BEFORE = 'export const total = (a, b) => a + b\n'
const AFTER = `${BEFORE}export const isAdult = (age) => age >= 18\n`
const check = (body) => `import { isAdult, total } from '../src/calc.mjs'\n${body}\n`

/** A project whose second commit adds one line of logic, as an accepted task's change would. */
async function acceptedChange(tests) {
  const project = await makeProject({ files: { 'src/calc.mjs': BEFORE, 'docs/notes.txt': 'notes\n', ...tests } })
  project.write('src/calc.mjs', AFTER)
  project.write('docs/notes.txt', 'more notes\n')
  const commit = project.commit('isAdult')
  const task = { id: 'AGE', check: { cmd: 'node test/age.check.mjs', timeoutSec: 30 }, extraChecks: [{ id: 'V1', cmd: 'node hidden.mjs', timeoutSec: 30, origin: 'verifier' }], accepted: { base: project.head, commit, at: '2026-11-19T00:00:01.000Z' } }
  return { project, task, commit }
}
const isSource = (path) => path.startsWith('src/')

test('measureTeeth plants bugs only on the lines the change added, against the task\'s own check', async () => {
  // The check pins isAdult and says nothing about total: only the new line is measured, so the score is 1.
  const { project, task, commit } = await acceptedChange({ 'test/age.check.mjs': check('if (isAdult(18) !== true || isAdult(17) !== false) process.exit(1)') })
  const { record, survivors, aborted } = await measureTeeth(project.ctx, { task, isSource })
  assert.equal(aborted, false)
  assert.deepEqual([record.state, record.score, record.survived, record.commit], ['measured', 1, 0, commit])
  assert.ok(record.sample >= 2, 'the comparison and the number')
  assert.deepEqual(record.files, ['src/calc.mjs'], 'a file that is not source is not measured')
  assert.deepEqual(survivors, [])
})

test('measureTeeth: a check that would accept almost anything scores 0, and names the survivors', async () => {
  const { project, task } = await acceptedChange({ 'test/age.check.mjs': check('if (isAdult(40) !== true) process.exit(1)') })
  const { record, survivors } = await measureTeeth(project.ctx, { task, isSource })
  assert.deepEqual([record.state, record.score, record.caught], ['measured', 0, 0])
  assert.equal(survivors.length, record.survived)
  assert.ok(survivors.every((entry) => entry.path === 'src/calc.mjs' && entry.survivor.line === 2))
})

test('measureTeeth: a change without a source file is unknown; a check that fails on its own commit is undetermined', async () => {
  const { project, task } = await acceptedChange({ 'test/age.check.mjs': check('process.exit(0)') })
  const none = await measureTeeth(project.ctx, { task, isSource: () => false })
  assert.deepEqual([none.record.state, none.record.reason, none.record.score], ['unknown', 'no-source-file', null])

  const red = await acceptedChange({ 'test/age.check.mjs': 'process.exit(1)\n' })
  const failed = await measureTeeth(red.project.ctx, { task: red.task, isSource })
  assert.deepEqual([failed.record.state, failed.record.reason, failed.record.score], ['undetermined', 'control-failed', null])
})

test('recordTeeth stores the record by task and journals it', async () => {
  const project = await makeProject()
  const state = project.state()
  recordTeeth(project.ctx, state, 'AGE', { at: '2026-11-19T00:00:02.000Z', commit: 'c', state: 'measured', reason: '', score: 0.5, caught: 1, survived: 1, sample: 2, files: ['src/calc.mjs'] })
  assert.equal(state.teeth.AGE.score, 0.5)
  assert.equal(project.state().teeth.AGE.sample, 2)
  assert.deepEqual(project.journal('task.teeth').map((event) => [event.taskId, event.state, event.score, event.caught, event.survived]), [['AGE', 'measured', 0.5, 1, 1]])
})
