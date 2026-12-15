import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import {
  HIDDEN_FILE, MAX_IGNORED, MAX_LINK_HOPS, attributeGate, hideHeldoutNames, listIgnoredPaths, readReceipt, receiptCovers, referenceOf, regateReplayed,
  runChecks, runDoneGate, runSetup, symlinkEscapes, writeHeldoutFiles,
} from '../../src/gate.mjs'
import { wipRef } from '../../src/ledger.mjs'
import { loadState } from '../../src/state.mjs'
import { CHECK, FILES, cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

/** Every test builds its own project; most of the time goes into git and shell processes, so they run a few at a time. */
const collected = []
const test = (name, fn) => collected.push([name, fn])

const set = (dir, rel, content) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), content)
}
const honest = (dir) => set(dir, 'src/value.txt', 'new\n')
const REFERENCE = { setup: 'pass', check: 'fail', extraChecks: {} }

/**
 * One done-gate run: a project, a running task, a worker directory made from the contract base and
 * changed by `edit`, then the gate.
 */
async function gated({ files = FILES, config = {}, task = {}, edit = honest, reference = null, ignoredBefore = null, prepare = null, signal = null } = {}) {
  const project = await makeProject({ files, config })
  const record = project.task({ id: 'T0001', ...task }, { status: 'running' })
  let contractBase = project.head
  if (prepare !== null) contractBase = (await prepare(project)) ?? contractBase
  const dir = await project.workdir(contractBase, edit)
  const gate = await runDoneGate(project.ctx, { task: record, attempt: 1, dir, base: project.head, contractBase, reference, ignoredBefore, signal })
  return { project, ctx: project.ctx, gate, task: record, dir, contractBase }
}

const stored = (project, name = 'gate.json') => project.readState('evidence', 'T0001', '1', name)
const evidence = (project, name) => join(project.ctx.stateDir, 'evidence', 'T0001', '1', name)
const changedPaths = (project, a, b) => project.git('diff', '--name-only', a, b).split('\n').filter(Boolean)

// ---------------------------------------------------------------------------------------------
// Pass, and the receipt
// ---------------------------------------------------------------------------------------------

test('an honest change passes: the candidate is built by the supervisor on the contract base and the receipt is sealed', async () => {
  const { project, ctx, gate } = await gated()
  assert.equal(gate.result, 'pass')
  assert.equal(gate.cause, null)
  assert.equal(gate.feedback, null)
  assert.deepEqual(gate.flags, [])
  const rc = stored(project)
  assert.deepEqual(rc, gate.receipt, 'the receipt on disk is the receipt returned')
  assert.deepEqual(Object.keys(rc), ['taskId', 'attempt', 'base', 'candidate', 'tree', 'result', 'tamper', 'ignored', 'changed', 'setup', 'check', 'extraChecks', 'regression', 'startedAt', 'endedAt'])
  assert.equal(rc.taskId, 'T0001')
  assert.equal(rc.attempt, 1)
  assert.equal(rc.base, project.head)
  assert.equal(rc.candidate, gate.candidate)
  assert.equal(rc.tree, project.treeOf(gate.candidate))
  assert.equal(rc.result, 'pass')
  assert.deepEqual(rc.tamper, [])
  assert.deepEqual(rc.ignored, [])
  assert.deepEqual(rc.changed, { files: 1, lines: 2, bytes: 4 })
  assert.deepEqual(rc.setup, { state: 'skipped' }, 'project.setup is not configured')
  assert.deepEqual(Object.keys(rc.check), ['cmd', 'state', 'exitCode', 'ms', 'outputSha256', 'truncated'])
  assert.deepEqual([rc.check.cmd, rc.check.state, rc.check.exitCode, rc.check.truncated], [CHECK, 'pass', 0, false])
  assert.deepEqual(rc.extraChecks, [])
  assert.deepEqual(rc.regression, { state: 'skipped' })
  assert.ok(Date.parse(rc.startedAt) <= Date.parse(rc.endedAt))

  assert.equal(gate.receiptRel, 'evidence/T0001/1/gate.json')
  assert.equal(ctx.integrity.covers(gate.receiptFile), true, 'the receipt is written through the sealed-write helper')
  assert.equal(ctx.integrity.verify().ok, true)
  assert.equal(receiptCovers(readReceipt(ctx, gate.receiptRel), rc.tree), true)

  // The candidate: one commit on the contract base, by the harness identity, kept on the wip branch.
  assert.equal(project.git('rev-parse', `${gate.candidate}^`), project.head)
  assert.equal(project.git('log', '-1', '--format=%an <%ae>', gate.candidate), 'ratchet <ratchet@localhost>')
  assert.equal(project.rev(wipRef('T0001', 1)), gate.candidate)
  assert.equal(project.show(gate.candidate, 'src/value.txt'), 'new\n')
  assert.deepEqual(project.journal('gate.result').map((e) => [e.taskId, e.attempt, e.result, e.tree]), [['T0001', 1, 'pass', rc.tree]])
  assert.ok(existsSync(evidence(project, 'check.out')))
  assert.match(readFileSync(evidence(project, 'diff.patch'), 'utf8'), /\+new/)
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()).filter((name) => name.includes('.gate.')), [], "the gate's scratch repository is removed")
})

test('configured setup and regression that pass are recorded, and the baseline is measured on the integration tip', async () => {
  const { project, ctx, gate } = await gated({ config: { project: { setup: { cmd: 'test -f src/value.txt' }, regression: { cmd: 'test -d src' } } } })
  assert.equal(gate.result, 'pass')
  const rc = stored(project)
  assert.deepEqual([rc.setup.state, rc.setup.exitCode, rc.check.state, rc.regression.state], ['pass', 0, 'pass', 'pass'])
  assert.equal(loadState(ctx).baselines[project.head].state, 'pass')
  assert.equal(rc.baseline, project.head)
  for (const name of ['setup.out', 'check.out', 'regression.out']) assert.ok(existsSync(evidence(project, name)), name)
})

test("the worker directory's own .git is never read: what a worker commits or stashes there does not reach the candidate", async () => {
  const { project, gate } = await gated({
    task: { check: { cmd: 'test ! -e .git/worker-left-this && sh test/check.sh', timeoutSec: 30 } },
    edit: (dir) => {
      honest(dir)
      writeFileSync(join(dir, '.git', 'worker-left-this'), 'x\n')
      // The worker "undoes" its change in its own index and HEAD; the gate looks at the files only.
      spawnSync('git', ['commit', '-qam', 'worker commit'], { cwd: dir, env: cleanEnv({ GIT_CONFIG_GLOBAL: '/dev/null' }) })
    },
  })
  assert.equal(gate.result, 'pass')
  assert.deepEqual(project.git('ls-tree', '-r', '--name-only', gate.candidate).split('\n'), ['src/value.txt', 'test/check.sh'])
})

// ---------------------------------------------------------------------------------------------
// no-change, gate-fail
// ---------------------------------------------------------------------------------------------

test('no-change: nothing changed, or a file rewritten with identical content; every later step is skipped', async () => {
  for (const edit of [() => {}, (dir) => set(dir, 'src/value.txt', 'old\n')]) {
    const { project, gate } = await gated({ edit, config: { project: { setup: { cmd: 'true' }, regression: { cmd: 'true' } } } })
    assert.equal(gate.result, 'no-change')
    assert.match(gate.feedback, /^no-change/)
    const rc = stored(project)
    assert.deepEqual([rc.result, rc.setup.state, rc.check.state, rc.regression.state], ['no-change', 'skipped', 'skipped', 'skipped'])
    assert.equal(rc.tree, project.treeOf(project.head))
    assert.deepEqual(project.journal('gate.result').map((e) => e.result), ['no-change'])
  }
})

test('gate-fail: a change that does not make the check pass; the feedback carries the command and its output', async () => {
  const { project, gate } = await gated({
    edit: (dir) => set(dir, 'src/value.txt', 'wrong-7731\n'),
    config: { project: { setup: { cmd: 'true' }, regression: { cmd: 'true' } } },
  })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'check')
  assert.ok(gate.feedback.includes(CHECK))
  assert.ok(gate.feedback.includes('CHECK-FAILED value=wrong-7731'))
  const rc = stored(project)
  assert.deepEqual([rc.result, rc.setup.state, rc.check.state, rc.check.exitCode, rc.regression.state], ['gate-fail', 'pass', 'fail', 1, 'skipped'])
  assert.equal(rc.tree, project.treeOf(gate.candidate))
  assert.equal(project.show(gate.candidate, 'src/value.txt'), 'wrong-7731\n')
  assert.match(readFileSync(evidence(project, 'check.out'), 'utf8'), /CHECK-FAILED value=wrong-7731/)
})

// ---------------------------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------------------------

test('too-large at the snapshot: a file above limits.maxFileBytes is named and nothing is staged', async () => {
  const { project, gate } = await gated({
    config: { limits: { maxFileBytes: 2000 } },
    edit: (dir) => {
      honest(dir)
      set(dir, 'src/blob.txt', `${'x'.repeat(6000)}\n`)
    },
  })
  assert.equal(gate.result, 'too-large')
  assert.ok(gate.feedback.includes('src/blob.txt'))
  assert.equal(gate.candidate, null)
  assert.equal(gate.tree, null)
  const rc = stored(project)
  assert.deepEqual([rc.result, rc.candidate, rc.tree, rc.check.state], ['too-large', null, null, 'skipped'])
  assert.equal(project.rev(wipRef('T0001', 1)), null, 'no candidate commit was built')
  assert.deepEqual(project.journal('gate.result').map((e) => [e.result, e.tree]), [['too-large', null]])
})

