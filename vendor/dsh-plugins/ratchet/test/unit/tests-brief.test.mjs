// FLOW.md F11.8 (FL-11c): what agents are told of the test catalogue. The worker's block and its ranking
// file, the reviewer's and the planner's slices, and the check that is the whole suite.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { RANKING_FILE, SLICE_LINES, TESTS_HEADING, narrowCommand, plannerTestsSlice, renderTestsBlock, reviewerTestsSlice, workerTestsBlock } from '../../src/tests-brief.mjs'
import { recordRun } from '../../src/test-runs.mjs'
import { testId } from '../../src/test-ids.mjs'
import { changeState } from '../../src/regression.mjs'
import { deniedCommands, verifierPrompt, workerBrief } from '../../src/brief.mjs'
import { FULL_SUITE, fullSuiteProblem } from '../../src/lint.mjs'
import { loadCatalogue } from '../../src/tests.mjs'
import { submitTasks } from '../../src/contract.mjs'
import { loadTask } from '../../src/ledger.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { cleanup as cleanupTicks, startProject } from '../helpers/unit-tick.mjs'

after(() => {
  cleanup()
  cleanupTicks()
})

const holding = (ctx) => ({ ...ctx, lock: { token: 'test' } })
const LIMITS = { maxChars: 600, maxTests: 5, budgetSec: 120 }
const BLOCK = { tests: { catalogue: 'on', brief: { block: 'on', ...LIMITS } } }
const SUITE = { project: { regression: { cmd: 'node --test', format: 'tap', schedule: 'batched' } } }
const scratch = () => mkdtempSync(join(tmpdir(), 'ratchet-tests-brief-'))

/**
 * 5,000 suite targets, and 40 task checks that protect `src/hot.mjs` (measured, strengths 0.5 to 0.99, each
 * with a recorded cost); task `W` changes `src/hot.mjs`.
 */
async function hotProject(config = BLOCK) {
  const project = await makeProject({ config: { ...config, ...SUITE } })
  for (let n = 0; n < 40; n += 1) project.task({ id: `P${n}`, check: { cmd: `node test/p${n}.test.mjs`, timeoutSec: 30 } })
  project.task({ id: 'W', scope: ['src/hot.mjs'], check: { cmd: 'node test/w.test.mjs', timeoutSec: 30 } })
  const ctx = holding(project.ctx)
  recordRun(ctx, { by: 'batch', suite: 'regression', full: true, outcomes: Array.from({ length: 5000 }, (_, n) => ({ id: testId.suite('regression', `test/s${n}.test.mjs`), state: 'pass', ms: n % 300 })) })
  recordRun(ctx, { by: 'gate', outcomes: Array.from({ length: 40 }, (_, n) => ({ id: testId.check(`P${n}`), state: 'pass', ms: 1000 + 500 * n })) })
  const protection = { 'src/hot.mjs': { path: 'src/hot.mjs', commit: project.head, state: 'measured', score: 0.9, checks: Array.from({ length: 40 }, (_, n) => `node test/p${n}.test.mjs`) } }
  changeState(ctx, null, (state) => { state.protection = protection })
  return { project, ctx }
}

