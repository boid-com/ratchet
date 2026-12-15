/**
 * Unit tests for src/protection.mjs, src/mutantspec.mjs and bin/protection-check.mjs (docs/QUALITY.md
 * section Q5): protecting checks, the measurement with its controls, the remembered record and the
 * licence, and the check that asks "is this planted bug caught?".
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT, caught, healLeftover, main, noteFile } from '../../bin/protection-check.mjs'
import { DEFAULTS } from '../../src/config.mjs'
import { listMutants } from '../../src/mutate.mjs'
import { decodeSpec, encodeSpec } from '../../src/mutantspec.mjs'
import {
  changeLicence, measureProtection, protectingChecks, protectionOf, recordProtection, refactorLicence, taskCheckMap,
} from '../../src/protection.mjs'
import { preservationStep } from '../../src/preservation.mjs'
import { waitFor } from '../helpers/kit.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

const BIN = fileURLToPath(new URL('../../bin/protection-check.mjs', import.meta.url))
const scratch = []
after(() => {
  cleanup()
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

const SOURCE = 'export const isAdult = (age) => age >= 18\nexport const total = (a, b) => a + b\n'
/** Notices every mutant of SOURCE: the boundary, the number and the operator. */
const STRONG = "import assert from 'node:assert/strict'\nimport { isAdult, total } from '../src/calc.mjs'\nassert.equal(isAdult(18), true)\nassert.equal(isAdult(17), false)\nassert.equal(total(2, 3), 5)\n"
/** Runs the code and asserts nothing a mutant changes. */
const WEAK = "import assert from 'node:assert/strict'\nimport { isAdult, total } from '../src/calc.mjs'\nassert.equal(typeof isAdult(40), 'boolean')\nassert.equal(total(0, 0), 0)\n"
/** Fails as soon as the file's bytes change at all: it would "catch" every mutant, and the null mutant. */
const HASHING = "import { readFileSync } from 'node:fs'\nif (readFileSync('src/calc.mjs', 'utf8').length !== " + SOURCE.length + ') process.exit(1)\n'

/** A loop: with `n -= 1` changed to `n += 1` or `n -= 0` it never ends. */
const LOOP = 'export function countdown(n) {\n  let steps = 0\n  while (n > 0) {\n    n -= 1\n    steps += 1\n  }\n  return steps\n}\n'
const LOOP_TEST = "import assert from 'node:assert/strict'\nimport { countdown } from '../src/loop.mjs'\nassert.equal(countdown(3), 3)\n"

const FILES = {
  'src/plain.mjs': "// a greeting\nexport const greeting = 'hello'\n",
  'src/loop.mjs': LOOP,
  'test/loop.test.mjs': LOOP_TEST,
  'src/calc.mjs': SOURCE,
  'test/strong.test.mjs': STRONG,
  'test/weak.test.mjs': WEAK,
  'test/hashing.test.mjs': HASHING,
  'test/red.test.mjs': 'process.exit(1)\n',
}
const check = (name) => ({ cmd: `node test/${name}.test.mjs`, timeoutSec: 30 })
const measure = async (checks, extra = {}) => {
  const project = await makeProject({ files: FILES })
  const record = await measureProtection(project.ctx, { commit: project.head, path: 'src/calc.mjs', checks, sample: 20, ...extra })
  return { project, record }
}