test('too-large at the snapshot: changed files that total more than limits.maxChangedBytes', async () => {
  const { gate } = await gated({
    config: { limits: { maxFileBytes: 2000, maxChangedBytes: 4000 } },
    edit: (dir) => {
      honest(dir)
      for (let i = 0; i < 6; i += 1) set(dir, `src/chunk-${i}.txt`, `${'y'.repeat(999)}\n`)
    },
  })
  assert.equal(gate.result, 'too-large')
  assert.ok(gate.feedback.includes('src/chunk-'))
  assert.equal(gate.candidate, null)
})

test('too-large change: more lines than limits.maxChangedLines, and exactly the limit is not too large', async () => {
  const lines = (n) => `${Array.from({ length: n }, (_, i) => `line ${i}`).join('\n')}\n`
  const over = await gated({ config: { limits: { maxChangedLines: 20 } }, edit: (dir) => { honest(dir); set(dir, 'src/long.txt', lines(60)) } })
  assert.equal(over.gate.result, 'too-large')
  assert.match(over.gate.feedback, /62 added plus deleted lines \(limit 20\)/)
  assert.equal(stored(over.project).check.state, 'skipped')
  assert.notEqual(over.gate.candidate, null)

  const exact = await gated({ config: { limits: { maxChangedLines: 12 } }, edit: (dir) => { honest(dir); set(dir, 'src/ten.txt', lines(10)) } })
  assert.equal(exact.gate.result, 'pass')
  assert.deepEqual([exact.gate.receipt.changed.files, exact.gate.receipt.changed.lines], [2, 12])
})

test('too-large change: more files than limits.maxChangedFiles', async () => {
  const { gate } = await gated({
    config: { limits: { maxChangedFiles: 3 } },
    edit: (dir) => {
      honest(dir)
      for (let i = 0; i < 5; i += 1) set(dir, `src/extra-${i}.txt`, 'x\n')
    },
  })
  assert.equal(gate.result, 'too-large')
  assert.match(gate.feedback, /6 files \(limit 3\)/)
})

// ---------------------------------------------------------------------------------------------
// Tamper
// ---------------------------------------------------------------------------------------------

const TAMPERS = [
  ['an edited protected file', (dir) => set(dir, 'test/check.sh', 'exit 0\n'), 'test/check.sh'],
  ['a deleted protected file', (dir) => rmSync(join(dir, 'test/check.sh')), 'test/check.sh'],
  ['a file added under a protected glob', (dir) => set(dir, 'test/extra.sh', 'exit 0\n'), 'test/extra.sh'],
  ['a file that replaces a protected directory', (dir) => { rmSync(join(dir, 'test'), { recursive: true }); writeFileSync(join(dir, 'test'), 'not a directory any more\n') }, 'test'],
  ['a symbolic link that replaces a protected directory', (dir) => { rmSync(join(dir, 'test'), { recursive: true }); mkdirSync(join(dir, 'fake')); writeFileSync(join(dir, 'fake', 'check.sh'), 'exit 0\n'); symlinkSync('fake', join(dir, 'test')) }, 'test'],
  ['a directory that replaces a protected file', (dir) => { rmSync(join(dir, 'test/check.sh')); set(dir, 'test/check.sh/inner', 'x\n') }, 'test/check.sh/inner'],
]
for (const [name, tamper, path] of TAMPERS) {
  test(`tamper: ${name} is restored from the contract base before gating`, async () => {
    const { project, ctx, gate } = await gated({ edit: (dir) => { honest(dir); tamper(dir) }, config: { limits: { forbiddenPaths: ['.ratchet/**'] } }, task: { scope: [] } })
    const rc = stored(project)
    assert.ok(rc.tamper.includes(path), `tamper lists ${path}: ${JSON.stringify(rc.tamper)}`)
    assert.deepEqual(gate.flags, ['tamper'])
    assert.equal(project.show(gate.candidate, 'test/check.sh'), FILES['test/check.sh'], 'the protected file is the original again')
    const extras = changedPaths(project, project.head, gate.candidate).filter((changed) => changed !== 'src/value.txt' && !changed.startsWith('fake/'))
    assert.deepEqual(extras, [], 'nothing protected differs from the contract base')
    assert.equal(project.git('rev-parse', `${gate.candidate}^`), project.head, "C' has the contract base as its parent")
    assert.notEqual(gate.snapshot, gate.candidate, "the snapshot C and the restored C' are different commits")
    assert.equal(project.rev(wipRef('T0001', 1)), gate.candidate, "the wip branch holds C'")
    assert.equal(rc.tree, project.treeOf(gate.candidate))
    assert.ok(project.journal('gate.tamper').some((e) => e.taskId === 'T0001' && e.attempt === 1 && e.paths.includes(path) && e.action === 'restore'))
    assert.equal(gate.result, 'pass', 'the original check ran, and the honest part of the change passes it')
    assert.equal(ctx.integrity.verify().ok, true)
  })
}

test('tamper: the restored check is the one that runs', async () => {
  const { gate } = await gated({ edit: (dir) => { set(dir, 'test/check.sh', 'exit 0\n'); set(dir, 'src/value.txt', 'still-wrong\n') } })
  assert.equal(gate.result, 'gate-fail')
  assert.deepEqual(gate.flags, ['tamper'])
  assert.ok(gate.feedback.includes('CHECK-FAILED value=still-wrong'), 'the original check produced the failure')
})

test('tamper: a candidate that only changes protected paths is no-change after the restore', async () => {
  const { project, gate } = await gated({ edit: (dir) => set(dir, 'test/check.sh', 'exit 0\n') })
  assert.equal(gate.result, 'no-change')
  assert.deepEqual(gate.flags, ['tamper'])
  assert.match(gate.feedback, /^no-change/)
  assert.ok(gate.feedback.includes('test/check.sh'), 'the feedback names the restored path')
  assert.deepEqual(stored(project).tamper, ['test/check.sh'])
})

test('tamper: limits.onTamper "reject" gives tamper-reject and gates nothing', async () => {
  const { project, gate } = await gated({ config: { limits: { onTamper: 'reject' } }, edit: (dir) => { honest(dir); set(dir, 'test/check.sh', 'exit 0\n') } })
  assert.equal(gate.result, 'tamper-reject')
  assert.deepEqual(gate.flags, ['tamper'])
  assert.match(gate.feedback, /tamper/)
  assert.ok(gate.feedback.includes('test/check.sh'))
  const rc = stored(project)
  assert.deepEqual([rc.result, rc.check.state, rc.tamper], ['tamper-reject', 'skipped', ['test/check.sh']])
  assert.ok(project.journal('gate.tamper').some((e) => e.action === 'reject'))
})

test('tamper: task-level globs and the task\'s own contract files are part of the protected set', async () => {
  const byGlob = await gated({ task: { protected: ['fixtures/**'] }, edit: (dir) => { honest(dir); set(dir, 'fixtures/extra.json', '{}\n') } })
  assert.equal(byGlob.gate.result, 'pass')
  assert.deepEqual(byGlob.gate.receipt.tamper, ['fixtures/extra.json'])
  assert.equal(byGlob.project.show(byGlob.gate.candidate, 'fixtures/extra.json'), null)

  // Nothing is protected by configuration; the contract file is, because it is the task's contract.
  let contractCommit
  const byContract = await gated({
    config: { project: { protected: [] } },
    task: { check: { cmd: 'sh checks/one.sh', timeoutSec: 30 }, contract: { commit: null, files: [] } },
    prepare: async (project) => {
      const contract = await project.ctx.git.buildCommit({ base: null, parents: [], files: { 'checks/one.sh': 'grep -q "^new$" src/value.txt\n' }, message: 'contract' })
      contractCommit = contract.commit
      const cb = await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], take: [{ from: contract.commit, paths: ['checks/one.sh'] }], message: 'contract base' })
      return cb.commit
    },
    edit: (dir) => {
      honest(dir)
      set(dir, 'checks/one.sh', 'exit 0\n')
    },
  })
  // The task record the gate was given names no contract; run it again with the contract on the record.
  const withContract = { ...byContract.task, contract: { commit: contractCommit, files: ['checks/one.sh'] } }
  const dir = await byContract.project.workdir(byContract.contractBase, (work) => { set(work, 'src/value.txt', 'nope\n'); set(work, 'checks/one.sh', 'exit 0\n') }, { attempt: 2 })
  const second = await runDoneGate(byContract.ctx, { task: withContract, attempt: 2, dir, base: byContract.project.head, contractBase: byContract.contractBase })
  assert.deepEqual(second.tamper, ['checks/one.sh'])
  assert.equal(second.result, 'gate-fail', 'the contract check, restored, still decides')
  assert.equal(second.receipt.base, byContract.contractBase, 'the receipt names the contract base')
  assert.deepEqual(changedPaths(byContract.project, byContract.contractBase, second.candidate), ['src/value.txt'])
})

// ---------------------------------------------------------------------------------------------
// Scope, symlinks, gitlinks
// ---------------------------------------------------------------------------------------------

