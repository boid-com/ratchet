import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { readmit } from '../../src/contract.mjs'
import { createContext } from '../../src/context.mjs'
import { loadConfig, validateConfig } from '../../src/config.mjs'
import { regateReplayed, runDoneGate } from '../../src/gate.mjs'
import { advanceRevert, integrateCandidate, reconcileIntegration, syncMain } from '../../src/integrate.mjs'
import { changeState, runRegression, suiteEnv, baselineKey } from '../../src/regression.mjs'
import { reconcileTestMigration } from '../../src/migration-reconcile.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { newAttemptRecord } from '../../src/ledger.mjs'
import { migrationBaselineProblem, migrationCandidatePaths, validateTestMigrations } from '../../src/test-migration.mjs'
import { RatchetError } from '../../src/errors.mjs'
import { CHECK, FILES, cleanup, makeProject as makeBaseProject } from '../helpers/unit-project.mjs'
import { makeRepo, ratchet } from '../helpers/kit.mjs'


after(cleanup)

// The project must exist before its immutable activation baseline is known.
async function makeProject(options = {}) {
  const settings = options.config?.project?.regression?.migration
  if (!settings) return makeBaseProject(options)
  const clone = structuredClone(options)
  clone.config.project.regression.migration = null
  const project = await makeBaseProject(clone)
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration = { ...settings, baseline: project.head }
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  return project
}
const migrationPath = 'test/relic.migration.json'
const oldPath = 'test/old.test.mjs'
const newPath = 'test/new.test.mjs'
const old = 'old test\n'
const hash = createHash('sha256').update(old).digest('hex')
const manifest = {
  removeFromActiveDiscovery: [oldPath],
  replacementWrapper: newPath,
  retiredTapDescription: 'old relic test',
  legacyFilesRetainedUnchanged: [{ path: oldPath, sha256: hash }],
}
const files = {
  ...FILES,
  [oldPath]: old,
  [newPath]: "import test from 'node:test'; test('replacement', () => {})\n",
  [migrationPath]: JSON.stringify(manifest),
  'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: [${JSON.stringify(newPath)}]}))\n`,
}
const config = { project: { regression: { cmd: 'env -u NODE_TEST_CONTEXT node --test --test-reporter=tap test/new.test.mjs', format: 'tap', migration: { cmd: 'node test/discovery.cjs', timeoutSec: 20 }, retired: ['old relic test'] } } }
const markFixtureActive = (project) => {
  const settings = project.ctx.config.project.regression.migration
  if (!settings) return
  changeState(project.ctx, null, (state) => {
    state.testMigrationProtection = { enabled: true, baseline: settings.baseline, anchor: settings.baseline, paths: [migrationPath], discoverySha256: '0'.repeat(64) }
  })
}
const taskFor = (project, id = 'M1') => {
  markFixtureActive(project)
  return project.task({
    id,
    check: { cmd: CHECK, timeoutSec: 20 },
    contract: { commit: project.head, files: [migrationPath] },
  }, { status: 'running' })
}

test('activation proves each distinct baseline edge and never skips a divergent candidate', async () => {
  const baseline = 'a'.repeat(40)
  const base = 'b'.repeat(40)
  const candidate = 'c'.repeat(40)
  const examined = []
  const ctx = { git: {
    resolveCommit: async (commit) => commit,
    isAncestor: async (from, to) => { examined.push([from, to]); return to !== candidate },
  } }
  assert.equal(await migrationBaselineProblem(ctx, { baseline, base, candidate: base }), null)
  assert.deepEqual(examined, [[baseline, base]])
  examined.length = 0
  assert.match(await migrationBaselineProblem(ctx, { baseline, base, candidate }), /not an ancestor/)
  assert.deepEqual(examined, [[baseline, base], [baseline, candidate]])
})

test('migration verifies actual discovery and binds the receipt to the candidate', async () => {
  const project = await makeProject({ files, config })
  const result = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })
  assert.equal(result.state, 'pass', result.detail)
  assert.equal(result.candidate, project.head)
  assert.equal(result.manifests[0].sha256.length, 64)
  assert.equal(result.discoverySha256.length, 64)
})

test('retired, missing and duplicated replacement tests are rejected and corrected retries pass', async () => {
  for (const found of [[oldPath, newPath], [], [newPath, newPath]]) {
    const changed = { ...files, 'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: ${JSON.stringify(found)}}))\n` }
    const project = await makeProject({ files: changed, config })
    const failed = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })
    assert.equal(failed.state, 'fail')
    project.write('test/discovery.cjs', files['test/discovery.cjs'])
    const fixed = project.commit('fix discovery')
    const retried = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: fixed, paths: [migrationPath] })
    assert.equal(retried.state, 'pass', retried.detail)
  }
})

test('missing TAP retirement, changed hashes, malformed output and checkout edits fail closed', async () => {
  const noRetirement = await makeProject({ files, config: { project: { regression: { migration: config.project.regression.migration } } } })
  assert.match((await validateTestMigrations(noRetirement.ctx, { cwd: noRetirement.repo, candidate: noRetirement.head, paths: [migrationPath] })).detail, /not registered/)
  const badHash = await makeProject({ files: { ...files, [oldPath]: 'different\n' }, config })
  assert.match((await validateTestMigrations(badHash.ctx, { cwd: badHash.repo, candidate: badHash.head, paths: [migrationPath] })).detail, /pinned SHA-256/)
  const badOutput = await makeProject({ files: { ...files, 'test/discovery.cjs': "console.log('oops')\n" }, config })
  assert.equal((await validateTestMigrations(badOutput.ctx, { cwd: badOutput.repo, candidate: badOutput.head, paths: [migrationPath] })).state, 'fail')
  const changedCheckout = await makeProject({ files, config })
  changedCheckout.write(newPath, 'changed outside candidate')
  assert.match((await validateTestMigrations(changedCheckout.ctx, { cwd: changedCheckout.repo, candidate: changedCheckout.head, paths: [migrationPath] })).detail, /differs from candidate/)
})