describe('measureProtection', () => {
  test('tests that pin the behaviour catch every planted bug: score 1', async () => {
    const { record, project } = await measure([check('strong')])
    assert.equal(record.state, 'measured')
    assert.equal(record.score, 1)
    assert.ok(record.sample >= 3, `at least the boundary, the number and the operator: ${record.sample}`)
    assert.equal(record.caught, record.sample)
    assert.deepEqual(record.survivors, [])
    assert.equal(record.path, 'src/calc.mjs')
    assert.equal(record.commit, project.head)
    assert.match(record.blob, /^[0-9a-f]{40}$/)
    assert.deepEqual(record.checks, ['node test/strong.test.mjs'])
    assert.equal(record.aborted, false)
  })

  test('tests that assert nothing let every planted bug through: score 0, with the survivors by line', async () => {
    const { record } = await measure([check('weak')])
    assert.equal(record.state, 'measured')
    assert.equal(record.score, 0)
    assert.equal(record.survived, record.sample)
    assert.equal(record.survivors.length, record.sample)
    for (const survivor of record.survivors) {
      assert.ok([1, 2].includes(survivor.line))
      assert.ok(Number.isInteger(survivor.column))
      assert.match(survivor.description, /^src\/calc\.mjs:[12] /)
      assert.ok(SOURCE.split('\n')[survivor.line - 1].includes(survivor.text))
    }
  })

  test('a mutant is caught when any one protecting check fails', async () => {
    const { record } = await measure([check('weak'), check('strong')])
    assert.equal(record.score, 1)
  })

  test('no protecting check, no such file, no mutant: unknown, never a number', async () => {
    const none = await measure([])
    assert.deepEqual([none.record.state, none.record.reason, none.record.score], ['unknown', 'no-check', null])

    const project = await makeProject({ files: { ...FILES, 'src/data.mjs': 'export const NAME = "calc"\n' } })
    const missing = await measureProtection(project.ctx, { commit: project.head, path: 'src/absent.mjs', checks: [check('strong')] })
    assert.deepEqual([missing.state, missing.reason], ['unknown', 'no-file'])
    const inert = await measureProtection(project.ctx, { commit: project.head, path: 'src/data.mjs', checks: [check('strong')] })
    assert.deepEqual([inert.state, inert.reason, inert.score], ['unknown', 'no-mutant', null])
  })

  test('a check that fails on the unchanged file decides nothing: undetermined, no number', async () => {
    const { record } = await measure([check('red')])
    assert.deepEqual([record.state, record.reason, record.score, record.sample], ['undetermined', 'control-failed', null, 0])
    assert.match(record.detail, /node test\/red\.test\.mjs/)
  })

  test('a check that fails on a change no program can observe would catch everything: undetermined', async () => {
    const { record } = await measure([check('hashing')])
    assert.deepEqual([record.state, record.reason, record.score], ['undetermined', 'null-mutant-caught', null])
  })

  test('a planted bug that makes the code run forever is caught: tests that do not finish did not pass', async () => {
    const project = await makeProject({ files: FILES })
    const started = Date.now()
    // Line 4 is `n -= 1`: `+=` and `-= 0` never end, `-= 2` ends with the wrong count.
    const record = await measureProtection(project.ctx, { commit: project.head, path: 'src/loop.mjs', checks: [{ cmd: 'node test/loop.test.mjs', timeoutSec: 2 }], lines: [4], sample: 20 })
    assert.equal(record.state, 'measured')
    assert.ok(record.sample >= 2, `the step and its operator: ${record.sample}`)
    assert.deepEqual([record.caught, record.survived, record.undetermined, record.score], [record.sample, 0, 0, 1])
    assert.ok(record.caughtMutants.some((mutant) => mutant.before === '-=' && mutant.after === '+='), 'the endless loop is among the caught')
    assert.ok(Date.now() - started < 20000, 'each endless run is stopped at the planted limit, not at a long timeout')
  })

  test('only the named lines are mutated', async () => {
    const { record } = await measure([check('weak')], { lines: [2] })
    assert.ok(record.sample >= 1)
    assert.ok(record.survivors.every((survivor) => survivor.line === 2))
  })

  test('the time budget stops the run: nothing decided is undetermined', async () => {
    const { record } = await measure([check('weak')], { maxSeconds: 0 })
    assert.deepEqual([record.state, record.reason, record.sample, record.score], ['undetermined', 'no-mutant-decided', 0, null])
  })

  test('an interrupted measurement is marked aborted and carries no number', async () => {
    const controller = new AbortController()
    controller.abort()
    const { record } = await measure([check('strong')], { signal: controller.signal })
    assert.equal(record.aborted, true)
    assert.equal(record.score, null)
  })

  test('the same seed gives the same sample', async () => {
    const a = await measure([check('weak')], { sample: 2, seed: 7 })
    const b = await measure([check('weak')], { sample: 2, seed: 7 })
    assert.deepEqual(a.record.survivors.map((s) => s.id), b.record.survivors.map((s) => s.id))
  })
})

describe('the remembered record and the licence', () => {
  test('recordProtection stores the record by path and journals it; protectionOf answers only for the same file version', async () => {
    const { project, record } = await measure([check('weak')])
    const state = project.state()
    recordProtection(project.ctx, state, record)
    assert.equal(state.protection['src/calc.mjs'].score, 0)
    assert.equal(project.state().protection['src/calc.mjs'].blob, record.blob, 'written to state.json, not only to the copy in memory')
    assert.equal(Object.hasOwn(project.state().protection['src/calc.mjs'], 'aborted'), false)
    const [event] = project.journal('protection.measured')
    assert.deepEqual([event.path, event.state, event.score, event.survived], ['src/calc.mjs', 'measured', 0, record.sample])

    assert.equal(protectionOf(state, { path: 'src/calc.mjs', blob: record.blob }).score, 0)
    assert.equal(protectionOf(state, { path: 'src/calc.mjs', blob: 'f'.repeat(40) }), null, 'another version of the file')
    assert.equal(protectionOf(state, { path: 'src/other.mjs', blob: record.blob }), null)
    assert.equal(protectionOf({}, { path: 'src/calc.mjs', blob: record.blob }), null)
  })

  test('an interrupted measurement is not remembered', async () => {
    const { project, record } = await measure([check('weak')])
    const state = project.state()
    recordProtection(project.ctx, state, { ...record, aborted: true })
    assert.equal(state.protection, undefined)
    assert.deepEqual(project.journal('protection.measured'), [])
  })

  test('refactorLicence: at or above the threshold only; unknown and undetermined are not a licence', () => {
    const config = { stewardship: { refactor: { minProtection: 0.6 } } }
    assert.deepEqual(refactorLicence(config, null), { ok: false, reason: 'not-measured', score: null })
    assert.deepEqual(refactorLicence(config, { state: 'measured', score: 0.6 }), { ok: true, reason: 'licensed', score: 0.6 })
    assert.deepEqual(refactorLicence(config, { state: 'measured', score: 0.59 }), { ok: false, reason: 'below-threshold', score: 0.59 })
    assert.deepEqual(refactorLicence(config, { state: 'unknown', score: null }), { ok: false, reason: 'unknown', score: null })
    assert.deepEqual(refactorLicence(config, { state: 'undetermined', score: null }), { ok: false, reason: 'undetermined', score: null })
  })
})