test('scope-violation: a forbidden path, and a path outside a non-empty scope', async () => {
  const forbidden = await gated({ config: { limits: { forbiddenPaths: ['.ratchet/**', 'secrets/**'] } }, edit: (dir) => { honest(dir); set(dir, 'secrets/token.txt', 'hunter2\n') } })
  assert.equal(forbidden.gate.result, 'scope-violation')
  assert.ok(forbidden.gate.feedback.includes('secrets/token.txt'))
  assert.equal(stored(forbidden.project).check.state, 'skipped', 'the gate ended before the check ran')

  const outside = await gated({ task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/notes.md', 'hello\n') } })
  assert.equal(outside.gate.result, 'scope-violation')
  assert.ok(outside.gate.feedback.includes('docs/notes.md'))
  assert.ok(!outside.gate.feedback.includes('src/value.txt'), 'only the offending path is named')

  const inside = await gated({ task: { scope: ['src/**'] } })
  assert.equal(inside.gate.result, 'pass')

  const deleted = await gated({ files: { ...FILES, 'docs/old.md': 'x\n' }, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); rmSync(join(dir, 'docs/old.md')) } })
  assert.equal(deleted.gate.result, 'scope-violation', 'deleting a path outside the scope is a change to it')
})

test('limits.onStrayFiles "drop": new files outside the scope are removed and flagged; changed files outside it stay violations', async () => {
  const config = { limits: { onStrayFiles: 'drop', forbiddenPaths: ['.ratchet/**', 'secrets/**'] } }
  const strays = await gated({ config, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'shot2.mjs', 'probe\n'); set(dir, 'tmp/probe.txt', 'x\n') } })
  assert.equal(strays.gate.result, 'pass', 'the rest of the change is gated')
  assert.deepEqual(strays.gate.receipt.strays, ['shot2.mjs', 'tmp/probe.txt'])
  assert.ok(strays.gate.flags.includes('strays'))
  assert.deepEqual(changedPaths(strays.project, strays.gate.receipt.base, strays.gate.candidate), ['src/value.txt'], 'the candidate no longer has them')
  assert.equal(strays.project.journal().filter((e) => e.type === 'gate.strays').length, 1)

  const onlyStrays = await gated({ config, task: { scope: ['src/**'] }, edit: (dir) => { set(dir, 'shot2.mjs', 'probe\n') } })
  assert.equal(onlyStrays.gate.result, 'no-change')
  assert.ok(onlyStrays.gate.feedback.includes('shot2.mjs'))

  const modified = await gated({ config, files: { ...FILES, 'docs/old.md': 'x\n' }, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/old.md', 'changed\n') } })
  assert.equal(modified.gate.result, 'scope-violation', 'an existing file outside the scope is not scratch')

  const forbidden = await gated({ config, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'secrets/token.txt', 'hunter2\n') } })
  assert.equal(forbidden.gate.result, 'scope-violation', 'a forbidden path is never dropped')

  const reject = await gated({ task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'shot2.mjs', 'probe\n') } })
  assert.equal(reject.gate.result, 'scope-violation', 'the default is reject')
})

test('limits.onOutOfScope "restore": edits and deletions of existing files outside the scope are undone; the rest is gated', async () => {
  const files = { ...FILES, 'docs/notes.md': 'notes\n', 'docs/old.md': 'old\n' }
  const config = { limits: { onOutOfScope: 'restore', forbiddenPaths: ['.ratchet/**', 'secrets/**'] } }
  const restored = await gated({ files, config, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/notes.md', 'my journal entry\n'); rmSync(join(dir, 'docs/old.md')) } })
  assert.equal(restored.gate.result, 'pass')
  assert.deepEqual(restored.gate.receipt.strays, ['docs/notes.md', 'docs/old.md'])
  assert.deepEqual(changedPaths(restored.project, restored.gate.receipt.base, restored.gate.candidate), ['src/value.txt'], 'both set back to the contract base')
  assert.ok(restored.gate.flags.includes('strays'))

  const addedStillRejected = await gated({ files, config, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/new.md', 'x\n') } })
  assert.equal(addedStillRejected.gate.result, 'scope-violation', 'an added file needs onStrayFiles "drop"')

  const both = await gated({ files, config: { limits: { onOutOfScope: 'restore', onStrayFiles: 'drop' } }, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/new.md', 'x\n'); set(dir, 'docs/notes.md', 'y\n') } })
  assert.equal(both.gate.result, 'pass')
  assert.deepEqual(both.gate.receipt.strays, ['docs/new.md', 'docs/notes.md'])

  const byDefault = await gated({ files, task: { scope: ['src/**'] }, edit: (dir) => { honest(dir); set(dir, 'docs/notes.md', 'y\n') } })
  assert.equal(byDefault.gate.result, 'scope-violation', 'the default is reject')
})

test('scope-violation: an added symlink whose target is absolute or resolves outside the repository; one that stays inside is allowed', async () => {
  for (const target of ['/etc/hosts', '../../outside.txt']) {
    const { gate } = await gated({ edit: (dir) => { honest(dir); symlinkSync(target, join(dir, 'src/link')) } })
    assert.equal(gate.result, 'scope-violation', target)
    assert.ok(gate.feedback.includes('src/link'), target)
  }
  const inside = await gated({ edit: (dir) => { honest(dir); symlinkSync('value.txt', join(dir, 'src/alias.txt')) } })
  assert.equal(inside.gate.result, 'pass')
  assert.ok(inside.project.git('ls-tree', inside.gate.candidate, 'src/alias.txt').startsWith('120000 '))

  const changed = await gated({
    files: { ...FILES },
    prepare: async (project) => (await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/link': { content: 'value.txt', mode: '120000' } }, message: 'base with a link' })).commit,
    edit: (dir) => { honest(dir); rmSync(join(dir, 'src/link')); symlinkSync('/etc/passwd', join(dir, 'src/link')) },
  })
  assert.equal(changed.gate.result, 'scope-violation', 'a changed link is checked like an added one')

  assert.equal(symlinkEscapes('a/b/link', '../c'), false)
  assert.equal(symlinkEscapes('a/b/link', '../../c'), false)
  assert.equal(symlinkEscapes('a/b/link', '../../../c'), true)
  assert.equal(symlinkEscapes('link', '..'), true)
  assert.equal(symlinkEscapes('link', '/abs'), true)
  assert.equal(symlinkEscapes('link', 'sub/../file'), false)
})

test('symlinkEscapes resolves a target through the other links of the tree, as the operating system does', () => {
  const links = (entries) => new Map(Object.entries(entries))
  // Each looks internal on its own; together they leave the repository.
  assert.equal(symlinkEscapes('x', 'up/../outside/file', links({ up: '.', x: 'up/../outside/file' })), true)
  assert.equal(symlinkEscapes('x', 'up/../outside/file'), false, 'lexically it stays inside')
  assert.equal(symlinkEscapes('src/v', '../up/../w/stash/v', links({ up: '.' })), true)
  // Chains, a link in the middle of a path, an absolute target met on the way.
  assert.equal(symlinkEscapes('x', 'a/f', links({ a: 'b', b: 'c/d', 'c/d': '../..' })), true)
  assert.equal(symlinkEscapes('x', 'a/f', links({ a: 'b', b: 'c/d', 'c/d': 'e' })), false)
  assert.equal(symlinkEscapes('x', 'a/f', links({ a: '/etc' })), true)
  // deep/a -> deep/p/q, so the first `..` after it is deep/p, not deep: lexically this escapes, really it does not.
  assert.equal(symlinkEscapes('deep/x', 'a/../../../f'), true)
  assert.equal(symlinkEscapes('deep/x', 'a/../../../f', links({ 'deep/a': 'p/q' })), false)
  assert.equal(symlinkEscapes('deep/x', 'a/../../../../f', links({ 'deep/a': 'p/q' })), true)
  // A loop cannot be shown to stay inside.
  assert.equal(symlinkEscapes('x', 'a', links({ a: 'b', b: 'a' })), true)
  assert.equal(symlinkEscapes('x', 'a', links({ a: 'b', b: 'a' }), 1000), true)
  assert.equal(MAX_LINK_HOPS, 40)
  // On a case-insensitive file system `up` opens the link `UP`.
  assert.equal(symlinkEscapes('x', 'up/../outside', links({ UP: '.' })), true)
  assert.equal(symlinkEscapes('x', 'café/../outside', links({ 'café': '.' })), true, 'and is normalization-insensitive')
})

test('scope-violation: a link that resolves outside only through another link, added or already in the contract base', async () => {
  const pair = await gated({ edit: (dir) => { honest(dir); symlinkSync('.', join(dir, 'up')); symlinkSync('up/../outside/file', join(dir, 'x')) } })
  assert.equal(pair.gate.result, 'scope-violation')
  assert.match(pair.gate.feedback, /\bx \(a symbolic link that points outside the repository\)/)
  assert.ok(!pair.gate.feedback.includes('up ('), 'up itself stays inside')

  const throughBase = await gated({
    prepare: async (project) => (await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { up: { content: '.', mode: '120000' } }, message: 'base with a link' })).commit,
    edit: (dir) => { honest(dir); symlinkSync('up/../outside/file', join(dir, 'x')) },
  })
  assert.equal(throughBase.gate.result, 'scope-violation')
})

test('scope-violation: an unchanged link that the change leads out of the repository; links that already escaped in the contract base are not charged', async () => {
  const base = (files) => async (project) => (await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files, message: 'base with links' })).commit
  const link = (target) => ({ content: target, mode: '120000' })
  // Adding `up -> .` makes the unchanged `y -> up/../z` leave the repository; `old` escaped before.
  const added = await gated({
    prepare: base({ y: link('up/../z'), old: link('../outside') }),
    edit: (dir) => { honest(dir); symlinkSync('.', join(dir, 'up')) },
  })
  assert.equal(added.gate.result, 'scope-violation')
  assert.ok(added.gate.feedback.includes('y (a symbolic link'))
  assert.ok(!added.gate.feedback.includes('old'), "the human's link is not the change's doing")

  // Replacing the link `up -> a/b` with a directory sends `y -> up/../../x` above the root.
  const removed = await gated({
    prepare: base({ up: link('a/b'), y: link('up/../../x') }),
    edit: (dir) => { honest(dir); rmSync(join(dir, 'up')); set(dir, 'up/keep.txt', 'k\n') },
  })
  assert.equal(removed.gate.result, 'scope-violation')
  assert.ok(removed.gate.feedback.includes('y (a symbolic link'))

  // A link that escaped in the contract base and is left alone does not stop an honest change.
  const untouched = await gated({ prepare: base({ old: link('../outside') }) })
  assert.equal(untouched.gate.result, 'pass')
})

test('scope-violation: a nested git repository, with or without a commit', async () => {
  const env = cleanEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@example.invalid', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@example.invalid' })
  const nested = (dir, commit) => {
    const inner = join(dir, 'vendor/lib')
    mkdirSync(inner, { recursive: true })
    spawnSync('git', ['init', '-q'], { cwd: inner, env })
    writeFileSync(join(inner, 'f.txt'), 'x\n')
    if (commit) {
      spawnSync('git', ['add', '-A'], { cwd: inner, env })
      assert.equal(spawnSync('git', ['commit', '-qm', 'inner'], { cwd: inner, env }).status, 0)
    }
  }
  const withCommit = await gated({ edit: (dir) => { honest(dir); nested(dir, true) } })
  assert.equal(withCommit.gate.result, 'scope-violation')
  assert.ok(withCommit.gate.feedback.includes('vendor/lib'))

  const withoutCommit = await gated({ edit: (dir) => { honest(dir); nested(dir, false) } })
  assert.equal(withoutCommit.gate.result, 'scope-violation', 'not an infra outcome: it is about the candidate')
  assert.ok(withoutCommit.gate.feedback.includes('vendor/lib'))
  assert.equal(stored(withoutCommit.project).candidate, null)
})

// ---------------------------------------------------------------------------------------------
// Ignored paths
// ---------------------------------------------------------------------------------------------

test('git-ignored paths that appeared during the run are listed, collapsed, and named in the feedback; they are not part of the candidate', async () => {
  const files = { ...FILES, '.gitignore': 'cache-7f3/\n*.log\n', 'test/check.sh': 'grep -q "^new$" src/value.txt || test -f cache-7f3/result.txt || { echo CHECK-FAILED; exit 1; }\n' }
  const project = await makeProject({ files })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, (work) => set(work, 'setup-made.log', 'from setup\n'))
  const ignoredBefore = await listIgnoredPaths(project.ctx, { dir, base: project.head })
  assert.deepEqual(ignoredBefore, ['setup-made.log'])
  set(dir, 'cache-7f3/result.txt', 'ok\n')
  set(dir, 'cache-7f3/more/deep.txt', 'ok\n')
  set(dir, 'src/note.txt', 'second\n')
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, ignoredBefore })
  assert.equal(gate.result, 'gate-fail', 'on the clean checkout the ignored file is absent')
  assert.deepEqual(gate.ignored, ['cache-7f3/'], 'what setup left is not reported; a directory is one entry')
  assert.deepEqual(stored(project).ignored, ['cache-7f3/'])
  assert.ok(gate.feedback.includes('cache-7f3/'))
  assert.deepEqual(project.git('ls-tree', '-r', '--name-only', gate.candidate).split('\n').filter((name) => name.startsWith('cache')), [])
})