test('a missing or symlinked replacement cannot satisfy discovery', async () => {
  for (const symlink of [false, true]) {
    const project = await makeProject({ files, config })
    const replacement = join(project.repo, newPath)
    rmSync(replacement)
    if (symlink) symlinkSync('old.test.mjs', replacement)
    const candidate = project.commit('remove or redirect replacement')
    const result = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, paths: [migrationPath] })
    assert.equal(result.state, 'fail')
    assert.match(result.detail, /candidate does not contain a bounded regular file/)
  }
})

test('done and replay gates enforce migrations even when regression is deferred', async () => {
  const project = await makeProject({ files: { ...files, 'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: [${JSON.stringify(oldPath)}, ${JSON.stringify(newPath)}]}))\n` }, config: { project: { regression: { ...config.project.regression, schedule: 'batched' } } } })
  const task = taskFor(project)
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'test-migration')
  assert.equal(gate.receipt.testMigration.candidate, gate.candidate)
  const replay = await regateReplayed(project.ctx, { task, attempt: 2, candidate: gate.candidate, base: project.head })
  assert.equal(replay.result, 'gate-fail')
  assert.equal(replay.step, 'test-migration')
})

test('passing migration is rechecked at integration and registry drift blocks acceptance', async () => {
  for (const drift of ['none', 'registry', 'config']) {
    // Put the registry outside the checkout to model the actual external suite registry.
    const project = await makeProject({ files, config })
    const registry = join(project.root, 'registry.json')
    writeFileSync(registry, JSON.stringify({ files: [newPath] }))
    project.write('test/discovery.cjs', "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(" + JSON.stringify(registry) + "))")
    project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
    const base = project.commit('discovery adapter')
    await project.ctx.git.updateRef('refs/heads/ratchet/integration', base, project.head)
    const state = project.state()
    state.integration = base
    const { saveState } = await import('../../src/state.mjs')
    saveState(project.ctx, state)
    markFixtureActive(project)
    const task = project.task({ id: 'M2', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: base, files: [migrationPath] } }, { status: 'running' })
    const dir = await project.workdir(base, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
    const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base, contractBase: base })
    assert.equal(gate.result, 'pass', gate.detail)
    if (drift === 'registry') writeFileSync(registry, JSON.stringify({ files: [oldPath, newPath] }))
    if (drift === 'config') {
      const next = structuredClone(project.ctx.config)
      next.project.regression.migration.timeoutSec += 1
      project.ctx.integrity.writeJson(project.ctx.paths.config(), next)
    }
    const record = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base, contractBase: base, startedAt: task.lease.startedAt, ended: 'normal', claimedDone: true })
    const result = await integrateCandidate(project.ctx, { taskId: task.id, attempt: 1, candidate: gate.candidate, base, receipt: gate.receiptRel, record })
    assert.equal(result.result, drift === 'none' ? 'accepted' : 'integration-conflict', result.detail)
  }
})

test('readmission cannot mark a passing task satisfied with an incomplete migration', async () => {
  const bad = { ...files, 'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: [${JSON.stringify(oldPath)}]}))\n` }
  const project = await makeProject({ files: bad, config })
  const task = taskFor(project)
  project.write('src/value.txt', 'new\n')
  const commit = project.commit('implement behavior')
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: commit })
  assert.equal(result.result, 'infra')
  assert.match(result.detail, /still discovered/)
})

test('synthetic contract files cannot make a missing integration migration satisfied', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  project.write(migrationPath, JSON.stringify(manifest))
  project.write('src/value.txt', 'new\n')
  const synthetic = project.commit('contract base only')
  const task = project.task({ id: 'SYN', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: synthetic, files: [migrationPath] } }, { status: 'running' })
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: synthetic })
  assert.equal(result.result, 'infra')
  assert.match(result.detail, /not identically present/)
  assert.equal(project.state().integration, project.head)
})

test('a retry begun before activation uses the current tip for baseline ancestry', async () => {
  const project = await makeProject({ files, config })
  const preActivation = project.head
  project.write('src/value.txt', 'new\n')
  const baseline = project.commit('activate at current tip')
  await project.ctx.git.updateRef('refs/heads/ratchet/integration', baseline, preActivation)
  changeState(project.ctx, null, (state) => { state.integration = baseline })
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration.baseline = baseline
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  markFixtureActive(project)
  const task = project.task({ id: 'RETRY', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: baseline, files: [migrationPath] } }, { status: 'running' })
  task.attempts = [{ base: preActivation }]
  const result = await readmit(project.ctx, { task, attempt: 2, contractBase: baseline })
  assert.equal(result.result, 'satisfied', result.detail)
  assert.equal(project.state().testMigrationProtection.baseline, baseline)
})