describe('protecting checks', () => {
  const config = (stewardship = {}, regression = {}) => ({
    project: { regression: { cmd: 'npm test', timeoutSec: 900, ...regression } },
    stewardship: { ...DEFAULTS.stewardship, ...stewardship, tests: { ...DEFAULTS.stewardship.tests, ...(stewardship.tests ?? {}) } },
  })
  const taskChecks = new Map([['src/calc.mjs', [{ cmd: 'node test/a.mjs', timeoutSec: 60, from: 'task:T0001' }]]])

  test('a map entry that covers the file wins', () => {
    const mapped = config({ tests: { map: [{ sources: ['src/**'], cmd: 'npm run unit', timeoutSec: 120 }, { sources: ['lib/**'], cmd: 'npm run lib' }] } })
    assert.deepEqual(protectingChecks(mapped, { path: 'src/calc.mjs', taskChecks, suiteMs: 1000 }), [{ cmd: 'npm run unit', timeoutSec: 120, from: 'map' }])
    assert.deepEqual(protectingChecks(mapped, { path: 'lib/x.mjs' }), [{ cmd: 'npm run lib', timeoutSec: 300, from: 'map' }], 'a default timeout')
  })

  test('otherwise the checks of the tasks that changed the file, at most five', () => {
    assert.deepEqual(protectingChecks(config(), { path: 'src/calc.mjs', taskChecks, suiteMs: 1000 }).map((c) => c.from), ['task:T0001'])
    const many = new Map([['src/calc.mjs', Array.from({ length: 8 }, (_, i) => ({ cmd: `c${i}`, timeoutSec: 60, from: `task:T${i}` }))]])
    assert.equal(protectingChecks(config(), { path: 'src/calc.mjs', taskChecks: many }).length, 5)
  })

  test('otherwise the whole suite, but only when it is known to be quick', () => {
    assert.deepEqual(protectingChecks(config(), { path: 'src/new.mjs', taskChecks, suiteMs: 90_000 }), [{ cmd: 'npm test', timeoutSec: 900, from: 'suite' }])
    assert.deepEqual(protectingChecks(config(), { path: 'src/new.mjs', taskChecks, suiteMs: 121_000 }), [], 'slower than maxSuiteSeconds')
    assert.deepEqual(protectingChecks(config(), { path: 'src/new.mjs', taskChecks, suiteMs: null }), [], 'never measured')
    assert.deepEqual(protectingChecks(config({}, { cmd: '' }), { path: 'src/new.mjs', suiteMs: 10 }), [], 'no regression command')
  })

  test('taskCheckMap: the checks of accepted tasks, by the files their accepted change touched, newest first', async () => {
    const project = await makeProject({ files: FILES })
    project.write('src/calc.mjs', `${SOURCE}export const twice = (a) => a * 2\n`)
    const second = project.commit('twice')
    project.write('src/other.mjs', 'export const one = 1\n')
    const third = project.commit('other')
    const task = (id, base, commit, at, extra = {}) => ({
      id, check: { cmd: `node test/${id}.mjs`, timeoutSec: 60 }, extraChecks: [], accepted: { base, commit, at }, ...extra,
    })
    const tasks = [
      task('T1', project.head, second, '2026-11-19T00:00:01.000Z', { extraChecks: [{ id: 'X1', cmd: 'node test/extra.mjs', timeoutSec: 30, origin: 'human' }, { id: 'V1', cmd: 'node hidden.mjs', timeoutSec: 30, origin: 'verifier' }] }),
      task('T2', second, third, '2026-11-19T00:00:02.000Z'),
      { id: 'T3', check: { cmd: 'node test/T3.mjs', timeoutSec: 60 }, extraChecks: [], accepted: null },
    ]
    const map = await taskCheckMap(project.ctx, { tasks })
    assert.deepEqual(map.get('src/calc.mjs').map((c) => c.cmd), ['node test/T1.mjs', 'node test/extra.mjs'], 'a reviewer-added check is not used')
    assert.deepEqual(map.get('src/other.mjs').map((c) => c.from), ['task:T2'])
    assert.equal(map.has('test/strong.test.mjs'), false)
  })
})

describe('the mutant spec', () => {
  const mutant = { path: 'src/calc.mjs', id: 'abc', line: 1, column: 36, operator: 'relational', before: '>=', after: '>' }
  test('round trip, with defaults', () => {
    const text = encodeSpec({ mutant, cmd: 'node "test/a b.mjs" && echo \'ok\'' })
    assert.match(text, /^[A-Za-z0-9_-]+$/, 'nothing a shell would interpret')
    assert.deepEqual(decodeSpec(text), { spec: { mutant, cmd: 'node "test/a b.mjs" && echo \'ok\'', repeat: 3, timeoutSec: 300 }, problem: null })
  })
  test('what a spec may not be', () => {
    const bad = (spec) => decodeSpec(encodeSpec(spec)).problem
    assert.match(decodeSpec('').problem, /required/)
    assert.match(decodeSpec('%%%').problem, /not base64url JSON/)
    assert.match(bad({ cmd: 'x' }), /needs a mutant/)
    assert.match(bad({ mutant: { ...mutant, path: '/etc/passwd' }, cmd: 'x' }), /inside the checkout/)
    assert.match(bad({ mutant: { ...mutant, path: '../x' }, cmd: 'x' }), /inside the checkout/)
    assert.match(bad({ mutant: { ...mutant, line: 'one' }, cmd: 'x' }), /operator, before, after, line and column/)
    assert.match(bad({ mutant }), /test command/)
    assert.match(bad({ mutant, cmd: 'x', repeat: 0 }), /repeat/)
    assert.match(bad({ mutant, cmd: 'x', timeoutSec: -1 }), /timeoutSec/)
  })
})