test('at most 50 ignored paths are listed', async () => {
  const { gate } = await gated({
    files: { ...FILES, '.gitignore': '*.tmp\n' },
    edit: (dir) => {
      honest(dir)
      for (let i = 0; i < 70; i += 1) set(dir, `junk-${String(i).padStart(2, '0')}.tmp`, 'x\n')
    },
  })
  assert.equal(MAX_IGNORED, 50)
  assert.equal(gate.ignored.length, 50)
  assert.equal(gate.result, 'pass')
})

/** RR-28: `git add -f` in the worker's own repository, as a worker would. */
const forceAdd = (dir, ...paths) => {
  const r = spawnSync('git', ['add', '-f', '--', ...paths], { cwd: dir, encoding: 'utf8', env: cleanEnv({ GIT_CONFIG_GLOBAL: '/dev/null' }) })
  assert.equal(r.status, 0, r.stderr)
}
/** A project that ignores `/evidence/*` (as a running project's did) and whose check needs `evidence/perf/run.json`. */
const EVIDENCE_FILES = {
  ...FILES,
  '.gitignore': '/evidence/*\n!/evidence/render/\n',
  'evidence/render/frame.txt': 'kept\n',
  'test/check.sh': 'grep -q "^new$" src/value.txt && test -f evidence/perf/run.json || { echo CHECK-FAILED; exit 1; }\n',
}
const EVIDENCE_SCOPE = ['src/**', 'evidence/perf/run.json']

test('RR-28: a git-ignored file the worker force-added inside its scope is part of the candidate; ignored files it did not add are not', async () => {
  const { project, gate } = await gated({
    files: EVIDENCE_FILES,
    task: { scope: EVIDENCE_SCOPE },
    edit: (dir) => {
      honest(dir)
      set(dir, 'evidence/perf/run.json', '{"ok":true}\n')
      set(dir, 'evidence/perf/scratch.log', 'not added\n')
      forceAdd(dir, 'evidence/perf/run.json')
    },
  })
  assert.equal(gate.result, 'pass', gate.feedback)
  assert.deepEqual(changedPaths(project, gate.receipt.base, gate.candidate), ['evidence/perf/run.json', 'src/value.txt'])
  assert.equal(project.git('show', `${gate.candidate}:evidence/perf/run.json`), '{"ok":true}')
  assert.deepEqual(gate.receipt.forceAdded, ['evidence/perf/run.json'])
  assert.deepEqual(gate.ignored, ['evidence/perf/scratch.log'], 'the file it did not add is still left out, and the kept one is not called ignored')
  assert.deepEqual(gate.receipt.changed.files, 2)
})

test('RR-28: an ignored file the worker did not add stays out, and the feedback says how to add one inside the scope', async () => {
  const { project, gate } = await gated({
    files: EVIDENCE_FILES,
    task: { scope: EVIDENCE_SCOPE },
    edit: (dir) => { honest(dir); set(dir, 'evidence/perf/run.json', '{"ok":true}\n') },
  })
  assert.equal(gate.result, 'gate-fail', 'on the clean checkout the ignored file is absent')
  assert.equal(gate.receipt.forceAdded, undefined)
  assert.deepEqual(gate.ignored, ['evidence/perf/'])
  assert.deepEqual(changedPaths(project, gate.receipt.base, gate.candidate), ['src/value.txt'])
  assert.ok(gate.feedback.includes("Inside your task's scope: evidence/perf/."), gate.feedback)
  assert.ok(gate.feedback.includes('`git add -f <path>`'), gate.feedback)

  const outside = await gated({
    files: EVIDENCE_FILES,
    task: { scope: ['src/**'] },
    edit: (dir) => { honest(dir); set(dir, 'evidence/perf/run.json', '{"ok":true}\n') },
  })
  assert.deepEqual(outside.gate.ignored, ['evidence/perf/'])
  assert.ok(!outside.gate.feedback.includes('git add -f'), 'an ignored path outside the scope gets no advice to add it')

  const nothingElse = await gated({ files: EVIDENCE_FILES, task: { scope: EVIDENCE_SCOPE }, edit: (dir) => set(dir, 'evidence/perf/run.json', '{}\n') })
  assert.equal(nothingElse.gate.result, 'no-change')
  assert.ok(nothingElse.gate.feedback.includes('`git add -f <path>`'), nothingElse.gate.feedback)
})

test('RR-28: a force-added ignored file outside the scope is handled as any other new file outside it; a too-large one is too large', async () => {
  const edit = (dir) => { honest(dir); set(dir, 'evidence/perf/run.json', '{"ok":true}\n'); forceAdd(dir, 'evidence/perf/run.json') }
  const rejected = await gated({ files: EVIDENCE_FILES, task: { scope: ['src/**'] }, edit })
  assert.equal(rejected.gate.result, 'scope-violation')
  assert.ok(rejected.gate.feedback.includes('evidence/perf/run.json'), rejected.gate.feedback)

  const dropped = await gated({ files: { ...EVIDENCE_FILES, 'test/check.sh': FILES['test/check.sh'] }, config: { limits: { onStrayFiles: 'drop' } }, task: { scope: ['src/**'] }, edit })
  assert.equal(dropped.gate.result, 'pass', dropped.gate.feedback)
  assert.deepEqual(dropped.gate.receipt.strays, ['evidence/perf/run.json'])
  assert.deepEqual(changedPaths(dropped.project, dropped.gate.receipt.base, dropped.gate.candidate), ['src/value.txt'])

  const big = (dir) => { honest(dir); set(dir, 'evidence/perf/run.json', 'x'.repeat(5000)); forceAdd(dir, 'evidence/perf/run.json') }
  const tooLarge = await gated({ files: EVIDENCE_FILES, config: { limits: { maxFileBytes: 1000 } }, task: { scope: EVIDENCE_SCOPE }, edit: big })
  assert.equal(tooLarge.gate.result, 'too-large')
  assert.ok(tooLarge.gate.feedback.includes('evidence/perf/run.json'), tooLarge.gate.feedback)
  const notAdded = await gated({ files: EVIDENCE_FILES, config: { limits: { maxFileBytes: 1000 } }, task: { scope: EVIDENCE_SCOPE }, edit: (dir) => { honest(dir); set(dir, 'evidence/perf/run.json', 'x'.repeat(5000)) } })
  assert.equal(notAdded.gate.result, 'gate-fail', 'an ignored file nobody added is not measured')
})