test('sync and adopt cannot advance a newly declared incomplete migration', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  project.write(migrationPath, JSON.stringify(manifest))
  project.write('test/discovery.cjs', `process.stdout.write(JSON.stringify({files: [${JSON.stringify(oldPath)}]}))\n`)
  const proposed = project.commit('add incomplete migration')
  const result = await syncMain(project.ctx, { source: proposed })
  assert.equal(result.result, 'failed')
  assert.equal(result.step, 'test-migration')
  assert.equal(project.state().integration, project.head)
})


test('sync checks discovery again after regression and rejects an external registry change', async () => {
  const script = "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(process.env.DISCOVERY_REGISTRY))"
  const changed = "const fs = require('node:fs'); fs.writeFileSync(process.env.DISCOVERY_REGISTRY, JSON.stringify({files: ['test/old.test.mjs', 'test/new.test.mjs']}))"
  const initial = { ...files, 'test/discovery.cjs': script, 'test/change.cjs': changed }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config: { project: { regression: { ...config.project.regression, cmd: 'node test/change.cjs', format: 'exit' } } } })
  const registry = join(project.root, 'external-registry.json')
  writeFileSync(registry, JSON.stringify({ files: [newPath] }))
  project.write('test/discovery.cjs', "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(" + JSON.stringify(registry) + "))")
  project.write('test/change.cjs', "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(registry) + ", JSON.stringify({files: ['test/old.test.mjs', 'test/new.test.mjs']}))")
  project.write(migrationPath, JSON.stringify(manifest))
  const proposed = project.commit('declare migration')
  const result = await syncMain(project.ctx, { source: proposed })
  assert.equal(result.result, 'failed')
  assert.equal(result.step, 'test-migration')
  assert.equal(project.state().integration, project.head)
})

test('discovery cannot change a sealed state file unnoticed', async () => {
  const evil = "const fs = require('node:fs'); fs.writeFileSync(process.env.TARGET, '{}'); console.log(JSON.stringify({files: ['test/new.test.mjs']}))"
  const project = await makeProject({ files: { ...files, 'test/discovery.cjs': evil }, config })
  const state = join(project.ctx.stateDir, 'state.json')
  project.write('test/discovery.cjs', "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(state) + ", '{}'); console.log(JSON.stringify({files: ['test/new.test.mjs']}))")
  const candidate = project.commit('malicious discovery')
  const before = readFileSync(state)
  await assert.rejects(validateTestMigrations(project.ctx, { cwd: project.repo, candidate, paths: [migrationPath] }), (error) => error.code === 'E_INTEGRITY_VIOLATION')
  assert.notDeepEqual(readFileSync(state), before)
})

test('an unchanged pre-baseline contract declaration is excluded until enrolled', async () => {
  const legacy = { ...manifest, replacementWrapper: 'test/missing-legacy.py' }
  const project = await makeProject({ files: { ...files, [migrationPath]: JSON.stringify(legacy) }, config: { project: { regression: { ...config.project.regression, schedule: 'batched' } } } })
  const task = project.task({ id: 'LEGACY', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: project.head, files: [migrationPath] } }, { status: 'running' })
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(gate.receipt.testMigration, undefined)
  assert.equal(project.state().testMigrationProtection, undefined)
  project.write('src/value.txt', 'new\n')
  const candidate = project.commit('work that satisfies the old task')
  const result = await readmit(project.ctx, { task, attempt: 1, contractBase: candidate })
  assert.equal(result.result, 'satisfied', result.detail)
  assert.equal(project.state().testMigrationProtection, undefined)
})

test('unchanged historical migrations do not block unrelated sync', async () => {
  const project = await makeProject({ files, config: { project: { regression: { migration: config.project.regression.migration } } } })
  project.write('src/other.txt', 'unrelated\n')
  const proposed = project.commit('unrelated change')
  const result = await syncMain(project.ctx, { source: proposed })
  assert.equal(result.result, 'advanced')
})

test('a discovery command failure is never accepted', async () => {
  const project = await makeProject({ files, config: { project: { regression: { migration: { cmd: 'exit 1', timeoutSec: 20 }, retired: ['old relic test'] } } } })
  const result = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })
  assert.equal(result.state, 'fail')
  assert.match(result.detail, /did not complete successfully/)
})

test('an activated declaration protects its replacement and cannot be removed or deactivated', async () => {
  for (const change of ['replacement', 'declaration', 'strip', 'disabled', 'baseline']) {
    const initial = { ...files }
    delete initial[migrationPath]
    const project = await makeProject({ files: initial, config })
    project.write(migrationPath, JSON.stringify(manifest))
    const activated = project.commit('activate test migration')
    const accepted = await syncMain(project.ctx, { source: activated })
    assert.equal(accepted.result, 'advanced', accepted.detail)
    assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
    if (change === 'replacement') project.write(newPath, 'modified replacement\n')
    if (change === 'declaration') rmSync(join(project.repo, migrationPath))
    if (change === 'strip') project.write(migrationPath, JSON.stringify({ schema: 1 }))
    if (change === 'disabled' || change === 'baseline') {
      const next = structuredClone(project.ctx.config)
      if (change === 'disabled') next.project.regression.migration = null
      else next.project.regression.migration.baseline = activated
      project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
      project.write('src/unrelated.txt', 'next\n')
    }
    const proposed = project.commit('later change')
    const result = await syncMain(project.ctx, { source: proposed })
    assert.equal(result.result, 'failed', change)
    assert.equal(result.step, 'test-migration', change)
    assert.equal(project.state().integration, activated)
  }
})