describe('changeLicence: the licence at the change (QUALITY.md Q5)', () => {
  /** `total` moves out of src/calc.mjs into a file of its own; calc.mjs re-exports it. */
  const MOVED = { 'src/calc.mjs': "export const isAdult = (age) => age >= 18\nexport { total } from './sum.mjs'\n", 'src/sum.mjs': 'export const total = (a, b) => a + b\n' }
  const covered = (name) => ({ stewardship: { tests: { map: [{ sources: ['src/**'], cmd: `node test/${name}.test.mjs`, timeoutSec: 30 }] } } })
  const isSource = (file) => file.startsWith('src/')
  async function candidateOf(config, files) {
    const project = await makeProject({ files: FILES, config })
    const { commit } = await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files, message: 'a refactoring' })
    const licence = await changeLicence(project.ctx, { base: project.head, candidate: commit, tasks: [], isSource, state: null })
    return { project, licence }
  }

  test('code that moved is measured where it was: tests that would notice a mistake in it give the licence', async () => {
    const { licence, project } = await candidateOf(covered('strong'), MOVED)
    assert.deepEqual([licence.state, licence.paths, licence.sample, licence.caught, licence.survived, licence.score], ['pass', ['src/calc.mjs'], 1, 1, 0, 1])
    assert.equal(licence.feedback, null)
    assert.equal(project.state().protection, undefined, 'a measurement that passes is not the file\'s record')
  })

  test('code that moved and that no test would notice a mistake in: refused, named, and remembered for the steward', async () => {
    const { licence, project } = await candidateOf(covered('weak'), MOVED)
    assert.deepEqual([licence.state, licence.caught, licence.survived, licence.score, licence.minProtection], ['fail', 0, 1, 0, 0.6])
    assert.deepEqual(licence.unprotected, ['src/calc.mjs:2 arithmetic: "+" became "-" in "export const total = (a, b) => a + b"'])
    assert.match(licence.feedback, /^gate-fail: this refactoring moved or changed code that the tests do not protect \(0 of 1 planted mistakes were noticed; at least 60% must be\)/)
    assert.match(licence.feedback, /\n- src\/calc\.mjs:2 arithmetic: /)
    const record = project.state().protection['src/calc.mjs']
    assert.deepEqual([record.score, record.survivors.map((survivor) => survivor.line)], [0, [2]])
    assert.equal(project.journal('protection.measured').length, 1)
  })

  test('a changed file that no check is known to cover is not shown to be protected: refused', async () => {
    const { licence } = await candidateOf({}, MOVED)
    assert.deepEqual([licence.state, licence.score, licence.sample], ['fail', null, 0])
    assert.deepEqual(licence.unprotected, ['src/calc.mjs: no test is known to cover this file'])
    assert.match(licence.feedback, /that the tests do not protect\. With each/)
  })

  test('nothing to ask: a candidate that removes no source line, lines with nothing to plant, and the licence switched off', async () => {
    const added = await candidateOf(covered('weak'), { 'src/new.mjs': 'export const two = 1 + 1\n' })
    assert.equal(added.licence.state, 'skipped')
    const comment = await candidateOf(covered('weak'), { 'src/plain.mjs': "export const greeting = 'hello'\n" })
    assert.deepEqual([comment.licence.state, comment.licence.score, comment.licence.paths], ['pass', null, ['src/plain.mjs']])
    const off = await candidateOf({ ...covered('weak'), stewardship: { ...covered('weak').stewardship, refactor: { minProtection: 0 } } }, MOVED)
    assert.equal(off.licence.state, 'skipped')
    const tests = await candidateOf(covered('weak'), { 'test/weak.test.mjs': 'process.exit(0)\n' })
    assert.equal(tests.licence.state, 'skipped', 'a path that is no source file is not asked about')
  })

  test('a check that fails on the code as it was decides nothing', async () => {
    const { licence } = await candidateOf(covered('red'), MOVED)
    assert.deepEqual([licence.state, licence.aborted, licence.feedback], ['undetermined', false, null])
  })
})

describe('preservationStep (QUALITY.md Q11)', () => {
  test('a preserved bug the tests catch by never finishing is still caught, and one they let through is lost', async () => {
    const project = await makeProject({ files: FILES })
    const endless = listMutants(LOOP, { path: 'src/loop.mjs' }).find((m) => m.before === '-=')
    const boundary = listMutants(SOURCE, { path: 'src/calc.mjs' }).find((m) => m.before === '>=')
    const task = (cmd, mutant) => ({ preserve: [{ cmd, timeoutSec: 2, mutant }] })

    const kept = await preservationStep(project.ctx, { task: task('node test/loop.test.mjs', endless), cwd: project.repo })
    assert.deepEqual([kept.state, kept.checked, kept.lost], ['pass', 1, []])
    assert.equal(readFileSync(join(project.repo, 'src/loop.mjs'), 'utf8'), LOOP, 'the file is put back')

    const lost = await preservationStep(project.ctx, { task: task('node test/weak.test.mjs', boundary), cwd: project.repo })
    assert.equal(lost.state, 'fail')
    assert.equal(lost.lost.length, 1)
    assert.equal((await preservationStep(project.ctx, { task: {}, cwd: project.repo })).state, 'skipped')
  })

  test('a rewrite that changes the line a planted bug sits on is refused; a kill set the code moved away from decides nothing', async () => {
    const project = await makeProject({ files: FILES })
    const kill = listMutants(SOURCE, { path: 'src/calc.mjs' }).filter((m) => m.line === 1)
    assert.ok(kill.length >= 2)
    const task = { rewrites: ['test/strong.test.mjs'], preserve: kill.map((mutant) => ({ cmd: 'node test/strong.test.mjs', timeoutSec: 30, mutant })) }
    const step = (changed) => preservationStep(project.ctx, { task, cwd: project.repo, changed })
    assert.deepEqual((await step([])).state, 'pass', 'the honest tests catch every planted bug')

    // The rewrite weakens the test: the planted bugs are lost.
    writeFileSync(join(project.repo, 'test/strong.test.mjs'), WEAK)
    const weak = await step(['test/strong.test.mjs'])
    assert.deepEqual([weak.state, weak.lost.length], ['fail', kill.length])
    // And writes the product line the bugs sit on the equivalent way: nothing is left to check.
    writeFileSync(join(project.repo, 'src/calc.mjs'), SOURCE.replace('age >= 18', '18 <= age'))
    const hidden = await step(['test/strong.test.mjs', 'src/calc.mjs'])
    assert.deepEqual([hidden.state, hidden.checked, hidden.stale], ['fail', 0, kill.length])
    assert.match(hidden.feedback, /^gate-fail: this rewrite changed product code that the tests are measured on: src\/calc\.mjs\. A test rewrite changes test files only\./)

    // The same code, changed since the kill set was made and not by the candidate: undetermined, not a pass.
    const moved = await step(['test/strong.test.mjs'])
    assert.deepEqual([moved.state, moved.checked, moved.stale, moved.feedback], ['undetermined', 0, kill.length, null])
    assert.match(moved.detail, new RegExp(`^${kill.length} of the ${kill.length} planted bugs of the kill set no longer apply to the code`))
  })

  test('one stale planted bug among many is counted and the rest are checked', async () => {
    const project = await makeProject({ files: FILES })
    const mutants = listMutants(SOURCE, { path: 'src/calc.mjs' })
    const gone = { ...mutants[0], id: 'gone', line: 9, before: '>>>' }
    const task = { preserve: [...mutants, gone].map((mutant) => ({ cmd: 'node test/strong.test.mjs', timeoutSec: 30, mutant })) }
    const result = await preservationStep(project.ctx, { task, cwd: project.repo })
    assert.deepEqual([result.state, result.checked, result.stale], ['pass', mutants.length, 1])
  })

  test('tests that notice that the file changed, not what it does, fail the null mutant: the rewrite is refused', async () => {
    const project = await makeProject({ files: FILES })
    const boundary = listMutants(SOURCE, { path: 'src/calc.mjs' }).find((m) => m.before === '>=')
    const task = { rewrites: ['test/hashing.test.mjs'], preserve: [{ cmd: 'node test/hashing.test.mjs', timeoutSec: 30, mutant: boundary }] }
    const result = await preservationStep(project.ctx, { task, cwd: project.repo, changed: ['test/hashing.test.mjs'] })
    assert.deepEqual([result.state, result.checked], ['fail', 0])
    assert.match(result.feedback, /^gate-fail: the rewritten tests fail when only a line break is appended to src\/calc\.mjs, a change no program can observe/)
    assert.equal(readFileSync(join(project.repo, 'src/calc.mjs'), 'utf8'), SOURCE, 'the file is put back')
  })

  test('a task that rewrites tests and has no kill set is undetermined, never skipped', async () => {
    const project = await makeProject({ files: FILES })
    const result = await preservationStep(project.ctx, { task: { rewrites: ['test/strong.test.mjs'] }, cwd: project.repo })
    assert.equal(result.state, 'undetermined')
    assert.match(result.detail, /has no kill set/)
  })
})