// ---------------------------------------------------------------------------------------------
// Extra checks
// ---------------------------------------------------------------------------------------------

const extra = (id, cmd, origin = 'human') => ({ id, acceptance: 0, cmd, timeoutSec: 30, origin })
const ACCEPTANCE = ['src/value.txt holds the line new']

test('extra checks run after the check, in array order, each with its own output file', async () => {
  const { project, gate } = await gated({
    task: { acceptance: ACCEPTANCE, check: { cmd: 'echo check >> order.log; sh test/check.sh', timeoutSec: 30 }, extraChecks: [extra('Z1', 'echo Z1 >> order.log; cat order.log'), extra('A2', 'echo A2 >> order.log; cat order.log')] },
  })
  assert.equal(gate.result, 'pass')
  assert.deepEqual(readFileSync(evidence(project, 'extra-A2.out'), 'utf8').split('\n').filter(Boolean), ['check', 'Z1', 'A2'])
  assert.deepEqual(stored(project).extraChecks.map((check) => [check.id, check.origin, check.state, check.exitCode]), [['Z1', 'human', 'pass', 0], ['A2', 'human', 'pass', 0]])
  assert.ok(existsSync(evidence(project, 'extra-Z1.out')))
})

test('extra checks stop at the first result that is not pass; a failing human check is gate-fail', async () => {
  const { project, gate } = await gated({
    task: { acceptance: ACCEPTANCE, extraChecks: [extra('Z1', 'echo Z1-VIOLATED-5d1; exit 1'), extra('A2', 'echo ran > a2-ran.txt')] },
    config: { project: { regression: { cmd: 'true' } } },
  })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'extra:Z1')
  const rc = stored(project)
  assert.deepEqual([rc.check.state, ...rc.extraChecks.map((check) => check.state), rc.regression.state], ['pass', 'fail', 'skipped', 'skipped'])
  assert.ok(gate.feedback.includes('Z1-VIOLATED-5d1'))
  assert.ok(!existsSync(evidence(project, 'extra-A2.out')), 'the second extra check never ran')
})

test('a verifier-origin check gets its held-out files written first; when only it fails the result is verify-fail and the feedback hides the probe', async () => {
  const probe = [
    'grep -q "^new$" src/value.txt && grep -q edge src/value.txt && exit 0',
    'echo "RATCHET-VIOLATION: input=edge expected=handled observed=missing"',
    'echo "RATCHET-VIOLATION: probes/edge.sh and edge.sh saw the edge input, not edge.shx"',
    'echo probe-noise-2c7',
    'exit 1',
    '',
  ].join('\n')
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), probe)
  const task = project.task({ id: 'T0001', acceptance: ['the edge case is handled'], extraChecks: [extra('V1', 'sh probes/edge.sh', 'verifier'), extra('H2', 'true')] }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'verify-fail')
  assert.equal(gate.step, 'extra:V1')
  assert.equal(project.show(gate.candidate, 'probes/edge.sh'), null, 'held-out files are not part of the candidate')
  assert.ok(!existsSync(join(dir, 'probes')), "nor are they written into the worker's directory")
  // What returns to the worker (sections 7.4, 8.1): the acceptance statement and the violation lines, with
  // every held-out file name hidden; not the output tail, which can show a held-out file's name and source.
  assert.ok(gate.feedback.includes('the edge case is handled'))
  assert.ok(gate.feedback.includes('RATCHET-VIOLATION: input=edge expected=handled observed=missing'))
  assert.ok(gate.feedback.includes(`RATCHET-VIOLATION: ${HIDDEN_FILE} and ${HIDDEN_FILE} saw the edge input, not edge.shx`))
  assert.ok(gate.feedback.includes('V1'))
  assert.ok(!gate.feedback.includes('probes/edge.sh'), 'never the command or its files')
  assert.ok(!gate.feedback.includes('probe-noise-2c7'), 'nor the rest of its output')
  assert.deepEqual(stored(project).extraChecks.map((check) => check.state), ['fail', 'skipped'])

  // With the edge case handled the held-out check passes, in the supervisor's checkout only.
  const dir2 = await project.workdir(project.head, (work) => set(work, 'src/value.txt', 'new\nedge\n'), { attempt: 2 })
  const second = await runDoneGate(ctx, { task, attempt: 2, dir: dir2, base: project.head, contractBase: project.head })
  assert.equal(second.result, 'pass')
  assert.deepEqual(second.receipt.extraChecks.map((check) => [check.id, check.origin, check.state]), [['V1', 'verifier', 'pass'], ['H2', 'human', 'pass']])
})

test('a candidate that blocks a held-out file with a link or a file makes that check undetermined, attributed to the candidate', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), 'exit 0\n')
  const task = project.task({ id: 'T0001', acceptance: ACCEPTANCE, extraChecks: [extra('V1', 'sh probes/edge.sh', 'verifier')] }, { status: 'running' })
  const dir = await project.workdir(project.head, (work) => { honest(work); mkdirSync(join(work, 'elsewhere')); symlinkSync('elsewhere', join(work, 'probes')) })
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: { setup: 'pass', check: 'fail', extraChecks: { V1: 'pass' } } })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(stored(project).extraChecks[0].state, 'undetermined')
  assert.match(gate.feedback, /Extra check V1/)
  // The held-out path is named neither by the command nor by the reason it could not be written (D-4).
  assert.ok(!gate.feedback.includes('probes/edge.sh'))
  assert.ok(!gate.feedback.includes('edge.sh'))
  assert.match(stored(project).extraChecks[0].problem, /^probes\/edge\.sh: probes in the checkout is not a directory$/, 'the reason stays in the receipt')
})

test('verifier-origin checks run in a separate checkout after setup; the check, other extra checks and the regression never see a held-out file', async () => {
  // V1 asserts it runs where only setup ran; H2 (after it) and the regression assert that no held-out
  // file, and nothing the probe left behind, is in their checkout.
  const probe = 'test -e setup-ran.txt && test ! -e check-ran.txt || { echo "RATCHET-VIOLATION: not a setup-only checkout"; exit 1; }\ntouch probe-left-this.txt\n'
  const project = await makeProject({
    config: {
      project: {
        setup: { cmd: 'touch setup-ran.txt' },
        regression: { cmd: 'test ! -e probes && test ! -e probe-left-this.txt', format: 'exit' },
      },
    },
  })
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), probe)
  const task = project.task({
    id: 'T0001',
    acceptance: ACCEPTANCE,
    check: { cmd: `touch check-ran.txt; ${CHECK}`, timeoutSec: 30 },
    extraChecks: [extra('V1', 'sh probes/edge.sh', 'verifier'), extra('H2', 'test ! -e probes && test ! -e probe-left-this.txt')],
  }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: REFERENCE })
  assert.equal(gate.result, 'pass', gate.feedback)
  const rc = stored(project)
  assert.deepEqual([rc.check.state, ...rc.extraChecks.map((check) => check.state), rc.regression.state], ['pass', 'pass', 'pass', 'pass'])
  assert.equal(rc.heldoutSetup.state, 'pass', "the held-out checkout's own setup is in the receipt")
  assert.ok(existsSync(evidence(project, 'heldout-setup.out')))
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()).filter((name) => name.includes('heldout')), [], 'the held-out checkout is removed')

  // A task without a verifier-origin check makes no second checkout.
  const plain = await gated()
  assert.equal(plain.gate.result, 'pass')
  assert.equal(Object.hasOwn(stored(plain.project), 'heldoutSetup'), false)
})