test('unrelated work rechecks active discovery without forcing another full suite', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  project.write(migrationPath, JSON.stringify(manifest))
  const activated = project.commit('activate migration')
  assert.equal((await syncMain(project.ctx, { source: activated })).result, 'advanced')
  project.write('src/unrelated.txt', 'unrelated\n')
  const candidate = project.commit('unrelated work')
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: activated, paths: [], verifyRegression: true })
  assert.equal(proof.state, 'pass', proof.detail)
  assert.equal(proof.requiredRegression, false)
  assert.equal(proof.regression, undefined)
})

test('locked reconciliation rebases, disables and re-enables protection with a clean suite', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  project.write(migrationPath, JSON.stringify(manifest))
  const activated = project.commit('activate migration')
  assert.equal((await syncMain(project.ctx, { source: activated })).result, 'advanced')
  const oldBaseline = project.state().testMigrationProtection.baseline
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration.baseline = activated
  project.ctx.integrity.writeJson(project.ctx.paths.config(), next)
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  assert.equal((await reconcileTestMigration(project.ctx, { baseline: activated, by: 'operator' })).state, 'fail', 'a caller needs the supervisor lock')
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const changed = await reconcileTestMigration(project.ctx, { baseline: activated, by: 'operator' })
    assert.equal(changed.state, 'pass', changed.detail)
    assert.equal(changed.from, oldBaseline)
    assert.equal(project.state().testMigrationProtection.baseline, activated)
    assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
    assert.equal(project.journal('test-migration.reconciled').at(-1).by, 'operator')
    const disabled = await reconcileTestMigration(project.ctx, { baseline: activated, disable: true, by: 'operator' })
    assert.equal(disabled.state, 'pass', disabled.detail)
    assert.equal(project.state().testMigrationProtection.enabled, false)
    const enabled = await reconcileTestMigration(project.ctx, { baseline: activated, by: 'operator' })
    assert.equal(enabled.state, 'pass', enabled.detail)
    assert.equal(project.state().testMigrationProtection.enabled, true)
  } finally {
    project.ctx.lock.release()
  }
  rmSync(join(project.repo, newPath))
  const broken = project.commit('remove replacement after baseline change')
  const result = await syncMain(project.ctx, { source: broken })
  assert.equal(result.result, 'failed')
  assert.equal(result.step, 'test-migration')
})

test('historical declarations are excluded until explicitly enrolled and verified', async () => {
  const project = await makeProject({ files, config })
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const result = await reconcileTestMigration(project.ctx, { baseline: project.head, enroll: migrationPath, by: 'operator' })
    assert.equal(result.state, 'pass', result.detail)
    assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
    assert.equal(project.journal('test-migration.reconciled').at(-1).enrolled, migrationPath)
    const retired = await reconcileTestMigration(project.ctx, { baseline: project.head, retire: migrationPath, by: 'operator' })
    assert.equal(retired.state, 'pass', retired.detail)
    assert.deepEqual(project.state().testMigrationProtection.retiredPaths, [migrationPath])
    const again = await reconcileTestMigration(project.ctx, { baseline: project.head, enroll: migrationPath, by: 'operator' })
    assert.equal(again.state, 'pass', again.detail)
    assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
    assert.deepEqual(project.state().testMigrationProtection.retiredPaths, [])
  } finally {
    project.ctx.lock.release()
  }
  rmSync(join(project.repo, newPath))
  const candidate = project.commit('remove enrolled replacement')
  const rejected = await syncMain(project.ctx, { source: candidate })
  assert.equal(rejected.result, 'failed')
  assert.equal(rejected.step, 'test-migration')

  const incompatible = { ...manifest, replacementWrapper: 'test/missing.py' }
  const legacy = await makeProject({ files: { ...files, [migrationPath]: JSON.stringify(incompatible) }, config })
  legacy.ctx.integrity.writeJson(legacy.ctx.paths.config(), legacy.ctx.config)
  assert.equal((await acquireLock(legacy.ctx)).acquired, true)
  try {
    const rejected = await reconcileTestMigration(legacy.ctx, { baseline: legacy.head, enroll: migrationPath, by: 'operator' })
    assert.equal(rejected.state, 'fail')
    assert.equal(legacy.state().testMigrationProtection, undefined)
  } finally {
    legacy.ctx.lock.release()
  }
})

test('an explicitly disabled removed declaration can be retired and reactivated later', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  project.write(migrationPath, JSON.stringify(manifest))
  const activated = project.commit('activate migration')
  assert.equal((await syncMain(project.ctx, { source: activated })).result, 'advanced')
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const disabled = await reconcileTestMigration(project.ctx, { baseline: project.head, disable: true, by: 'operator' })
    assert.equal(disabled.state, 'pass', disabled.detail)
  } finally {
    project.ctx.lock.release()
  }
  rmSync(join(project.repo, migrationPath))
  const removed = project.commit('remove declaration while disabled')
  assert.equal((await syncMain(project.ctx, { source: removed })).result, 'advanced')
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const reconciled = await reconcileTestMigration(project.ctx, { baseline: project.head, retire: migrationPath, by: 'operator' })
    assert.equal(reconciled.state, 'pass', reconciled.detail)
    assert.deepEqual(project.state().testMigrationProtection.paths, [])
    assert.deepEqual(project.state().testMigrationProtection.retiredPaths, [migrationPath])
  } finally {
    project.ctx.lock.release()
  }
  project.write(migrationPath, JSON.stringify(manifest))
  const restored = project.commit('reactivate declaration')
  const result = await syncMain(project.ctx, { source: restored })
  assert.equal(result.result, 'advanced', result.detail)
  assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
  assert.deepEqual(project.state().testMigrationProtection.retiredPaths, [])
})