describe('F11.8 the worker\'s block', () => {
  test('on 5,000 targets and 40 checks protecting the changed file: at most maxChars and maxTests lines; the rest is in the ranking file', async () => {
    const { project, ctx } = await hotProject()
    const dir = scratch()
    const task = loadTask(ctx, 'W')
    const block = await workerTestsBlock(ctx, task, { dir })
    // The last line names the ranking file; its path is not part of the budget (a long TMPDIR must not cost a test).
    const said = block.split('\n').filter((line) => !line.startsWith('More: ')).join('\n')
    assert.ok(said.length <= LIMITS.maxChars, `${said.length} characters`)
    assert.equal(block.split('\n').at(-1), `More: ${join(dir, RANKING_FILE)}.`)
    const named = block.split('\n').filter((line) => line.startsWith('- '))
    assert.ok(named.length <= LIMITS.maxTests + 1, `${named.length} lines`)
    assert.match(named[0], /node test\/w\.test\.mjs` · your task's check/)
    assert.ok(named.slice(1).every((line) => / · \d+ s · protects src\/hot\.mjs$/.test(line)), named.join('\n'))
    assert.match(block, /When you finish, Ratchet runs your check\./)
    assert.match(block, /The whole suite runs later, on the accepted work: not your job\./)
    const ranking = readFileSync(join(dir, RANKING_FILE), 'utf8')
    assert.match(block, new RegExp(`More: ${join(dir, RANKING_FILE).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`))
    const rows = ranking.split('\n').filter((line) => line.startsWith('| `node test/p'))
    assert.equal(rows.length, 40, 'every protecting check is in the ranking file')
    assert.equal(ranking.includes('node test/w.test.mjs` |'), false, 'the task\'s own check is named in the block, not ranked again')
  })

  test('the strongest per second first, within the time budget; nothing protecting: one line', () => {
    const now = [
      { command: 'a', ms: 2000, why: 'protects src/x.mjs' },
      { command: 'too-long', ms: 200_000, why: 'protects src/x.mjs' },
      { command: 'b', ms: 1000, why: 'proves R1' },
    ]
    const facts = { checkCmd: 'own', gateSuite: 'all', laterSuite: false, rankingPath: null }
    const block = renderTestsBlock({ now, facts, limits: LIMITS })
    assert.deepEqual(block.split('\n'), [
      'Run while you work (most likely to catch a mistake in what you change):',
      '- `own` · your task\'s check',
      '- `a` · 2 s · protects src/x.mjs',
      '- `b` · 1 s · proves R1',
      'When you finish, Ratchet runs your check and the whole test suite. You need not.',
    ])
    assert.equal(renderTestsBlock({ now: [], facts, limits: LIMITS }).split('\n')[0], 'No test protects the files of this task yet; your check is the only one.')
  })

  test('with the block off the brief is byte for byte what it was; with it on, the section follows the task', async () => {
    const off = await hotProject({ tests: { catalogue: 'on' } })
    const task = loadTask(off.ctx, 'W')
    assert.equal(await workerTestsBlock(off.ctx, task, { dir: scratch() }), null)
    const plain = workerBrief(off.ctx, { task })
    assert.equal(workerBrief(off.ctx, { task, testsBlock: null }), plain)
    assert.equal(plain.includes(TESTS_HEADING), false)
    const told = workerBrief(off.ctx, { task, testsBlock: 'Run while you work: x' })
    assert.ok(told.includes(`## ${TESTS_HEADING}\n\nRun while you work: x`))
    assert.equal(told.replace(`\n\n## ${TESTS_HEADING}\n\nRun while you work: x`, ''), plain)
  })
})

describe('F11.8 the block follows the task\'s profile (NX-8, QUALITY.md Q2)', () => {
  test('a refactorer\'s or a test steward\'s gate runs the whole suite under the batched schedule: the block says so, and never that the suite is not its job', async () => {
    const { project, ctx } = await hotProject()
    for (const profile of ['refactorer', 'test-steward']) project.task({ id: profile === 'refactorer' ? 'R' : 'S', profile, scope: ['src/hot.mjs'], check: { cmd: `node test/${profile}.test.mjs`, timeoutSec: 30 } })
    const builder = await workerTestsBlock(ctx, loadTask(ctx, 'W'), { dir: scratch() })
    assert.match(builder, /The whole suite runs later, on the accepted work: not your job\./, 'a builder\'s suite is the batch\'s')
    for (const id of ['R', 'S']) {
      const block = await workerTestsBlock(ctx, loadTask(ctx, id), { dir: scratch() })
      assert.match(block, /When you finish, Ratchet runs your check and the whole test suite\. You need not\./, id)
      assert.doesNotMatch(block, /not your job/, id)
    }
  })
})

describe('F11.8 a suite target in the block', () => {
  test('is named by the suite\'s command for that target when the suite reads RATCHET_TEST_TARGETS, else only in the ranking file; the plugin lets that run through', async () => {
    const config = (select) => ({ project: { regression: { cmd: 'node test/run.mjs', select } } })
    const target = { id: testId.suite('regression', 'test/unit/slug.test.mjs'), command: 'node test/run.mjs' }
    assert.equal(narrowCommand(config({ map: [{ paths: ['src/**'], targets: ['test/unit/slug.test.mjs'] }] }), target), 'RATCHET_TEST_TARGETS=test/unit/slug.test.mjs node test/run.mjs')
    assert.equal(narrowCommand(config(null), target), null)
    assert.equal(narrowCommand(config({ cmd: 'x' }), { id: testId.suite('regression', '*'), command: 'node test/run.mjs' }), null)
    assert.equal(narrowCommand(config(null), { id: testId.check('T1'), command: 'node test/t1.mjs' }), 'node test/t1.mjs')
    const { checkCommandCall } = await import('../../../ratchet-gate/lib.js')
    const plugin = (select) => ({ checks: [{ id: 'check', cmd: 'node test/w.mjs' }], deniedCommands: deniedCommands({ ...config(select), limits: {} }) })
    const selecting = plugin({ cmd: 'node test/select.mjs' })
    assert.deepEqual(checkCommandCall(selecting, 'bash', { command: "RATCHET_TEST_TARGETS='test/unit/slug.test.mjs' node test/run.mjs" }), { allow: true })
    assert.equal(checkCommandCall(selecting, 'bash', { command: 'node test/run.mjs' }).allow, false, 'the whole suite is still the supervisor\'s')
    assert.equal(checkCommandCall(selecting, 'bash', { command: 'RATCHET_TEST_TARGETS= node test/run.mjs' }).allow, false)
    assert.equal(checkCommandCall(plugin(null), 'bash', { command: "RATCHET_TEST_TARGETS='x' node test/run.mjs" }).allow, false, 'without a selector the suite may not read it')
  })
})

describe('the deny list and a task\'s own check', () => {
  test('without a selector too, a task\'s own check that contains the regression command passes; any other run of the suite is still the supervisor\'s', async () => {
    const { checkCommandCall } = await import('../../../ratchet-gate/lib.js')
    const config = { project: { regression: { cmd: 'node test/run.mjs', select: null } }, limits: { workerDeniedCommands: [{ pattern: 'rm -rf /', reason: 'no' }] } }
    const task = (cmd) => ({ checks: [{ id: 'check', cmd }], deniedCommands: deniedCommands(config) })
    const own = 'node test/run.mjs test/unit/slug.test.mjs'
    assert.deepEqual(checkCommandCall(task(own), 'bash', { command: own }), { allow: true }, 'its check runs part of the suite')
    assert.deepEqual(checkCommandCall(task('node test/run.mjs'), 'bash', { command: '  node   test/run.mjs ' }), { allow: true }, 'its check is the whole suite, as the command reads after white space folds')
    const refused = checkCommandCall(task('node test/w.mjs'), 'bash', { command: 'node test/run.mjs' })
    assert.equal(refused.allow, false, 'the suite itself is still the supervisor\'s')
    assert.match(refused.message, /Run the task's check \(node test\/w\.mjs\)/)
    assert.equal(checkCommandCall(task(own), 'bash', { command: 'node test/run.mjs test/unit/other.test.mjs' }).allow, false, 'only its own check, not another target')
    assert.equal(checkCommandCall(task('rm -rf /'), 'bash', { command: 'rm -rf /' }).allow, false, 'a person\'s own deny entry holds even for a check')
  })
})

describe('F11.7 the selector relation', () => {
  test('a map entry\'s targets protect the tip\'s files its globs match; the worker\'s block names them by their narrow command', async () => {
    const select = { map: [{ paths: ['src/**'], targets: ['test/unit/a.test.mjs', 'test/ui/a.test.mjs'] }], runner: ['test/run.mjs'] }
    const project = await makeProject({ files: { 'src/a.mjs': 'export const a = 1\n', 'README.md': 'x\n' }, config: { ...BLOCK, project: { protected: ['test/**'], regression: { cmd: 'node test/run.mjs', format: 'tap', schedule: 'batched', select } } } })
    project.task({ id: 'W', scope: ['src/a.mjs'], check: { cmd: 'node test/w.test.mjs', timeoutSec: 30 } })
    const ctx = holding(project.ctx)
    recordRun(ctx, { by: 'batch', suite: 'regression', full: true, outcomes: ['test/unit/a.test.mjs', 'test/ui/a.test.mjs', 'test/unit/b.test.mjs'].map((target) => ({ id: testId.suite('regression', target), state: 'pass', ms: 2000 })) })
    const catalogue = await loadCatalogue(ctx, { rebuild: true })
    assert.deepEqual(catalogue.byPath['src/a.mjs'], ['suite:regression:test/ui/a.test.mjs', 'suite:regression:test/unit/a.test.mjs'])
    assert.equal(catalogue.byPath['README.md'], undefined)
    assert.deepEqual(catalogue.tests['suite:regression:test/unit/a.test.mjs'].protects.map((entry) => [entry.path, entry.by]), [['src/a.mjs', 'selector']])
    const block = await workerTestsBlock(ctx, loadTask(ctx, 'W'), { dir: scratch() })
    assert.match(block, /- `RATCHET_TEST_TARGETS=test\/unit\/a\.test\.mjs node test\/run\.mjs` · 2 s · protects src\/a\.mjs/)
  })
})

describe('F11.8 the reviewer\'s and the planner\'s slices', () => {
  test('the reviewer gets at most five tests near the change that its gate did not run; nothing when the gate ran them all', async () => {
    const { ctx } = await hotProject()
    const all = Array.from({ length: 40 }, (_, n) => testId.check(`P${n}`))
    const slice = await reviewerTestsSlice(ctx, { changed: ['src/hot.mjs'], ran: all.slice(0, 2) })
    const lines = slice.split('\n')
    assert.equal(lines.length, 1 + SLICE_LINES)
    assert.ok(lines.slice(1).every((line) => /^- `node test\/p\d+\.test\.mjs` · protects src\/hot\.mjs$/.test(line)))
    assert.equal(await reviewerTestsSlice(ctx, { changed: ['src/hot.mjs'], ran: all }), null)
    assert.equal(await reviewerTestsSlice(ctx, { changed: ['src/cold.mjs'], ran: [] }), null)
    assert.ok(verifierPrompt({ task: { title: 't', goal: 'g', acceptance: [], check: 'c' }, diffFile: 'd', testsSlice: slice }).includes(`## Tests near this change\n\n${slice}`))
    assert.equal(verifierPrompt({ task: { title: 't', goal: 'g', acceptance: [], check: 'c' }, diffFile: 'd' }).includes('Tests near this change'), false)
  })

  test('the planner gets at most five unprotected or weak paths, the weakest first; nothing when all are protected', async () => {
    const { ctx } = await hotProject()
    assert.equal(await plannerTestsSlice(ctx, []), null, 'src/hot.mjs is protected strongly')
    const many = Array.from({ length: 8 }, (_, n) => `src/bare${n}.mjs`)
    const slice = await plannerTestsSlice(ctx, many)
    assert.equal(slice.split('\n').length, 1 + SLICE_LINES)
    assert.match(slice, /^Source files that no test protects, or only weakly/)
    changeState(ctx, null, (state) => { state.protection['src/hot.mjs'].score = 0.2 })
    await loadCatalogue(ctx, { rebuild: true })
    assert.match(await plannerTestsSlice(ctx, []), /- src\/hot\.mjs: protected weakly \(20% of planted bugs caught\)/)
  })
})

describe('F11.8 a check that is the whole suite', () => {
  test('the problem names the suite; a check that only runs some tests is not one', () => {
    const config = { project: { regression: { cmd: 'npm test' } } }
    const task = (cmd) => ({ check: { cmd }, extraChecks: [] })
    assert.equal(fullSuiteProblem(config, task('npm test')).code, FULL_SUITE)
    assert.equal(fullSuiteProblem(config, task('npm ci && npm test')).code, FULL_SUITE)
    assert.equal(fullSuiteProblem(config, task('node --test test/one.test.mjs')), null)
    assert.equal(fullSuiteProblem({ project: { regression: { cmd: '' } } }, task('npm test')), null)
  })

  // A planned task refused this way reaches the planner's next prompt through its refused section (QUALITY.md
  // Q8, `refusedTasks`), as every contract refusal does: its reason is "lint" and its detail this message.
  for (const mode of ['warn', 'refuse']) {
    test(`tests.fullSuiteCheck "${mode}": a task whose check is the suite is ${mode === 'warn' ? 'admitted and flagged' : 'refused with the reason'}`, async () => {
      const suite = 'node -e "process.exit(0)"'
      const project = await startProject({ config: { tests: { fullSuiteCheck: mode }, project: { regression: { cmd: suite, timeoutSec: 30 } } } })
      const [result] = await submitTasks(project.ctx, [{ id: 'whole', title: 'whole', goal: 'make it', check: { cmd: `${suite} && test -f src/whole.txt`, timeoutSec: 30 } }], { origin: 'human' })
      const [lint] = project.events('task.lint')
      assert.deepEqual([lint.taskId, lint.mode, lint.problems[0].code], ['whole', mode, FULL_SUITE])
      if (mode === 'warn') {
        assert.equal(result.admitted, true)
        assert.equal(project.task('whole').status, 'ready')
      } else {
        assert.deepEqual([result.admitted, result.result, project.task('whole').status], [false, 'lint', 'rejected'])
        assert.match(result.detail, /runs the whole test suite \(`node -e "process.exit\(0\)"`\)/)
      }
    })
  }

  test('with the default ("allow") nothing is said', async () => {
    const suite = 'node -e "process.exit(0)"'
    const project = await startProject({ config: { project: { regression: { cmd: suite, timeoutSec: 30 } } } })
    const [result] = await submitTasks(project.ctx, [{ id: 'whole', title: 'whole', goal: 'make it', check: { cmd: `${suite} && test -f src/whole.txt`, timeoutSec: 30 } }], { origin: 'human' })
    assert.equal(result.admitted, true)
    assert.deepEqual(project.events('task.lint'), [])
  })
})