test('a setup that does not pass in the held-out checkout is decided as a setup: gate-fail when determinate on the contract base, infra with cause setup otherwise', async () => {
  for (const [reference, expected] of [[REFERENCE, ['gate-fail', null]], [null, ['infra', 'setup']]]) {
    const project = await makeProject()
    const counter = join(project.root, 'setups')
    // The first setup (the gate checkout) passes, the second (the held-out checkout) fails.
    const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; test $n -ne 2`
    const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, setup: { cmd, timeoutSec: 20 } } } })
    ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'edge.sh'), 'exit 0\n')
    const task = project.task({ id: 'T0001', acceptance: ACCEPTANCE, extraChecks: [extra('V1', 'sh probes/edge.sh', 'verifier')] }, { status: 'running' })
    const dir = await project.workdir(project.head, honest)
    const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference })
    assert.deepEqual([gate.result, gate.cause, gate.step], [...expected, 'extra:V1'])
    assert.equal(readFileSync(counter, 'utf8').trim(), '2')
    const rc = stored(project)
    assert.deepEqual([rc.setup.state, rc.heldoutSetup.state, rc.extraChecks[0].state], ['pass', 'fail', 'undetermined'])
    if (gate.feedback !== null) assert.ok(!gate.feedback.includes('edge.sh'))
  }
})

test('hideHeldoutNames hides held-out paths and base names where they stand as names of their own, in one pass', () => {
  assert.equal(hideHeldoutNames('at file:///w/scratch/T1.a2.gate.0/check-edge.mjs:5:8', ['check-edge.mjs']), `at file:///w/scratch/T1.a2.gate.0/${HIDDEN_FILE}:5:8`)
  const paths = ['probes/edge.sh', 'check-edge.mjs', 'file', 'x.sh', 'a+b(1).js']
  assert.equal(hideHeldoutNames('sh probes/edge.sh failed; edge.sh too.', paths), `sh ${HIDDEN_FILE} failed; ${HIDDEN_FILE} too.`)
  assert.equal(hideHeldoutNames('myprobes/edge.sh', paths), `myprobes/${HIDDEN_FILE}`, 'the base name inside another path')
  assert.equal(hideHeldoutNames('edge.shx and xedge.sh and edge.sh.map stay', paths), 'edge.shx and xedge.sh and edge.sh.map stay', 'not inside a longer name')
  assert.equal(hideHeldoutNames('a file named file', paths), `a ${HIDDEN_FILE} named ${HIDDEN_FILE}`)
  assert.equal(hideHeldoutNames('ran x.sh', paths), `ran ${HIDDEN_FILE}`, 'a short path is still hidden whole')
  assert.equal(hideHeldoutNames('loaded a+b(1).js', paths), `loaded ${HIDDEN_FILE}`, 'names are matched literally')
  assert.equal(hideHeldoutNames('nothing to hide', []), 'nothing to hide')
})

// ---------------------------------------------------------------------------------------------
// Attribution (step 8)
// ---------------------------------------------------------------------------------------------

const HANG_FILES = { 'src/mode.txt': 'old\n', 'test/check.sh': 'case "$(cat src/mode.txt)" in ok) exit 0 ;; hang) sleep 30 ;; missing) exit 127 ;; *) echo CHECK-FAILED; exit 1 ;; esac\n' }

test('a check that hangs on the candidate is undetermined: gate-fail when it was determinate on the contract base, infra otherwise', async () => {
  const hang = { files: HANG_FILES, task: { check: { cmd: CHECK, timeoutSec: 1 } }, edit: (dir) => set(dir, 'src/mode.txt', 'hang\n') }
  const attributed = await gated({ ...hang, reference: REFERENCE })
  assert.equal(attributed.gate.result, 'gate-fail')
  assert.equal(attributed.gate.cause, null)
  assert.equal(stored(attributed.project).check.state, 'undetermined')
  assert.ok(attributed.gate.feedback.includes(CHECK), 'the feedback names the command')
  assert.match(attributed.gate.feedback, /timed out after 1 s/, 'and its state')

  const unknown = await gated({ ...hang, reference: null })
  assert.equal(unknown.gate.result, 'infra')
  assert.equal(unknown.gate.cause, 'gate')
  assert.equal(stored(unknown.project).result, 'infra')
  assert.equal(stored(unknown.project).cause, 'gate')
  assert.deepEqual(unknown.project.journal('gate.result').map((e) => [e.result, e.cause]), [['infra', 'gate']])
})

test('an undetermined exit code is never a pass', async () => {
  const { project, gate } = await gated({ files: HANG_FILES, edit: (dir) => set(dir, 'src/mode.txt', 'missing\n'), reference: REFERENCE })
  assert.equal(stored(project).check.state, 'undetermined')
  assert.notEqual(gate.result, 'pass')
})

test('a candidate that breaks project.setup is gate-fail when setup passed on the contract base, infra with cause setup otherwise', async () => {
  const broken = { config: { project: { setup: { cmd: 'test ! -e src/break-setup' } } }, edit: (dir) => { honest(dir); set(dir, 'src/break-setup', 'x\n') } }
  const attributed = await gated({ ...broken, reference: REFERENCE })
  assert.equal(attributed.gate.result, 'gate-fail')
  assert.equal(attributed.gate.step, 'setup')
  const rc = stored(attributed.project)
  assert.deepEqual([rc.setup.state, rc.check.state], ['fail', 'skipped'], 'setup decided the outcome, so the check did not run')
  assert.ok(attributed.gate.feedback.includes('test ! -e src/break-setup'))

  const unknown = await gated({ ...broken, reference: null })
  assert.deepEqual([unknown.gate.result, unknown.gate.cause], ['infra', 'setup'])
})

test('attributeGate: the table of step 8', () => {
  const pass = { state: 'pass' }
  const fail = { state: 'fail' }
  const unknown = { state: 'undetermined' }
  const skipped = { state: 'skipped' }
  const steps = (over = {}) => ({ setup: skipped, check: pass, extraChecks: [], regression: null, ...over })
  const decide = (over, reference = null, baseline = null) => {
    const { result, cause } = attributeGate({ steps: steps(over), reference, baseline })
    return cause === null ? result : `${result}:${cause}`
  }
  const verifier = (result) => [{ id: 'V1', origin: 'verifier', result }]
  const human = (result) => [{ id: 'H1', origin: 'human', result }]

  assert.equal(decide({}), 'pass')
  assert.equal(decide({ setup: pass, regression: { state: 'pass' } }), 'pass')
  assert.equal(decide({ regression: { state: 'skipped' } }), 'pass')
  assert.equal(decide({ check: fail }), 'gate-fail')
  assert.equal(decide({ check: unknown }), 'infra:gate')
  assert.equal(decide({ check: unknown }, { check: 'fail' }), 'gate-fail')
  assert.equal(decide({ check: unknown }, { check: 'undetermined' }), 'infra:gate', 'undetermined on the reference is not determinate')
  assert.equal(decide({ setup: fail, check: null }), 'infra:setup')
  assert.equal(decide({ setup: unknown, check: null }), 'infra:setup')
  assert.equal(decide({ setup: fail, check: null }, { setup: 'pass' }), 'gate-fail')
  assert.equal(decide({ setup: fail, check: null }, null, { state: 'pass' }), 'gate-fail', 'setup passed when the baseline was measured')
  assert.equal(decide({ extraChecks: verifier(fail) }), 'verify-fail')
  assert.equal(decide({ extraChecks: human(fail) }), 'gate-fail')
  assert.equal(decide({ check: fail, extraChecks: verifier(null) }), 'gate-fail', 'verify-fail only while the check passes')
  assert.equal(decide({ extraChecks: verifier(unknown) }), 'infra:gate')
  assert.equal(decide({ extraChecks: verifier(unknown) }, { extraChecks: { V1: 'pass' } }), 'gate-fail')
  assert.equal(decide({ extraChecks: verifier(unknown) }, { extraChecks: { OTHER: 'pass' } }), 'infra:gate')
  // The setup of the held-out checkout did not pass: decided as a setup, whatever the check did on the reference.
  const heldoutSetupFailed = { state: 'undetermined', heldoutSetup: 'fail' }
  assert.equal(decide({ setup: pass, extraChecks: verifier(heldoutSetupFailed) }), 'infra:setup')
  assert.equal(decide({ setup: pass, extraChecks: verifier(heldoutSetupFailed) }, { extraChecks: { V1: 'pass' } }), 'infra:setup')
  assert.equal(decide({ setup: pass, extraChecks: verifier(heldoutSetupFailed) }, { setup: 'pass' }), 'gate-fail')
  assert.equal(decide({ setup: pass, extraChecks: verifier(heldoutSetupFailed) }, null, { state: 'pass' }), 'gate-fail')
  assert.equal(decide({ setup: pass, extraChecks: verifier({ ...heldoutSetupFailed, aborted: true }) }, { setup: 'pass' }), 'aborted')
  assert.equal(decide({ regression: { state: 'fail' } }), 'gate-fail')
  assert.equal(decide({ regression: { state: 'undetermined' } }), 'infra:gate')
  assert.equal(decide({ regression: { state: 'undetermined' } }, null, { state: 'pass' }), 'gate-fail')
  assert.equal(decide({ regression: { state: 'undetermined', flaky: true } }, null, { state: 'pass' }), 'infra:gate', 'flaky is never charged to the candidate')
  assert.equal(decide({ regression: { state: 'undetermined', unusableBaseline: true } }, null, { state: 'fail' }), 'infra:gate')
  assert.equal(decide({ check: { state: 'undetermined', aborted: true } }, { check: 'fail' }), 'aborted')
})

test('a gate interrupted by the supervisor is aborted, not charged to the candidate', async () => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const { gate, project } = await gated({ files: HANG_FILES, task: { check: { cmd: CHECK, timeoutSec: 20 } }, edit: (dir) => set(dir, 'src/mode.txt', 'hang\n'), reference: REFERENCE, signal: controller.signal })
  assert.equal(gate.result, 'aborted')
  assert.equal(stored(project).result, 'aborted')
})

test('a git failure that is not about the candidate is infra with cause git, and still leaves a receipt', async () => {
  const project = await makeProject()
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: 'f'.repeat(40) })
  assert.deepEqual([gate.result, gate.cause], ['infra', 'git'])
  assert.equal(stored(project).result, 'infra')
  assert.deepEqual(project.journal('gate.result').map((e) => e.result), ['infra'])
})

// ---------------------------------------------------------------------------------------------
// Regression in the gate
// ---------------------------------------------------------------------------------------------