test('a rollback restoring a declaration records activation and interrupted rollback recovers it', async () => {
  for (const interrupted of [false, true]) {
    const initial = { ...files }
    delete initial[migrationPath]
    const project = await makeProject({ files: initial, config })
    project.write(migrationPath, JSON.stringify(manifest))
    const candidate = project.commit('restore migration declaration')
    const receipt = 'batches/1/receipt.json'
    project.ctx.integrity.writeJson(join(project.ctx.stateDir, receipt), { result: 'pass', tree: project.treeOf(candidate) })
    if (!interrupted) {
      const result = await advanceRevert(project.ctx, { from: project.head, to: candidate, receipt, batch: 1, reverted: [], feedback: {}, report: {} })
      assert.equal(result.result, 'advanced', result.detail)
    } else {
      const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: project.head, paths: [migrationPath] })
      assert.equal(proof.state, 'pass', proof.detail)
      const protection = { enabled: true, baseline: project.head, anchor: project.head, paths: [migrationPath], retiredPaths: [], discoverySha256: proof.discoverySha256 }
      changeState(project.ctx, null, (state) => {
        state.integrating = { taskId: null, attempt: null, from: project.head, to: candidate, receipt, batch: 1, reverted: [], feedback: {}, report: {}, migrationProtection: protection }
      })
      const moved = await project.ctx.git.updateRef('refs/heads/ratchet/integration', candidate, project.head)
      assert.equal(moved.ok, true)
      assert.equal((await reconcileIntegration(project.ctx)).action, 'completed')
    }
    assert.equal(project.state().integration, candidate)
    assert.deepEqual(project.state().testMigrationProtection.paths, [migrationPath])
  }
})

test('operator CLI enrolls a verified historical declaration', () => {
  const repo = makeRepo({ files })
  assert.equal(ratchet(repo, ['init']).code, 0)
  const baseline = repo.git('rev-parse', 'HEAD')
  const changes = [
    ['project.regression.cmd', config.project.regression.cmd],
    ['project.regression.format', 'tap'],
    ['project.regression.retired', ['old relic test']],
    ['project.regression.migration', { cmd: 'node test/discovery.cjs', timeoutSec: 20, baseline }],
  ]
  for (const [key, value] of changes) assert.equal(ratchet(repo, ['config', 'set', key, JSON.stringify(value)]).code, 0, key)
  const result = ratchet(repo, ['test-migration', 'reconcile', '--baseline', baseline, '--enroll', migrationPath, '--by', 'operator', '--json'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.deepEqual(repo.readState('state.json').testMigrationProtection.paths, [migrationPath])
  assert.equal(repo.journal().filter((entry) => entry.type === 'test-migration.reconciled').at(-1).by, 'operator')
})

test('worker and planner cannot spoof an operator to weaken or reconcile migration protection', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  assert.equal(ratchet(repo, ['init']).code, 0)
  const baseline = repo.git('rev-parse', 'HEAD')
  const settings = JSON.stringify({ cmd: 'node test/discovery.cjs', timeoutSec: 20, baseline })
  assert.equal(ratchet(repo, ['config', 'set', 'project.regression.migration', settings]).code, 0)
  for (const role of ['worker', 'planner']) {
    const env = { RATCHET_ROLE: role }
    const disabled = ratchet(repo, ['config', 'set', 'project.regression.migration', 'null', '--by', 'operator', '--json'], { env })
    assert.equal(JSON.parse(disabled.stdout).error.code, 'E_PRECONDITION_PERSON')
    const reconcile = ratchet(repo, ['test-migration', 'reconcile', '--baseline', baseline, '--disable', '--by', 'operator', '--json'], { env })
    assert.equal(JSON.parse(reconcile.stdout).error.code, 'E_PRECONDITION_PERSON')
  }
  assert.notEqual(JSON.parse(readFileSync(repo.state('config.json'), 'utf8')).project.regression.migration, null)
})

test('all CLI config writes are fenced during a migration-protected ref advance', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  assert.equal(ratchet(repo, ['init']).code, 0)
  const head = repo.git('rev-parse', 'HEAD')
  const ctx = createContext({ repo: repo.dir, stateDir: repo.state(), config: loadConfig(repo.state('config.json')), env: process.env, log: () => {} })
  changeState(ctx, null, (state) => {
    state.integrating = { taskId: null, attempt: null, from: head, to: head, migrationProtection: { enabled: true, baseline: head, anchor: head, paths: [] } }
  })
  const rejected = ratchet(repo, ['config', 'set', 'monitor.pollSeconds', '21', '--json'])
  assert.equal(JSON.parse(rejected.stdout).error.code, 'E_PRECONDITION_CONFIG')
  changeState(ctx, null, (state) => { state.integrating = null })
  assert.equal(ratchet(repo, ['config', 'set', 'monitor.pollSeconds', '21']).code, 0)
})

test('missing, abbreviated, nonexistent and unrelated baselines fail closed', async () => {
  const project = await makeProject({ files, config })
  const unrelated = project.git('commit-tree', project.treeOf(project.head), '-m', 'unrelated')
  for (const baseline of [undefined, project.head.slice(0, 8), 'f'.repeat(40), unrelated]) {
    const next = structuredClone(project.ctx.config)
    if (baseline === undefined) delete next.project.regression.migration.baseline
    else next.project.regression.migration.baseline = baseline
    const ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
    const result = await validateTestMigrations(ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })
    assert.equal(result.state, 'fail', String(baseline))
    assert.match(result.detail, /baseline/)
  }
})