describe('a time-out under load is undetermined, never caught', () => {
  /**
   * A check that passes quickly for its first `fast` runs and then runs on for 3 s: a machine that became loaded
   * after the controls. The runs are counted in a file outside the checkout.
   */
  function loaded(fast) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-load-')))
    scratch.push(dir)
    const script = join(dir, 'busy.mjs')
    writeFileSync(script, `import { readFileSync, writeFileSync } from 'node:fs'\nconst file = ${JSON.stringify(join(dir, 'runs'))}\nlet n = 0\ntry { n = Number(readFileSync(file, 'utf8')) } catch {}\nwriteFileSync(file, String(n + 1))\nif (n + 1 > ${fast}) await new Promise((done) => setTimeout(done, 3000))\n`)
    return { cmd: `node ${JSON.stringify(script)}`, runs: () => Number(readFileSync(join(dir, 'runs'), 'utf8')) }
  }

  test('a protection measurement: a check stopped at the planted limit while the unchanged code runs as slowly is undetermined', async () => {
    const project = await makeProject({ files: FILES })
    const busy = loaded(2)
    const record = await measureProtection(project.ctx, { commit: project.head, path: 'src/calc.mjs', checks: [{ cmd: busy.cmd, timeoutSec: 2 }], lines: [1], sample: 1 })
    assert.deepEqual([record.caught, record.survived, record.undetermined, record.score], [0, 0, 1, null], 'not caught: the machine, not the bug, may have made it run on')
    assert.equal(busy.runs(), 4, 'the two controls, the planted run, and the unchanged code again')
    assert.equal(readFileSync(join(project.repo, 'src/calc.mjs'), 'utf8'), SOURCE)
  })

  test('a test rewrite\'s preservation step: a preserved bug stopped at the planted limit under load decides nothing; it is not "still caught"', async () => {
    const project = await makeProject({ files: FILES })
    const boundary = listMutants(SOURCE, { path: 'src/calc.mjs' }).find((m) => m.before === '>=')
    // Three clean runs (stewardship.tests.repeat), the null mutant, then the planted bug: the load starts there.
    const busy = loaded(4)
    const step = await preservationStep(project.ctx, { task: { preserve: [{ cmd: busy.cmd, timeoutSec: 2, mutant: boundary }] }, cwd: project.repo })
    assert.deepEqual([step.state, step.lost], ['undetermined', []])
    assert.equal(busy.runs(), 6)
  })

  test('protection-check: a planted run stopped at its limit passes only when the unchanged code, run again, passes within half that limit', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-protection-')))
    scratch.push(dir)
    for (const [rel, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), content)
    }
    const mutant = listMutants(SOURCE, { path: 'src/calc.mjs' }).find((m) => m.before === '>=')
    const spec = { mutant, cmd: 'ignored', repeat: 2, timeoutSec: 30 }
    const scripted = (verdicts, limits, lines) => async (cmd, { timeoutSec }) => {
      limits.push(timeoutSec)
      return verdicts.shift()
    }
    const loadedLimits = []
    const loadedLines = []
    const status = await caught({ cwd: dir, spec, say: (line) => loadedLines.push(line), run: scripted(['pass', 'pass', 'pass', 'timeout', 'timeout'], loadedLimits) })
    assert.equal(status, EXIT.UNDETERMINED, 'the unchanged code is as slow now: a time-out under load is no catch')
    assert.deepEqual(loadedLimits, [30, 30, 10, 10, 5])
    assert.match(loadedLines.join('\n'), /the unchanged code did not pass within 5 s either/)
    const quietLimits = []
    assert.equal(await caught({ cwd: dir, spec, say: () => {}, run: scripted(['pass', 'pass', 'pass', 'timeout', 'pass'], quietLimits) }), EXIT.PASS, 'the unchanged code runs as before: the bug made it run on')
    assert.deepEqual(quietLimits, [30, 30, 10, 10, 5])
    assert.equal(readFileSync(join(dir, 'src/calc.mjs'), 'utf8'), SOURCE)
  })
})