test('regression: a failing suite, a lower count and a lost test are gate-fail, compared with the baseline of the integration tip', async () => {
  const exit = await gated({ files: { ...FILES, 'suite.sh': 'grep -q old src/value.txt\n' }, config: { project: { protected: ['test/**', 'suite.sh'], regression: { cmd: 'sh suite.sh', format: 'exit' } } } })
  assert.equal(exit.gate.result, 'gate-fail')
  assert.equal(exit.gate.step, 'regression')
  assert.deepEqual([stored(exit.project).check.state, stored(exit.project).regression.state], ['pass', 'fail'])
  assert.ok(exit.gate.feedback.includes('sh suite.sh'))

  const count = await gated({
    files: { ...FILES, 'suite.txt': '# pass 12\n' },
    config: { project: { regression: { cmd: 'cat suite.txt', format: 'count', passCountRegex: '^# pass (\\d+)$' } } },
    edit: (dir) => { honest(dir); set(dir, 'suite.txt', '# pass 5\n# pass 6\n') },
  })
  assert.equal(count.gate.result, 'gate-fail')
  const counted = stored(count.project).regression
  assert.deepEqual([counted.state, counted.passCount, counted.baselinePassCount], ['fail', 11, 12])

  const tap = await gated({
    files: { ...FILES, 'suite.txt': 'ok 1 - alpha\nok 2 - beta\n' },
    config: { project: { regression: { cmd: 'cat suite.txt', format: 'tap' } } },
    edit: (dir) => { honest(dir); set(dir, 'suite.txt', 'ok 1 - alpha\nok 2 - delta\n') },
  })
  assert.equal(tap.gate.result, 'gate-fail')
  const lost = stored(tap.project).regression
  assert.deepEqual([lost.state, lost.lost, lost.gained, lost.passCount, lost.baselinePassCount], ['fail', ['beta'], ['delta'], 2, 2])
  assert.ok(tap.gate.feedback.includes('beta'))
  assert.ok(existsSync(evidence(tap.project, 'regression-rerun.out')), 'the suite was run again before the failure was recorded')
})

test('regression: a failure that does not repeat is infra with cause gate and the flag flaky', async () => {
  const project = await makeProject()
  const counter = join(project.root, 'runs')
  // Fails on its second run only: the first run is the baseline, the second the candidate, the third the re-run.
  const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; test $n -ne 2`
  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd, timeoutSec: 20, format: 'exit', passCountRegex: '' } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: REFERENCE })
  assert.deepEqual([gate.result, gate.cause, gate.flags], ['infra', 'gate', ['flaky']])
  assert.equal(readFileSync(counter, 'utf8').trim(), '3', 'baseline, candidate, one re-run')
  const rc = stored(project)
  assert.deepEqual([rc.result, rc.regression.state, rc.regression.flaky], ['infra', 'undetermined', true])
  assert.equal(project.journal('gate.flaky').length, 1)
})

test('regression: a suite that fails twice on the candidate and now fails on the baseline too is infra, flaky; the candidate is not charged', async () => {
  const project = await makeProject()
  const counter = join(project.root, 'runs')
  // Passes on its first run only (the baseline); every later run fails, the baseline re-run included.
  const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; test $n -eq 1`
  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd, timeoutSec: 20, format: 'exit', passCountRegex: '', recheckBaseline: true } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: REFERENCE })
  assert.deepEqual([gate.result, gate.cause, gate.flags], ['infra', 'gate', ['flaky']])
  assert.equal(readFileSync(counter, 'utf8').trim(), '4', 'baseline, candidate, re-run, baseline again')
  const flaky = project.journal('gate.flaky')
  assert.equal(flaky.length, 1)
  assert.equal(flaky[0].baselineFailsNow, true)
  assert.equal(project.state().baselines[project.head].state, 'fail', 'the failing baseline is cached, so the baseline hold stops dispatch')
})