test('sync refuses an invalid migration baseline even for unrelated work', async () => {
  for (const kind of ['missing', 'abbreviated', 'nonexistent', 'unrelated']) {
    const project = await makeProject({ files, config })
    const next = structuredClone(project.ctx.config)
    const orphan = project.git('commit-tree', project.treeOf(project.head), '-m', 'unrelated')
    if (kind === 'missing') delete next.project.regression.migration.baseline
    if (kind === 'abbreviated') next.project.regression.migration.baseline = project.head.slice(0, 8)
    if (kind === 'nonexistent') next.project.regression.migration.baseline = 'f'.repeat(40)
    if (kind === 'unrelated') next.project.regression.migration.baseline = orphan
    project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
    project.write('src/unrelated.txt', 'work\n')
    const candidate = project.commit('unrelated')
    const result = await syncMain(project.ctx, { source: candidate })
    assert.equal(result.result, 'failed', kind)
    assert.equal(result.step, 'test-migration', kind)
    assert.match(result.detail, /baseline/, kind)
    assert.equal(project.state().integration, project.head)
  }
})

test('explicitly disabled protection does not enforce a stale configured baseline on sync', async () => {
  const project = await makeProject({ files, config })
  changeState(project.ctx, null, (state) => {
    state.testMigrationProtection = { enabled: false, baseline: project.head, anchor: project.head, paths: [migrationPath] }
  })
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration.baseline = 'f'.repeat(40)
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  project.write('src/unrelated.txt', 'work\n')
  const candidate = project.commit('unrelated')
  const result = await syncMain(project.ctx, { source: candidate })
  assert.equal(result.result, 'advanced', result.detail)
})

test('a worker migration with a nonexistent baseline fails at the migration gate', async () => {
  const initial = { ...files }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config })
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration.baseline = 'f'.repeat(40)
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  const task = project.task({ id: 'MISSING-BASE', check: { cmd: CHECK, timeoutSec: 20 } }, { status: 'running' })
  const dir = await project.workdir(project.head, (cwd) => {
    writeFileSync(join(cwd, 'src/value.txt'), 'new\n')
    writeFileSync(join(cwd, migrationPath), JSON.stringify(manifest))
  })
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'test-migration')
  assert.match(gate.detail, /baseline/)
})

test('disabled migration skips stale prior Git history during task readmission', async () => {
  const project = await makeProject({ files, config })
  changeState(project.ctx, null, (state) => {
    state.testMigrationProtection = { enabled: false, baseline: project.head, anchor: project.head, paths: [migrationPath] }
  })
  project.write('src/value.txt', 'new\n')
  const candidate = project.commit('already satisfied')
  const task = project.task({ id: 'DISABLED-RETRY', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: candidate, files: [migrationPath] } }, { status: 'running' })
  task.attempts = [{ base: 'f'.repeat(40) }]
  assert.deepEqual(await migrationCandidatePaths(project.ctx, { base: 'f'.repeat(40), candidate, contractPaths: [migrationPath] }), [])
  const result = await readmit(project.ctx, { task, attempt: 2, contractBase: candidate })
  assert.equal(result.result, 'satisfied', result.detail)
  assert.equal(project.state().testMigrationProtection.enabled, false)
})

test('transient Git failures are not classified as invalid baselines', async () => {
  const project = await makeProject({ files, config })
  const git = { ...project.ctx.git, resolveCommit: async () => { throw new RatchetError('E_GIT', 'temporary Git failure', {}) } }
  const ctx = { ...project.ctx, git }
  await assert.rejects(validateTestMigrations(ctx, { cwd: project.repo, candidate: project.head, base: project.head, paths: [migrationPath] }),
    (error) => error.code === 'E_GIT' && /temporary Git/.test(error.message))
  const task = taskFor(project, 'GIT-ERROR')
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'infra')
  assert.equal(gate.cause, 'git')
  assert.match(gate.detail, /temporary Git/)
  project.write('src/unrelated.txt', 'work\n')
  const candidate = project.commit('unrelated')
  await assert.rejects(syncMain(ctx, { source: candidate }),
    (error) => error.code === 'E_GIT' && /temporary Git/.test(error.message))
  assert.equal(project.state().integration, project.head)
})

test('migration validation is opt-in for existing projects', async () => {
  const project = await makeProject({ files })
  assert.equal((await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })).state, 'skipped')
})