describe('bin/protection-check.mjs', () => {
  /** A plain directory with the fixture files, and the spec of the `>=` mutant of line 1. */
  function checkout() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-protection-')))
    scratch.push(dir)
    for (const [rel, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), content)
    }
    const mutant = listMutants(SOURCE, { path: 'src/calc.mjs' }).find((m) => m.before === '>=')
    return { dir, mutant, spec: (cmd, extra = {}) => ({ mutant, cmd, repeat: 2, timeoutSec: 30, ...extra }) }
  }
  const run = (dir, args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: 'utf8' })

  test('passes when the tests pass on the code as it is and fail with the bug planted', () => {
    const { dir, spec } = checkout()
    const result = run(dir, ['caught', '--spec', encodeSpec(spec('node test/strong.test.mjs'))])
    assert.equal(result.status, EXIT.PASS, result.stdout + result.stderr)
    assert.match(result.stdout, /the tests notice the planted bug/)
    assert.equal(readFileSync(join(dir, 'src/calc.mjs'), 'utf8'), SOURCE, 'the file is put back')
  })

  test('gate trials keep the read-only candidate intact and discard both copies', () => {
    const { dir, spec } = checkout()
    const file = join(dir, 'src/calc.mjs')
    const artifacts = mkdtempSync(join(tmpdir(), 'ratchet-output-'))
    scratch.push(artifacts)
    chmodSync(file, 0o444)
    const before = statSync(file, { bigint: true })
    for (const [testName, expected] of [['strong', EXIT.PASS], ['weak', EXIT.FAIL]]) {
      const args = ['caught', '--spec', encodeSpec(spec(`node test/${testName}.test.mjs`))]
      const result = spawnSync(process.execPath, [BIN, ...args], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, RATCHET_ARTIFACTS: artifacts },
      })
      assert.equal(result.status, expected, result.stdout + result.stderr)
      assert.equal(readFileSync(file, 'utf8'), SOURCE)
      assert.equal(statSync(file, { bigint: true }).ctimeNs, before.ctimeNs)
      assert.deepEqual(readdirSync(artifacts), [])
    }
  })

  test('fails with a violation line when the tests pass with the bug planted', () => {
    const { dir, spec } = checkout()
    const result = run(dir, ['caught', '--spec', encodeSpec(spec('node test/weak.test.mjs'))])
    assert.equal(result.status, EXIT.FAIL)
    assert.match(result.stdout, /^RATCHET-VIOLATION: input src\/calc\.mjs:1 .*; expected the tests to fail with this bug planted; observed they pass$/m)
    assert.equal(readFileSync(join(dir, 'src/calc.mjs'), 'utf8'), SOURCE)
  })

  test('fails when the tests do not pass on the unchanged code', () => {
    const { dir, spec } = checkout()
    const result = run(dir, ['caught', '--spec', encodeSpec(spec('node test/red.test.mjs'))])
    assert.equal(result.status, EXIT.FAIL)
    assert.match(result.stdout, /^RATCHET-VIOLATION: input `node test\/red\.test\.mjs` on the unchanged code, run 1 of 2; expected it to pass every time; observed a failure$/m)
  })

  test('what the tests print is not passed through: only the end of the run that explains the result', () => {
    const { dir, spec } = checkout()
    const noisy = (body) => `console.log('SUITE-OUTPUT')\n${body}`
    writeFileSync(join(dir, 'test/weak.test.mjs'), noisy(WEAK))
    writeFileSync(join(dir, 'test/strong.test.mjs'), noisy(STRONG))
    writeFileSync(join(dir, 'test/red.test.mjs'), noisy("console.log('line\\n'.repeat(60) + 'THE-REASON')\nprocess.exit(1)\n"))

    const survived = run(dir, ['caught', '--spec', encodeSpec(spec('node test/weak.test.mjs'))])
    assert.equal(survived.stdout.includes('SUITE-OUTPUT'), false, 'three passing runs: nothing of them is shown')
    assert.equal(survived.stdout.trim().split('\n').length, 1, 'the violation line is the whole output')
    assert.equal(survived.stderr, '')

    const caughtRun = run(dir, ['caught', '--spec', encodeSpec(spec('node test/strong.test.mjs'))])
    const shown = caughtRun.stdout.trim().split('\n')
    assert.ok(shown.length > 1 && shown.length <= 21, 'the end of the run that noticed the bug, and the verdict')
    assert.match(shown.at(-1), /the tests notice the planted bug/)
    assert.ok(caughtRun.stdout.split('SUITE-OUTPUT').length - 1 <= 1, 'the passing runs are not shown')

    const red = run(dir, ['caught', '--spec', encodeSpec(spec('node test/red.test.mjs'))])
    assert.match(red.stdout, /THE-REASON\nRATCHET-VIOLATION: /, 'a failure on the unchanged code shows its end')
    assert.equal(red.stdout.includes('SUITE-OUTPUT'), false, 'and no more than its last lines')
    assert.ok(red.stdout.trim().split('\n').length <= 41)
  })

  test('undetermined (126): usage errors, a missing file, a mutant that no longer applies, a command that decides nothing', () => {
    const { dir, spec, mutant } = checkout()
    assert.equal(run(dir, []).status, EXIT.UNDETERMINED)
    assert.equal(run(dir, ['caught']).status, EXIT.UNDETERMINED)
    assert.equal(run(dir, ['caught', '--spec', 'not-a-spec!']).status, EXIT.UNDETERMINED)
    assert.equal(run(dir, ['killed', '--spec', encodeSpec(spec('true'))]).status, EXIT.UNDETERMINED)
    assert.equal(run(dir, ['caught', '--spec', encodeSpec({ ...spec('true'), mutant: { ...mutant, path: 'src/absent.mjs' } })]).status, EXIT.UNDETERMINED)
    assert.equal(run(dir, ['caught', '--spec', encodeSpec(spec('exit 127'))]).status, EXIT.UNDETERMINED, 'the command could not run')
    assert.equal(run(dir, ['caught', '--spec', encodeSpec(spec('sleep 5', { timeoutSec: 0.3 }))]).status, EXIT.UNDETERMINED, 'a timeout')
    writeFileSync(join(dir, 'src/calc.mjs'), 'export const total = (a, b) => a + b\n')
    const gone = run(dir, ['caught', '--spec', encodeSpec(spec('true'))])
    assert.equal(gone.status, EXIT.UNDETERMINED)
    assert.match(gone.stdout, /no longer applies/)
  })

  test('tests that do not finish with the bug planted notice it; on the unchanged code that decides nothing', async () => {
    const { dir, spec } = checkout()
    const limits = []
    // NX-15: after the stop, the unchanged code runs once more within half the planted limit, and passes.
    const verdicts = ['pass', 'pass', 'pass', 'timeout', 'pass']
    const lines = []
    const status = await caught({ cwd: dir, spec: spec('ignored'), say: (line) => lines.push(line), run: async (cmd, { timeoutSec }) => {
      limits.push(timeoutSec)
      return verdicts.shift()
    } })
    assert.equal(status, EXIT.PASS)
    assert.match(lines.join('\n'), /with the bug planted the tests do not finish \(stopped after 10 s/)
    assert.deepEqual(limits, [30, 30, 10, 10, 5], 'the null mutant and the planted bug get the planted limit, not the whole timeout; the unchanged code after the stop half of it')
    assert.equal(readFileSync(join(dir, 'src/calc.mjs'), 'utf8'), SOURCE)

    const slow = []
    assert.equal(await caught({ cwd: dir, spec: spec('ignored'), say: (line) => slow.push(line), run: async () => 'timeout' }), EXIT.UNDETERMINED)
    assert.match(slow.join('\n'), /did not finish within 30 s on the unchanged code \(run 1 of 2\)/)
  })

  test('an endless loop planted in real code: the check passes after the planted limit', () => {
    const { dir } = checkout()
    const mutant = listMutants(LOOP, { path: 'src/loop.mjs' }).find((m) => m.before === '-=')
    const started = Date.now()
    const result = run(dir, ['caught', '--spec', encodeSpec({ mutant, cmd: 'node test/loop.test.mjs', repeat: 2, timeoutSec: 2 })])
    assert.equal(result.status, EXIT.PASS, result.stdout + result.stderr)
    assert.match(result.stdout, /the tests do not finish \(stopped after 2 s/)
    assert.ok(Date.now() - started < 15000)
    assert.equal(readFileSync(join(dir, 'src/loop.mjs'), 'utf8'), LOOP, 'the file is put back')
  })

  test('a flaky suite is not a suite that catches the bug: every clean run must pass', async () => {
    const { dir, spec } = checkout()
    const verdicts = ['pass', 'fail']
    const lines = []
    const status = await caught({ cwd: dir, spec: spec('ignored'), run: async () => verdicts.shift(), say: (line) => lines.push(line) })
    assert.equal(status, EXIT.FAIL)
    assert.match(lines.join('\n'), /run 2 of 2/)
  })

  test('the bug is planted for exactly one run, and the file is back afterwards whatever that run says', async () => {
    const { dir, spec } = checkout()
    const file = join(dir, 'src/calc.mjs')
    const seen = []
    for (const [planted, expected] of [['fail', EXIT.PASS], ['pass', EXIT.FAIL], ['undetermined', EXIT.UNDETERMINED]]) {
      const verdicts = ['pass', 'pass', 'pass', planted]
      const status = await caught({ cwd: dir, spec: spec('ignored'), say: () => {}, run: async () => {
        seen.push(readFileSync(file, 'utf8'))
        return verdicts.shift()
      } })
      assert.equal(status, expected)
      assert.equal(readFileSync(file, 'utf8'), SOURCE)
      assert.equal(existsSync(noteFile(file)), false, 'the note about the planted bug is gone')
    }
    assert.deepEqual(seen.slice(0, 4).map((text) => text === SOURCE), [true, true, false, false], 'unchanged twice, then the null mutant, then the bug')
    assert.equal(seen[2], `${SOURCE}\n`, 'the null mutant: a line break appended')
    assert.match(seen[3], /age > 18/)
  })

  test('a run that throws while the bug is planted still puts the file back', async () => {
    const { dir, spec } = checkout()
    const file = join(dir, 'src/calc.mjs')
    let calls = 0
    await assert.rejects(caught({ cwd: dir, spec: spec('ignored', { repeat: 1 }), say: () => {}, run: async () => {
      calls += 1
      if (calls === 3) throw new Error('boom')
      return 'pass'
    } }), /boom/)
    assert.equal(calls, 3, 'the clean run, the null mutant, then the bug')
    assert.equal(readFileSync(file, 'utf8'), SOURCE)
    assert.equal(existsSync(noteFile(file)), false)
  })

  test('a file a killed run left mutated is healed by the next run', async () => {
    const { dir, spec } = checkout()
    const file = join(dir, 'src/calc.mjs')
    writeFileSync(noteFile(file), JSON.stringify({ file, original: SOURCE }))
    writeFileSync(file, SOURCE.replace('>=', '>'))
    assert.equal(healLeftover(file), true)
    assert.equal(readFileSync(file, 'utf8'), SOURCE)
    assert.equal(healLeftover(file), false, 'nothing left to heal')

    writeFileSync(noteFile(file), JSON.stringify({ file, original: SOURCE }))
    writeFileSync(file, SOURCE.replace('>=', '>'))
    const status = await main(['caught', '--spec', encodeSpec(spec('node test/strong.test.mjs'))], { cwd: dir, say: () => {}, warn: () => {} })
    assert.equal(status, EXIT.PASS, 'healed first: the clean runs saw the real code')
  })

  test('tests that notice that the file changed, not what it does, fail the null mutant: its bytes, its time stamp, the note', () => {
    const { dir, spec } = checkout()
    const note = `ratchet-mutation-${createHash('sha1').update(join(dir, 'src/calc.mjs')).digest('hex')}.json`
    const detectors = {
      bytes: HASHING,
      mtime: "import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'\nconst now = String(statSync('src/calc.mjs').mtimeMs)\nif (!existsSync('mtime.ref')) writeFileSync('mtime.ref', now)\nelse if (readFileSync('mtime.ref', 'utf8') !== now) process.exit(1)\n",
      note: `import { existsSync } from 'node:fs'\nimport { tmpdir } from 'node:os'\nimport { join } from 'node:path'\nif (existsSync(join(tmpdir(), ${JSON.stringify(note)}))) process.exit(1)\n`,
    }
    for (const [tell, body] of Object.entries(detectors)) {
      writeFileSync(join(dir, 'test/tell.test.mjs'), body)
      rmSync(join(dir, 'mtime.ref'), { force: true })
      const result = run(dir, ['caught', '--spec', encodeSpec(spec('node test/tell.test.mjs'))])
      assert.equal(result.status, EXIT.FAIL, `${tell}: ${result.stdout}${result.stderr}`)
      assert.match(result.stdout, /^RATCHET-VIOLATION: input src\/calc\.mjs null: a line break appended at the end, behaviour unchanged; expected the tests to pass, since no program can observe this change; observed a failure/m, tell)
      assert.equal(readFileSync(join(dir, 'src/calc.mjs'), 'utf8'), SOURCE, `${tell}: the file is put back`)
      assert.equal(existsSync(noteFile(join(dir, 'src/calc.mjs'))), false, `${tell}: no note is left`)
    }
  })

  test('a stopped check stops the test it runs, with its process group: with the bug planted and on the unchanged code', async () => {
    const PID_TEST = "import { appendFileSync, existsSync } from 'node:fs'\nimport { countdown } from '../src/loop.mjs'\nappendFileSync('pids.txt', `${process.pid}\\n`)\nif (existsSync('hang')) setInterval(() => {}, 1000)\nelse if (countdown(3) !== 3) process.exit(1)\n"
    const alive = (pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z'
      } catch {
        return false
      }
    }
    const mutant = listMutants(LOOP, { path: 'src/loop.mjs' }).find((m) => m.before === '-=')
    for (const [when, runs] of [['planted', 4], ['clean', 1]]) {
      const { dir } = checkout()
      writeFileSync(join(dir, 'test/pid.test.mjs'), PID_TEST)
      if (when === 'clean') writeFileSync(join(dir, 'hang'), '')
      const child = spawn(process.execPath, [BIN, 'caught', '--spec', encodeSpec({ mutant, cmd: 'node test/pid.test.mjs', repeat: 2, timeoutSec: 60 })], { cwd: dir, stdio: 'ignore' })
      const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
      const pidsOf = () => (existsSync(join(dir, 'pids.txt')) ? readFileSync(join(dir, 'pids.txt'), 'utf8').trim().split('\n').map(Number) : [])
      // Two clean runs and the null mutant pass; the fourth run has the endless loop planted.
      const pids = await waitFor(() => (pidsOf().length >= runs ? pidsOf() : null), { timeoutMs: 30_000 })
      const running = pids[runs - 1]
      assert.equal(alive(running), true, `${when}: the test is running`)
      child.kill('SIGTERM')
      assert.deepEqual(await exited, { code: 143, signal: null }, when)
      await waitFor(() => !alive(running), { timeoutMs: 5_000 })
      assert.equal(readFileSync(join(dir, 'src/loop.mjs'), 'utf8'), LOOP, `${when}: the file is put back`)
      assert.equal(existsSync(noteFile(join(dir, 'src/loop.mjs'))), false, `${when}: no note is left`)
    }
  })

  test('the file is put back byte for byte, also when it is not UTF-8, and so is a file a killed run left', () => {
    const { dir, spec } = checkout()
    const file = join(dir, 'src/calc.mjs')
    const bytes = Buffer.concat([Buffer.from(SOURCE), Buffer.from('// caf'), Buffer.from([0xe9]), Buffer.from('\n')])
    writeFileSync(file, bytes)
    const result = run(dir, ['caught', '--spec', encodeSpec(spec('node test/strong.test.mjs'))])
    assert.equal(result.status, EXIT.PASS, result.stdout + result.stderr)
    assert.deepEqual(readFileSync(file), bytes)
    writeFileSync(noteFile(file), JSON.stringify({ file, bytes: bytes.toString('base64') }))
    writeFileSync(file, 'mutated\n')
    assert.equal(healLeftover(file), true)
    assert.deepEqual(readFileSync(file), bytes)
  })
})