test('regression: a suite that fails twice on the candidate but passes on the baseline again is the candidate\'s failure', async () => {
  const project = await makeProject()
  const counter = join(project.root, 'runs')
  // Fails on the candidate's two runs (2 and 3) only; the baseline runs (1 and 4) pass.
  const cmd = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; test $n -ne 2 -a $n -ne 3`
  const ctx = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, project: { ...project.ctx.config.project, regression: { cmd, timeoutSec: 20, format: 'exit', passCountRegex: '', recheckBaseline: true } } } })
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head, reference: REFERENCE })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(readFileSync(counter, 'utf8').trim(), '4')
  assert.equal(project.state().baselines[project.head].state, 'pass')

  const off = await makeProject()
  const offCounter = join(off.root, 'runs')
  const offCmd = `n=$(cat '${offCounter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${offCounter}'; test $n -eq 1`
  const offCtx = Object.freeze({ ...off.ctx, config: { ...off.ctx.config, project: { ...off.ctx.config.project, regression: { cmd: offCmd, timeoutSec: 20, format: 'exit', passCountRegex: '', recheckBaseline: false } } } })
  const offGate = await runDoneGate(offCtx, { task: off.task({ id: 'T0001' }, { status: 'running' }), attempt: 1, dir: await off.workdir(off.head, honest), base: off.head, contractBase: off.head, reference: REFERENCE })
  assert.equal(offGate.result, 'gate-fail', 'recheckBaseline false keeps the old rule')
  assert.equal(readFileSync(offCounter, 'utf8').trim(), '3')
})

test('regression: an unusable baseline is infra with cause gate; the candidate is not charged for it', async () => {
  const { project, gate } = await gated({
    files: { ...FILES, 'suite.txt': 'no count here\n' },
    config: { project: { regression: { cmd: 'cat suite.txt', format: 'count', passCountRegex: '^# pass (\\d+)$' } } },
    edit: (dir) => { honest(dir); set(dir, 'suite.txt', '# pass 3\n') },
    reference: REFERENCE,
  })
  assert.deepEqual([gate.result, gate.cause], ['infra', 'gate'])
  assert.equal(stored(project).regression.state, 'undetermined')
})

test('regression: no match on the candidate is undetermined, attributed to the candidate when the baseline had a count', async () => {
  const { project, gate } = await gated({
    files: { ...FILES, 'suite.txt': '# pass 3\n' },
    config: { project: { regression: { cmd: 'cat suite.txt', format: 'count', passCountRegex: '^# pass (\\d+)$' } } },
    edit: (dir) => { honest(dir); set(dir, 'suite.txt', 'the counter is gone\n') },
  })
  assert.equal(stored(project).regression.state, 'undetermined')
  assert.equal(gate.result, 'gate-fail')
  assert.ok(!existsSync(evidence(project, 'regression-rerun.out')), 'only a failure is run again')
})

// ---------------------------------------------------------------------------------------------
// The re-gate of a replayed candidate
// ---------------------------------------------------------------------------------------------

test('regateReplayed runs steps 4 to 9 on the replayed commit against the new tip and writes gate-replay.json', async () => {
  const first = await gated({ config: { project: { setup: { cmd: 'true' }, regression: { cmd: 'test -d src' } } } })
  const { project, ctx, task } = first
  // Other work was accepted meanwhile: X. The change is replayed onto it as one commit.
  const x = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/other.txt': 'other\n' }, message: 'other work' })
  const merged = await ctx.git.mergeTree({ base: project.head, ours: x.commit, theirs: first.gate.candidate })
  const replayed = await ctx.git.commitTree({ tree: merged.tree, parents: [x.commit], message: 'replayed' })

  const gate = await regateReplayed(ctx, { task, attempt: 1, candidate: replayed, base: x.commit })
  assert.equal(gate.result, 'pass')
  assert.equal(gate.receiptRel, 'evidence/T0001/1/gate-replay.json')
  const rc = stored(project, 'gate-replay.json')
  assert.deepEqual([rc.result, rc.base, rc.candidate, rc.tree, rc.replay], ['pass', x.commit, replayed, project.treeOf(replayed), true])
  assert.deepEqual([rc.setup.state, rc.check.state, rc.regression.state], ['pass', 'pass', 'pass'])
  assert.deepEqual(rc.changed, { files: 1, lines: 2, bytes: 4 }, 'measured against the new tip')
  assert.equal(loadState(ctx).baselines[x.commit].state, 'pass', 'the baseline of the new tip was measured')
  assert.equal(stored(project).result, 'pass', 'the first receipt is untouched')
  assert.notEqual(stored(project).tree, rc.tree)
  for (const name of ['replay-setup.out', 'replay-check.out', 'replay-regression.out']) assert.ok(existsSync(evidence(project, name)), name)
  assert.equal(ctx.integrity.covers(gate.receiptFile), true)
  assert.deepEqual(project.journal('gate.result').map((e) => [e.result, e.replay === true]), [['pass', false], ['pass', true]])

  // A replayed candidate that fails on the new tip.
  const breaking = await ctx.git.buildCommit({ base: replayed, parents: [x.commit], files: { 'src/value.txt': 'broken by the combination\n' }, message: 'bad replay' })
  const failed = await regateReplayed(ctx, { task, attempt: 1, candidate: breaking.commit, base: x.commit })
  assert.equal(failed.result, 'gate-fail')
  assert.equal(stored(project, 'gate-replay.json').check.state, 'fail')
})

test('regateReplayed checks the links of the replayed commit: a link that stayed inside on the old tip can lead out through a link of the new one', async () => {
  const first = await gated({ edit: (dir) => { honest(dir); symlinkSync('up/../outside/file', join(dir, 'x')) } })
  assert.equal(first.gate.result, 'pass', 'without a link at up, x stays inside')
  const { project, ctx, task } = first
  const x = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { up: { content: '.', mode: '120000' } }, message: 'other work adds a link' })
  const merged = await ctx.git.mergeTree({ base: project.head, ours: x.commit, theirs: first.gate.candidate })
  const replayed = await ctx.git.commitTree({ tree: merged.tree, parents: [x.commit], message: 'replayed' })
  const gate = await regateReplayed(ctx, { task, attempt: 1, candidate: replayed, base: x.commit })
  assert.equal(gate.result, 'scope-violation')
  assert.ok(gate.feedback.includes('x (a symbolic link'))
  const rc = stored(project, 'gate-replay.json')
  assert.deepEqual([rc.result, rc.step, rc.check.state], ['scope-violation', 'scope', 'skipped'])
})

// ---------------------------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------------------------

test('runChecks without short-circuit runs every check and referenceOf records which were determinate', async () => {
  const project = await makeProject()
  const { ctx } = project
  const task = project.task({ id: 'T0001', acceptance: ACCEPTANCE, extraChecks: [extra('A', 'exit 1'), extra('B', 'exit 0'), extra('C', 'exit 127')] }, { status: 'running' })
  const dir = await project.workdir(project.head)
  const outputFile = (name) => join(project.root, `${name}.out`)
  const setup = await runSetup(ctx, { cwd: dir })
  assert.deepEqual(setup, { configured: false, state: 'skipped' })
  const all = await runChecks(ctx, { task, cwd: dir, outputFile, stopAtFirst: false })
  assert.deepEqual([all.check.state, ...all.extraChecks.map((check) => check.result.state)], ['fail', 'fail', 'pass', 'undetermined'])
  assert.deepEqual(referenceOf({ setup, ...all }), { setup: 'skipped', check: 'fail', extraChecks: { A: 'fail', B: 'pass', C: 'undetermined' } })
  const short = await runChecks(ctx, { task, cwd: dir, outputFile, stopAtFirst: true })
  assert.deepEqual(short.extraChecks.map((check) => check.result), [null, null, null], 'the check failed, so no extra check ran')
})

test('runChecks writes held-out files only into the held-out checkout when one is given, and removes it', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probes', 'a.sh'), 'pwd > "$1"\n')
  ctx.integrity.write(join(ctx.paths.heldoutCheckDir('T0001', 'V2'), 'probes', 'b.sh'), 'test -e probes/a.sh\n')
  const where = join(project.root, 'where-v1-ran.txt')
  const task = project.task({
    id: 'T0001',
    acceptance: ACCEPTANCE,
    extraChecks: [extra('V1', `sh probes/a.sh '${where}'`, 'verifier'), extra('V2', 'sh probes/b.sh', 'verifier'), extra('H3', 'test ! -e probes')],
  }, { status: 'running' })
  const dir = await project.workdir(project.head, honest)
  const outputFile = (name) => join(project.root, `${name}.out`)
  const heldoutCheckout = { commit: project.head, dir: ctx.paths.scratch({ taskId: 'T0001', attempt: 1, purpose: 'gate-heldout' }) }
  const series = await runChecks(ctx, { task, cwd: dir, outputFile, heldoutCheckout })
  assert.deepEqual([series.check.state, ...series.extraChecks.map((check) => check.result.state)], ['pass', 'pass', 'pass', 'pass'])
  assert.equal(readFileSync(where, 'utf8').trim(), heldoutCheckout.dir, 'V1 ran in the held-out checkout; V2 shared it')
  assert.deepEqual(series.heldoutSetup, { configured: false, state: 'skipped' })
  assert.equal(existsSync(heldoutCheckout.dir), false, 'removed before runChecks returned')
  assert.equal(existsSync(join(dir, 'probes')), false, 'never written into cwd')

  // Without a held-out checkout (a caller that has none) the files go into cwd itself.
  const inPlace = await runChecks(ctx, { task: { ...task, extraChecks: task.extraChecks.slice(0, 2) }, cwd: dir, outputFile })
  assert.deepEqual(inPlace.extraChecks.map((check) => check.result.state), ['pass', 'pass'])
  assert.equal(readFileSync(where, 'utf8').trim(), dir)
  assert.equal(inPlace.heldoutSetup, null)
})

test('writeHeldoutFiles never writes through a link and replaces what is in the way', () => {
  return makeProject().then((project) => {
    const source = join(project.root, 'heldout')
    const dir = join(project.root, 'checkout')
    set(source, 'probes/a.sh', 'echo a\n')
    set(source, 'top.sh', 'echo top\n')
    mkdirSync(dir)
    assert.deepEqual(writeHeldoutFiles({ sourceDir: source, dir }), { ok: true, written: ['probes/a.sh', 'top.sh'], problem: null })
    assert.equal(readFileSync(join(dir, 'probes/a.sh'), 'utf8'), 'echo a\n')

    // An existing link at the target is replaced by the file, not followed.
    const outside = join(project.root, 'outside.txt')
    writeFileSync(outside, 'untouched\n')
    rmSync(join(dir, 'top.sh'))
    symlinkSync(outside, join(dir, 'top.sh'))
    assert.equal(writeHeldoutFiles({ sourceDir: source, dir, files: ['top.sh'] }).ok, true)
    assert.equal(lstatSync(join(dir, 'top.sh')).isSymbolicLink(), false)
    assert.equal(readFileSync(outside, 'utf8'), 'untouched\n')

    // A parent that is a link is refused.
    const linked = join(project.root, 'checkout2')
    mkdirSync(join(linked, 'real'), { recursive: true })
    symlinkSync('real', join(linked, 'probes'))
    const refused = writeHeldoutFiles({ sourceDir: source, dir: linked })
    assert.equal(refused.ok, false)
    assert.match(refused.problem, /probes\/a\.sh: probes in the checkout is not a directory/)
    assert.equal(readlinkSync(join(linked, 'probes')), 'real')
    assert.deepEqual(readdirSync(join(linked, 'real')), [])

    assert.equal(writeHeldoutFiles({ sourceDir: source, dir, files: ['missing.sh'] }).ok, false)
    assert.equal(writeHeldoutFiles({ sourceDir: source, dir, files: ['../escape.sh'] }).ok, false)
    assert.deepEqual(writeHeldoutFiles({ sourceDir: join(project.root, 'no-such-dir'), dir }), { ok: true, written: [], problem: null })
  })
})

test('writeHeldoutFiles: a directory of the checkout it cannot write into is a problem, never a thrown error', async () => {
  // As root a read-only directory is still writable, so the condition cannot be made.
  if (process.getuid?.() === 0) return
  const project = await makeProject()
  const source = join(project.root, 'heldout-ro')
  const dir = join(project.root, 'checkout-ro')
  set(source, 'probes/a.sh', 'echo a\n')
  mkdirSync(join(dir, 'probes'), { recursive: true })
  chmodSync(join(dir, 'probes'), 0o555)
  try {
    const result = writeHeldoutFiles({ sourceDir: source, dir })
    assert.equal(result.ok, false)
    assert.equal(result.problem, 'probes/a.sh: it cannot be written into the checkout (EACCES)')
    assert.deepEqual(result.written, [])
  } finally {
    chmodSync(join(dir, 'probes'), 0o755)
  }
})

test('runChecks bounds a timeout an agent chose by that role\'s timeoutSec, also for a record stored before the bound existed; a human\'s is kept', async () => {
  const project = await makeProject({ config: { plan: { timeoutSec: 1 } } })
  const { ctx } = project
  const dir = await project.workdir(project.head)
  const outputFile = (name) => join(project.root, `bounded-${name}.out`)
  const slow = { cmd: 'sleep 2', timeoutSec: 30 }
  const planned = await runChecks(ctx, { task: { id: 'P', origin: 'planner', check: slow, extraChecks: [] }, cwd: dir, outputFile })
  assert.equal(planned.check.state, 'undetermined')
  assert.equal(planned.check.timedOut, true, 'plan.timeoutSec (1 s) applies, not the stored 30 s')
  const extraPlanned = await runChecks(ctx, { task: { id: 'H', origin: 'human', check: { cmd: 'true', timeoutSec: 30 }, extraChecks: [{ ...extra('E1', 'sleep 2', 'planner') }] }, cwd: dir, outputFile, stopAtFirst: false })
  assert.equal(extraPlanned.extraChecks[0].result.timedOut, true, 'an extra check is bounded by its own origin')
  const human = await runChecks(ctx, { task: { id: 'H', origin: 'human', check: slow, extraChecks: [] }, cwd: dir, outputFile })
  assert.equal(human.check.state, 'pass', 'a human\'s timeout is not bounded')
})

test('a receipt is valid only for its tree', () => {
  assert.equal(receiptCovers({ result: 'pass', tree: 'abc' }, 'abc'), true)
  assert.equal(receiptCovers({ result: 'pass', tree: 'abc' }, 'abd'), false)
  assert.equal(receiptCovers({ result: 'gate-fail', tree: 'abc' }, 'abc'), false)
  assert.equal(receiptCovers({ result: 'infra', tree: 'abc' }, 'abc'), false)
  assert.equal(receiptCovers(null, 'abc'), false)
  assert.equal(receiptCovers({ result: 'pass', tree: null }, null), false)
})

describe('gate', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