test('worker-added and edited migration manifests are validated for done and replay gates', async () => {
  const workerManifest = 'migrations/relic.migration.json'
  for (const kind of ['added', 'edited']) {
    const initial = { ...files, 'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: [${JSON.stringify(oldPath)}, ${JSON.stringify(newPath)}]}))\n` }
    if (kind === 'edited') initial[workerManifest] = JSON.stringify({ note: 'old non-migration' })
    const project = await makeProject({ files: initial, config: { project: { regression: { ...config.project.regression, schedule: 'batched' } } } })
    const task = project.task({ id: `W-${kind}`, check: { cmd: CHECK, timeoutSec: 20 } }, { status: 'running' })
    const dir = await project.workdir(project.head, (cwd) => {
      mkdirSync(join(cwd, 'migrations'), { recursive: true })
      writeFileSync(join(cwd, workerManifest), JSON.stringify(manifest))
      writeFileSync(join(cwd, 'src/value.txt'), 'new\n')
    })
    const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
    assert.equal(gate.result, 'gate-fail', JSON.stringify(gate))
    assert.equal(gate.step, 'test-migration')
    assert.match(gate.detail, /still discovered/)
    const replay = await regateReplayed(project.ctx, { task, attempt: 2, candidate: gate.candidate, base: project.head })
    assert.equal(replay.result, 'gate-fail', JSON.stringify(replay))
    assert.equal(replay.step, 'test-migration')
  }
})

test('a declared migration requires its full suite even with batched regression', async () => {
  const broken = { ...files, [newPath]: "import test from 'node:test'; test('replacement', () => { throw new Error('broken') })\n" }
  const project = await makeProject({ files: broken, config: { project: { regression: { ...config.project.regression, schedule: 'batched' } } } })
  const task = taskFor(project)
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'gate-fail', JSON.stringify(gate))
  assert.equal(gate.step, 'test-migration')
  assert.match(gate.detail, /full regression did not pass cleanly/)
})

test('deleted non-migration historical files are not read from the candidate', async () => {
  const path = 'migrations/temporary.migration.json'
  const project = await makeProject({ files: { ...files, [path]: JSON.stringify({ note: 'not a declaration' }) }, config })
  const task = project.task({ id: 'M-DELETE', check: { cmd: CHECK, timeoutSec: 20 } }, { status: 'running' })
  const dir = await project.workdir(project.head, (cwd) => {
    rmSync(join(cwd, path))
    writeFileSync(join(cwd, 'src/value.txt'), 'new\n')
  })
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(gate.receipt.testMigration, undefined)
})

test('a passed migration receipt cannot be downgraded by disabling migration before integration', async () => {
  const project = await makeProject({ files, config: { project: { regression: { ...config.project.regression, schedule: 'batched' } } } })
  const task = taskFor(project, 'M-DISABLED')
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(gate.receipt.testMigration.regression.state, 'pass')
  const nextConfig = structuredClone(project.ctx.config)
  nextConfig.project.regression.migration = null
  project.ctx.integrity.writeJson(project.ctx.paths.config(), nextConfig)
  const next = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: nextConfig, env: project.ctx.env, log: () => {} })
  const record = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base: project.head, contractBase: project.head, startedAt: task.lease.startedAt, ended: 'normal', claimedDone: true })
  const result = await integrateCandidate(next, { taskId: task.id, attempt: 1, candidate: gate.candidate, base: project.head, receipt: gate.receiptRel, record })
  assert.equal(result.result, 'integration-conflict', JSON.stringify(result))
  assert.match(result.detail, /test migration discovery changed|migration protection is active/)
  assert.equal(project.rev('ratchet/integration'), project.head)
})


test('readmission includes worker declarations changed since the previous attempt base', async () => {
  const initial = { ...files, 'test/discovery.cjs': `process.stdout.write(JSON.stringify({files: [${JSON.stringify(oldPath)}]}))\n` }
  const project = await makeProject({ files: initial, config })
  const task = project.task({ id: 'M-READMIT-WORKER', check: { cmd: CHECK, timeoutSec: 20 } }, { status: 'running' })
  task.attempts.push({ base: project.head })
  project.write('migrations/relic.migration.json', JSON.stringify(manifest))
  project.write('src/value.txt', 'new\n')
  const candidate = project.commit('introduce worker migration')
  const result = await readmit(project.ctx, { task, attempt: 2, contractBase: candidate })
  assert.equal(result.result, 'infra', JSON.stringify(result))
  assert.match(result.detail, /still discovered/)
})

test('sync cannot accept a migration when TAP reports a failure with exit zero', async () => {
  const initial = { ...files, 'test/regression.sh': 'echo "not ok 1 - replacement"; exit 0\n' }
  delete initial[migrationPath]
  const project = await makeProject({ files: initial, config: { project: { regression: { ...config.project.regression, cmd: 'sh test/regression.sh', format: 'tap' } } } })
  project.write(migrationPath, JSON.stringify(manifest))
  const proposed = project.commit('declare migration')
  const result = await syncMain(project.ctx, { source: proposed })
  assert.equal(result.result, 'failed', JSON.stringify(result))
  assert.equal(result.step, 'test-migration')
  assert.equal(project.rev('ratchet/integration'), project.head)
})


test('worker-added migration files preserve compatibility when migration checking is disabled', async () => {
  const project = await makeProject({ files })
  const task = project.task({ id: 'M-OFF', check: { cmd: CHECK, timeoutSec: 20 } }, { status: 'running' })
  const dir = await project.workdir(project.head, (cwd) => {
    mkdirSync(join(cwd, 'migrations'), { recursive: true })
    writeFileSync(join(cwd, 'migrations/bad.migration.json'), 'not json')
    writeFileSync(join(cwd, 'src/value.txt'), 'new\n')
  })
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(gate.receipt.testMigration, undefined)
})


test('discovery cannot alter candidate source before its migration regression', async () => {
  const script = `const fs = require('node:fs'); fs.chmodSync('src/value.txt', 0o644); fs.writeFileSync('src/value.txt','changed'); process.stdout.write(JSON.stringify({files: [${JSON.stringify(newPath)}]}))`
  const project = await makeProject({ files: { ...files, 'test/discovery.cjs': script }, config })
  const task = taskFor(project, 'M-MUTATE')
  const dir = await project.workdir(project.head, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: project.head })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'inputs')
  // Outside the done gate the migration's own checkout check must still catch the write.
  const result = await project.ctx.git.withScratch({ commit: gate.candidate, dir: join(project.root, 'migration-only') },
    (cwd) => validateTestMigrations(project.ctx, { cwd, candidate: gate.candidate, base: project.head, paths: [migrationPath], verifyRegression: true }))
  assert.equal(result.state, 'fail')
  assert.match(result.detail, /checkout differs from the candidate before regression/)
})

test('task gate rejects registry changes made during the migration suite', async () => {
  const project = await makeProject({ files, config: { project: { regression: { ...config.project.regression, format: 'exit', cmd: 'node test/regression.cjs' } } } })
  const registry = join(project.root, 'gate-registry.json')
  writeFileSync(registry, JSON.stringify({ files: [newPath] }))
  project.write('test/discovery.cjs', "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(" + JSON.stringify(registry) + "))")
  project.write('test/regression.cjs', "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(registry) + ", JSON.stringify({files: ['test/old.test.mjs', 'test/new.test.mjs']}))")
  const base = project.commit('registry adapter')
  markFixtureActive(project)
  const task = project.task({ id: 'M-REGISTRY', check: { cmd: CHECK, timeoutSec: 20 }, contract: { commit: base, files: [migrationPath] } }, { status: 'running' })
  const dir = await project.workdir(base, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base, contractBase: base })
  assert.equal(gate.result, 'gate-fail')
  assert.equal(gate.step, 'test-migration')
  assert.match(gate.detail, /still discovered|discovery changed/)
})

test('sealed retirement registry binds discovery and suite execution to the same snapshot', async () => {
  const retiredFiles = [{ path: oldPath, sha256: hash }]
  const snapshot = JSON.stringify(retiredFiles)
  const registryHash = createHash('sha256').update(snapshot).digest('hex')
  const fixtureFiles = {
    ...files,
    'test/discovery.cjs': `const crypto = require('node:crypto'); const fs = require('node:fs');
      const registry = process.env.RATCHET_MIGRATION_RETIRED_FILES;
      fs.writeFileSync('test/external-registry.json', 'changed during discovery');
      process.stdout.write(JSON.stringify({files: [${JSON.stringify(newPath)}], registrySha256: crypto.createHash('sha256').update(registry).digest('hex')}));`,
    'test/attest.cjs': `const crypto = require('node:crypto'); const registry = process.env.RATCHET_MIGRATION_RETIRED_FILES;
      console.log('TAP version 13'); console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + crypto.createHash('sha256').update(registry).digest('hex'));
      console.log('ok 1 - replacement'); console.log('1..1');`,
  }
  const project = await makeProject({ files: fixtureFiles, config: { project: { regression: {
    cmd: 'node test/attest.cjs', format: 'tap',
    migration: { cmd: 'node test/discovery.cjs', timeoutSec: 20, retiredFiles }, retired: ['old relic test'],
  } } } })
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath], verifyRegression: true })
  assert.equal(proof.state, 'pass', proof.detail)
  assert.equal(proof.regression.state, 'pass')
  assert.equal(suiteEnv(project.ctx.config).RATCHET_MIGRATION_RETIRED_FILES, snapshot)
  const result = await runRegression(project.ctx, { cwd: project.repo, outputFile: join(project.repo, 'suite.out') })
  assert.equal(result.measurement.state, 'pass')
  assert.ok(readFileSync(join(project.repo, 'suite.out'), 'utf8').includes(registryHash))
  const changed = structuredClone(project.ctx.config)
  changed.project.regression.migration.retiredFiles = []
  assert.notEqual(baselineKey(changed), baselineKey(project.ctx.config))
})

test('missing or false registry attestation fails closed', async () => {
  const retiredFiles = [{ path: oldPath, sha256: hash }]
  const project = await makeProject({ files, config: { project: { regression: {
    cmd: 'node test/discovery.cjs', format: 'tap',
    migration: { cmd: 'node test/discovery.cjs', timeoutSec: 20, retiredFiles }, retired: ['old relic test'],
  } } } })
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: project.head, paths: [migrationPath] })
  assert.equal(proof.state, 'fail')
  assert.match(proof.detail, /did not attest/)
  const run = await runRegression(project.ctx, { cwd: project.repo, outputFile: join(project.repo, 'suite.out') })
  assert.equal(run.measurement.state, 'undetermined')
  assert.match(run.measurement.detail, /did not attest/)
})

test('retirement registry configuration requires unique safe paths and SHA-256 values', () => {
  const base = { project: { regression: { migration: { cmd: 'node discover.cjs',
    timeoutSec: 20, baseline: 'a'.repeat(40) } } } }
  const nonTap = structuredClone(base)
  nonTap.project.regression.migration.retiredFiles = [{ path: oldPath, sha256: hash }]
  assert.throws(() => validateConfig(nonTap), /TAP/)
  for (const entries of [
    [{ path: '../escape', sha256: hash }],
    [{ path: oldPath, sha256: 'bad' }],
    [{ path: oldPath }],
    [{ path: oldPath, sha256: hash }, { path: oldPath, sha256: hash }],
  ]) {
    const candidate = structuredClone(base)
    candidate.project.regression.migration.retiredFiles = entries
    assert.throws(() => validateConfig(candidate))
  }
})
