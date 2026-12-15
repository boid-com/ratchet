import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { createContext } from '../../src/context.mjs'
import { buildContractBase } from '../../src/contract.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { newAttemptRecord } from '../../src/ledger.mjs'
import { validateConfig } from '../../src/config.mjs'
import { integrateCandidate, reconcileIntegration, syncMain } from '../../src/integrate.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { reconcileTestMigration } from '../../src/migration-reconcile.mjs'
import { changeState } from '../../src/regression.mjs'
import { gatesDown } from '../../src/vouch.mjs'
import { migrationPolicy } from '../../src/migration-policy.mjs'
import { baselineKey, cachedBaseline, completeTapPlan, measureBaseline, regressionStep, runRegression } from '../../src/regression.mjs'
import { validateTestMigrations } from '../../src/test-migration.mjs'
import { FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { makeRepo, ratchet } from '../helpers/kit.mjs'

after(cleanup)
const old = 'test/old.test.mjs'
const wrapper = 'test/new.test.mjs'
const child = 'test/new-driver.py'
const gd = 'test/new-driver.gd'
const manifestPath = 'test/transaction.migration.json'
const hash = (text) => createHash('sha256').update(text).digest('hex')
const oldText = 'old coverage\n'
const wrapperText = 'replacement wrapper\n'
const childText = 'python child\n'
const gdText = 'godot child\n'
const manifest = JSON.stringify({
  removeFromActiveDiscovery: [old],
  replacementWrapper: wrapper,
  retiredTapDescription: 'old behavior',
  legacyFilesRetainedUnchanged: [{ path: old, sha256: hash(oldText) }],
})
const runner = `
const fs = require('node:fs'), crypto = require('node:crypto'), cp = require('node:child_process')
const raw = process.env.RATCHET_MIGRATION_RETIRED_FILES || '[]'
const registry = JSON.parse(raw)
const digest = crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex')
const names = cp.execFileSync('git', ['ls-files', '-z', '--', 'test'], {encoding:'utf8'}).split('\\0').filter(Boolean)
const files = names.filter((p) => p.endsWith('.test.mjs')).filter((p) => !registry.some((r) => r.path === p && crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') === r.sha256)).sort()
if (process.argv.includes('--list')) console.log(JSON.stringify({files, registrySha256:digest}))
else {
  console.log('TAP version 13')
  console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + digest)
  files.forEach((p, i) => console.log('ok ' + (i+1) + ' - ' + (p === 'test/old.test.mjs' ? 'old behavior' : 'new behavior')))
  if (fs.existsSync('test/fail-suite')) console.log('not ok ' + (files.length+1) + ' - injected failure')
  console.log('1..' + (files.length + (fs.existsSync('test/fail-suite') ? 1 : 0)))
}
`

async function fixture() {
  const project = await makeProject({ files: { ...FILES, [old]: oldText, 'test/runner.cjs': runner } })
  const baseline = project.head
  const config = structuredClone(project.ctx.config)
  config.project.regression = {
    ...config.project.regression,
    cmd: 'node test/runner.cjs',
    format: 'tap',
    retired: [],
    migration: {
      cmd: 'node test/runner.cjs --list',
      timeoutSec: 20,
      baseline,
      retiredFiles: [],
      approvedMigrations: [{
        path: manifestPath,
        sha256: hash(manifest),
        replacements: [{ path: wrapper, sha256: hash(wrapperText) }],
        inputs: [{ path: child, sha256: hash(childText) }, { path: gd, sha256: hash(gdText) }],
      }],
    },
  }
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  return project
}
function addCandidate(project) {
  project.write(manifestPath, manifest)
  project.write(wrapper, wrapperText)
  project.write(child, childText)
  project.write(gd, gdText)
  return project.commit('approved migration candidate')
}

test('approved migration changes policy only for its exact committed candidate', async () => {
  const project = await fixture()
  const before = await migrationPolicy(project.ctx, project.head)
  assert.deepEqual(before.files, [])
  assert.deepEqual(before.descriptions, [])
  const oldBaseline = await measureBaseline(project.ctx, { commit: project.head })
  assert.equal(oldBaseline.entry.state, 'pass', oldBaseline.entry.detail)
  assert.equal(oldBaseline.entry.passed['old behavior'], 1)

  const candidate = addCandidate(project)
  const ordinary = await measureBaseline(project.ctx, { commit: candidate })
  assert.equal(ordinary.entry.passed['old behavior'], 1, 'historical measurement cannot activate a prospective approval')
  const staged = await measureBaseline(project.ctx, { commit: candidate, allowProposed: true })
  assert.equal(staged.entry.passed['old behavior'], undefined, 'candidate-gate measurement uses the prospective policy')
  assert.notEqual(ordinary.entry.key, staged.entry.key, 'historical and prospective baseline caches are isolated')
  const proposed = await migrationPolicy(project.ctx, candidate, { allowProposed: true })
  assert.deepEqual(proposed.files, [{ path: old, sha256: hash(oldText) }])
  assert.deepEqual(proposed.descriptions, ['old behavior'])
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [], 'approval alone leaves old tip policy unchanged')
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: project.head, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'pass', proof.detail)
  await project.ctx.git.withScratch({ commit: candidate, dir: project.ctx.paths.scratch({ purpose: 'transaction-test' }) }, async (cwd) => {
    const checked = await regressionStep(project.ctx, { cwd, candidate, allowProposed: true, baseline: oldBaseline.entry, outputFile: join(project.root, 'candidate.out'), rerunOutputFile: join(project.root, 'candidate-rerun.out') })
    assert.equal(checked.state, 'pass', checked.detail)
    const omitted = await runRegression(project.ctx, { cwd, outputFile: join(project.root, 'omitted.out') })
    assert.equal(omitted.measurement.state, 'undetermined')
  })
  const accepted = await syncMain(project.ctx, { source: candidate })
  assert.equal(accepted.result, 'advanced', accepted.detail)
  assert.equal(project.state().integration, candidate)
  assert.equal(project.state().testMigrationProtection.transactions.length, 1)
  assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null, 'pre-integration policy cache is not reused after the ref moves')
  const after = await measureBaseline(project.ctx, { commit: candidate })
  assert.equal(after.entry.state, 'pass', after.entry.detail)
  assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config), 'the committed policy has its own cached measurement')
  assert.equal((await migrationPolicy(project.ctx, candidate)).active[0].previouslyAccepted, true)
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [], 'historical baseline retains its original test')
})

test('unapproved and modified child dependencies never activate retirement', async () => {
  for (const modified of [child, gd]) {
    const project = await fixture()
    const candidate = addCandidate(project)
    project.write(modified, 'tampered input\n')
    const tampered = project.commit('tamper replacement input')
    assert.deepEqual((await migrationPolicy(project.ctx, tampered)).files, [])
    const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: tampered, base: project.head, paths: [manifestPath], verifyRegression: true })
    assert.equal(proof.state, 'fail')
    assert.match(proof.detail, /retired TAP description is not registered/)
    assert.equal(project.state().integration, project.head)
    assert.equal((await migrationPolicy(project.ctx, candidate, { allowProposed: true })).active.length, 1)
  }
  const project = await fixture()
  const candidate = addCandidate(project)
  const config = structuredClone(project.ctx.config)
  config.project.regression.migration.approvedMigrations = []
  const unapproved = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  assert.deepEqual((await migrationPolicy(unapproved, candidate)).files, [])
  const proof = await validateTestMigrations(unapproved, { cwd: project.repo, candidate, base: project.head, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'fail')
})

test('approval of a manifest already on the current tip needs verified operator enrollment', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  await project.ctx.git.updateRef('refs/heads/ratchet/integration', candidate, project.head)
  changeState(project.ctx, null, (state) => { state.integration = candidate })
  assert.deepEqual((await migrationPolicy(project.ctx, candidate)).files, [])
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const result = await reconcileTestMigration(project.ctx, { baseline: project.head, enroll: manifestPath, by: 'operator' })
    assert.equal(result.state, 'pass', result.detail)
    assert.equal(project.state().testMigrationProtection.transactions.length, 1)
    assert.equal((await migrationPolicy(project.ctx, candidate)).active[0].previouslyAccepted, true)
    assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [])
  } finally {
    project.ctx.lock.release()
  }
})

test('interrupted integration recovers candidate policy without changing historical policy', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: project.head, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'pass', proof.detail)
  const protection = { enabled: true, baseline: project.head, anchor: project.head, paths: [manifestPath],
    discoverySha256: proof.discoverySha256, policySha256: proof.policySha256, transactions: proof.transactions }
  changeState(project.ctx, null, (state) => {
    state.integrating = { taskId: null, attempt: null, from: project.head, to: candidate, receipt: null, replayed: false, sync: true, main: candidate, migrationProtection: protection }
  })
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [], 'in-flight state alone does not change the live policy')
  const moved = await project.ctx.git.updateRef('refs/heads/ratchet/integration', candidate, project.head)
  assert.equal(moved.ok, true)
  assert.equal((await reconcileIntegration(project.ctx)).action, 'completed')
  assert.equal((await migrationPolicy(project.ctx, candidate)).active.length, 1)
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [])
})

test('worker-controlled approvals are a protected policy change', async () => {
  const project = await fixture()
  const before = structuredClone(project.ctx.config)
  const after = structuredClone(before)
  after.project.regression.migration.approvedMigrations = []
  assert.ok(gatesDown(before, after).some((entry) => entry.key === 'project.regression.migration'))
  before.project.regression.migration = null
  assert.ok(gatesDown(before, project.ctx.config).some((entry) => entry.key === 'project.regression.migration'), 'enabling preapproved retirements also requires operator authority')
})

test('a failed transaction suite never advances the ref or activates retirement', async () => {
  const project = await fixture()
  addCandidate(project)
  project.write('test/fail-suite', 'fail\n')
  const candidate = project.commit('candidate with failing regression')
  const result = await syncMain(project.ctx, { source: candidate })
  assert.equal(result.result, 'failed')
  assert.equal(project.state().integration, project.head)
  assert.equal(project.state().testMigrationProtection, undefined)
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [])
})

test('a renewed approval and changed child require a new full-suite proof', async () => {
  const project = await fixture()
  const first = addCandidate(project)
  assert.equal((await syncMain(project.ctx, { source: first })).result, 'advanced')
  const changedChild = 'python child revision 2\n'
  project.write(child, changedChild)
  const second = project.commit('revise approved child')
  const next = structuredClone(project.ctx.config)
  next.project.regression.migration.approvedMigrations.push({
    path: manifestPath,
    sha256: hash(manifest),
    replacements: [{ path: wrapper, sha256: hash(wrapperText) }],
    inputs: [{ path: child, sha256: hash(changedChild) }, { path: gd, sha256: hash(gdText) }],
  })
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate: second, base: first, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'pass', proof.detail)
  assert.equal(proof.requiredRegression, true)
  assert.equal(proof.regression.state, 'pass')
  assert.equal((await syncMain(project.ctx, { source: second })).result, 'advanced')
  assert.equal(project.state().testMigrationProtection.transactions.length, 2)
})

test('regression refuses a checkout that does not match the pinned candidate', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  project.write(child, 'uncommitted change\n')
  const run = await runRegression(project.ctx, { cwd: project.repo, candidate, outputFile: join(project.root, 'dirty.out') })
  assert.equal(run.measurement.state, 'undetermined')
  assert.match(run.measurement.detail, /does not match its immutable candidate/)
})

test('a baseline that mutates a pinned child cannot be measured green', async () => {
  const project = await fixture()
  addCandidate(project)
  project.write('test/mutate.cjs', `
    const fs = require('node:fs'), crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    const digest = crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex')
    fs.writeFileSync('test/new-driver.py', 'modified by suite')
    console.log('TAP version 13')
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + digest)
    console.log('ok 1 - apparently passing')
    console.log('1..1')
  `)
  const candidate = project.commit('suite mutates pinned input')
  const config = structuredClone(project.ctx.config)
  config.project.regression.cmd = 'node test/mutate.cjs'
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const baseline = await measureBaseline(project.ctx, { commit: candidate })
  assert.equal(baseline.entry.state, 'undetermined')
  assert.match(baseline.entry.detail, /checkout changed during execution/)
})

test('explicitly disabled protection does not apply conditional transaction retirements', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  assert.equal((await syncMain(project.ctx, { source: candidate })).result, 'advanced')
  assert.equal((await migrationPolicy(project.ctx, candidate)).active.length, 1)
  assert.equal((await measureBaseline(project.ctx, { commit: candidate })).entry.state, 'pass')
  assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config))
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const result = await reconcileTestMigration(project.ctx, { baseline: project.head, disable: true, by: 'operator' })
    assert.equal(result.state, 'pass', result.detail)
  } finally {
    project.ctx.lock.release()
  }
  assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null, 'disabled mode cannot reuse an active-policy baseline')
  const policy = await migrationPolicy(project.ctx, candidate)
  assert.deepEqual(policy.files, [])
  assert.deepEqual(policy.descriptions, [])
  assert.deepEqual(policy.active, [])
  const baseline = await measureBaseline(project.ctx, { commit: candidate })
  assert.equal(baseline.entry.state, 'pass', baseline.entry.detail)
  assert.equal(baseline.entry.passed['old behavior'], 1)
  assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config))
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const result = await reconcileTestMigration(project.ctx, { baseline: project.head, by: 'operator' })
    assert.equal(result.state, 'pass', result.detail)
  } finally {
    project.ctx.lock.release()
  }
  assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null, 're-enabling cannot reuse the disabled-policy baseline')
  assert.equal((await migrationPolicy(project.ctx, candidate)).active.length, 1)
})

test('new retired TAP descriptions must be present in the prior suite', async () => {
  const project = await fixture()
  const badManifest = JSON.stringify({ ...JSON.parse(manifest), retiredTapDescription: 'never present in old suite' })
  project.write(manifestPath, badManifest)
  project.write(wrapper, wrapperText)
  project.write(child, childText)
  project.write(gd, gdText)
  const candidate = project.commit('try to retire an absent description')
  const config = structuredClone(project.ctx.config)
  config.project.regression.migration.approvedMigrations[0].sha256 = hash(badManifest)
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: project.head, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'fail')
  assert.match(proof.detail, /must appear in the prior full-suite TAP results/)
  const result = await syncMain(project.ctx, { source: candidate })
  assert.equal(result.result, 'failed')
  assert.equal(result.step, 'test-migration')
  assert.equal(project.state().integration, project.head)
})

test('retiring and re-enrolling a protected path invalidates same-commit baseline cache', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  assert.equal((await syncMain(project.ctx, { source: candidate })).result, 'advanced')
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  assert.equal((await measureBaseline(project.ctx, { commit: candidate })).entry.state, 'pass')
  assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config))
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const retired = await reconcileTestMigration(project.ctx, { baseline: project.head, retire: manifestPath, by: 'operator' })
    assert.equal(retired.state, 'pass', retired.detail)
    assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null)
    assert.equal((await measureBaseline(project.ctx, { commit: candidate })).entry.state, 'pass')
    assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config))
    const enrolled = await reconcileTestMigration(project.ctx, { baseline: project.head, enroll: manifestPath, by: 'operator' })
    assert.equal(enrolled.state, 'pass', enrolled.detail)
    assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null)
  } finally {
    project.ctx.lock.release()
  }
})

test('historical baseline cache survives unrelated tip changes while candidate caches do not', async () => {
  const project = await fixture()
  const first = project.state()
  const second = structuredClone(first)
  second.integration = 'a'.repeat(40)
  assert.equal(baselineKey(project.ctx.config, first), baselineKey(project.ctx.config, second))
  assert.notEqual(baselineKey(project.ctx.config, first, true), baselineKey(project.ctx.config, second, true))
})

test('approval schema requires explicit dependency list and a migration manifest path', async () => {
  const project = await fixture()
  const absent = structuredClone(project.ctx.config)
  delete absent.project.regression.migration.approvedMigrations[0].inputs
  assert.throws(() => validateConfig(absent), /explicit inputs array/)
  const wrongPath = structuredClone(project.ctx.config)
  wrongPath.project.regression.migration.approvedMigrations[0].path = 'test/not-a-manifest.json'
  assert.throws(() => validateConfig(wrongPath), /migration.json path/)
})

test('ordinary task gating integrates an approved migration without operator adoption', async () => {
  const project = await fixture()
  project.git('checkout', '-q', '-b', 'approved-contract')
  const contract = addCandidate(project)
  project.git('checkout', '-q', 'main')
  const task = project.task({
    id: 'MIGRATE',
    check: { cmd: 'true', timeoutSec: 20 },
    contract: { commit: contract, files: [manifestPath, wrapper, child, gd] },
  }, { status: 'running' })
  const contractBase = await buildContractBase(project.ctx, { task, base: project.head })
  assert.equal(contractBase.conflict, false)
  const dir = await project.workdir(contractBase.commit, (cwd) => writeFileSync(join(cwd, 'src/value.txt'), 'new\n'))
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase: contractBase.commit })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(gate.receipt.testMigration.regression.state, 'pass')
  assert.equal(project.state().integration, project.head, 'the live ref has not moved at the gate')
  assert.deepEqual((await migrationPolicy(project.ctx, project.head)).files, [])
  const record = newAttemptRecord({ n: 1, tier: 0, runner: 'local', base: project.head, contractBase: contractBase.commit, startedAt: task.lease.startedAt, ended: 'normal', claimedDone: true })
  const result = await integrateCandidate(project.ctx, { taskId: task.id, attempt: 1, candidate: gate.candidate, base: project.head, receipt: gate.receiptRel, record })
  assert.equal(result.result, 'accepted', result.detail)
  assert.equal(project.state().integration, gate.candidate)
  assert.equal(project.state().testMigrationProtection.transactions.length, 1)
  assert.equal((await migrationPolicy(project.ctx, gate.candidate)).active.length, 1)
})

test('worker and planner cannot approve retirement transactions by spoofing operator actor', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  assert.equal(ratchet(repo, ['init']).code, 0)
  assert.equal(ratchet(repo, ['config', 'set', 'project.regression.format', JSON.stringify('tap')]).code, 0)
  const baseline = repo.git('rev-parse', 'HEAD')
  const settings = { cmd: 'node test/discovery.cjs', timeoutSec: 20, baseline, retiredFiles: [],
    approvedMigrations: [{ path: manifestPath, sha256: hash(manifest), replacements: [{ path: wrapper, sha256: hash(wrapperText) }], inputs: [{ path: child, sha256: hash(childText) }] }] }
  for (const role of ['worker', 'planner']) {
    const result = ratchet(repo, ['config', 'set', 'project.regression.migration', JSON.stringify(settings), '--by', 'operator', '--json'], { env: { RATCHET_ROLE: role } })
    assert.equal(JSON.parse(result.stdout).error.code, 'E_PRECONDITION_PERSON')
  }
  assert.equal(repo.readState('config.json').project.regression.migration, null)
})

test('partial prior TAP output from a timed-out suite cannot authorize retirement', async () => {
  const project = await fixture()
  project.write('test/partial.cjs', `
    const crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    const digest = crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex')
    console.log('TAP version 13')
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + digest)
    console.log('ok 1 - old behavior')
    setTimeout(() => {}, 10000)
  `)
  const prior = project.commit('prior partial suite')
  await project.ctx.git.updateRef('refs/heads/ratchet/integration', prior, project.head)
  changeState(project.ctx, null, (state) => { state.integration = prior })
  const config = structuredClone(project.ctx.config)
  config.project.regression.cmd = 'node test/partial.cjs'
  config.project.regression.timeoutSec = 0.3
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const candidate = addCandidate(project)
  const measured = await measureBaseline(project.ctx, { commit: prior })
  assert.equal(measured.entry.state, 'undetermined')
  assert.equal(measured.entry.passed['old behavior'], 1, 'the partial output contains the tempting name')
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: prior, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'fail')
  assert.match(proof.detail, /prior full-suite TAP results/)
  assert.equal(project.state().integration, prior)
})

test('incomplete prior TAP exit cannot authorize retirement even when every name appears', async () => {
  const project = await fixture()
  project.write('test/partial.cjs', `
    const crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    console.log('TAP version 13')
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex'))
    console.log('ok 1 - old behavior')
    console.log('ok 2 - second old behavior')
    process.exitCode = 1
  `)
  const prior = project.commit('early exiting old suite')
  await project.ctx.git.updateRef('refs/heads/ratchet/integration', prior, project.head)
  changeState(project.ctx, null, (state) => { state.integration = prior })
  const alteredManifest = JSON.stringify({ ...JSON.parse(manifest), retiredTapDescriptions: ['old behavior', 'second old behavior'], retiredTapDescription: undefined })
  project.write(manifestPath, alteredManifest)
  project.write(wrapper, wrapperText)
  project.write(child, childText)
  project.write(gd, gdText)
  const candidate = project.commit('candidate attempting retirement')
  const config = structuredClone(project.ctx.config)
  config.project.regression.cmd = 'node test/partial.cjs'
  config.project.regression.migration.approvedMigrations[0].sha256 = hash(alteredManifest)
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const measured = await measureBaseline(project.ctx, { commit: prior })
  assert.equal(measured.entry.state, 'undetermined')
  assert.equal(measured.entry.passed['old behavior'], 1)
  assert.equal(measured.entry.passed['second old behavior'], 1)
  assert.equal(measured.entry.tapPlanComplete, false)
  assert.equal(cachedBaseline(project.state(), prior, project.ctx.config), null)
  const proof = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: prior, paths: [manifestPath], verifyRegression: true })
  assert.equal(proof.state, 'fail')
  assert.match(proof.detail, /prior full-suite TAP results/)
  assert.equal(project.state().integration, prior)
})

test('complete TAP proof requires a final outer plan with every numbered result', () => {
  assert.equal(completeTapPlan('TAP version 13\n    1..1\n    ok 1 - child\nok 1 - parent\n1..1\n# done\n'), true)
  assert.equal(completeTapPlan('TAP version 13\n1..1\nok 1 - early plan\n'), true)
  for (const value of [
    'ok 1 - first\n',
    'ok 1 - first\n1..2\n',
    'ok 2 - wrong number\n1..1\n',
    'ok 1 - first\n1..1\nok 2 - too late\n',
    'ok 1 - first\n1..1\n1..1\n',
    'ok 1 - first\n1..1\nBail out! early stop\n',
    '    Bail out! nested stop\nok 1 - first\n1..1\n',
  ]) assert.equal(completeTapPlan(value), false, value)
})

test('a newly cached incomplete baseline is remeasured and recovers without a commit change', async () => {
  const project = await fixture()
  const flag = join(project.root, 'runner-recovered')
  project.write('test/conditional.cjs', `
    if (!require('node:fs').existsSync(${JSON.stringify(flag)})) {
      const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
      const digest = require('node:crypto').createHash('sha256').update(JSON.stringify(registry)).digest('hex')
      console.log('TAP version 13')
      console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + digest)
      console.log('ok 1 - old behavior')
      process.exit(1)
    }
  ` + runner)
  const prior = project.commit('transient runner')
  await project.ctx.git.updateRef('refs/heads/ratchet/integration', prior, project.head)
  changeState(project.ctx, null, (state) => { state.integration = prior })
  const config = structuredClone(project.ctx.config)
  config.project.regression.cmd = 'node test/conditional.cjs'
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const candidate = addCandidate(project)
  const failed = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: prior, paths: [manifestPath], verifyRegression: true })
  assert.equal(failed.state, 'fail')
  assert.equal(project.state().baselines[prior].tapPlanComplete, false)
  assert.equal(cachedBaseline(project.state(), prior, project.ctx.config), null)
  writeFileSync(flag, 'recovered')
  const retry = await validateTestMigrations(project.ctx, { cwd: project.repo, candidate, base: prior, paths: [manifestPath], verifyRegression: true })
  assert.equal(retry.state, 'pass', retry.detail)
  assert.equal(project.state().baselines[prior].tapPlanComplete, true)
})

test('a fresh zero-exit baseline with no completed TAP plan is undetermined', async () => {
  const project = await fixture()
  addCandidate(project)
  project.write('test/no-plan.cjs', `
    const crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    console.log('TAP version 13')
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex'))
    console.log('ok 1 - only the first test')
  `)
  const candidate = project.commit('early zero-exit suite')
  const config = structuredClone(project.ctx.config)
  config.project.regression.cmd = 'node test/no-plan.cjs'
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config, env: project.ctx.env, log: () => {} })
  const measured = await measureBaseline(project.ctx, { commit: candidate, allowProposed: true })
  assert.equal(measured.entry.exitCode, 0)
  assert.equal(measured.entry.state, 'undetermined')
  assert.equal(measured.entry.tapPlanComplete, false)
  assert.equal(cachedBaseline(project.state(), candidate, project.ctx.config), null)
})

test('approval identity survives equivalent JSON key and dependency ordering', async () => {
  const project = await fixture()
  const candidate = addCandidate(project)
  assert.equal((await syncMain(project.ctx, { source: candidate })).result, 'advanced')
  const next = structuredClone(project.ctx.config)
  const oldApproval = next.project.regression.migration.approvedMigrations[0]
  next.project.regression.migration.approvedMigrations[0] = {
    inputs: oldApproval.inputs.toReversed().map((entry) => ({ sha256: entry.sha256, path: entry.path })),
    replacements: oldApproval.replacements.map((entry) => ({ sha256: entry.sha256, path: entry.path })),
    sha256: oldApproval.sha256,
    path: oldApproval.path,
  }
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  const policy = await migrationPolicy(project.ctx, candidate)
  assert.equal(policy.active.length, 1)
  assert.equal(policy.active[0].previouslyAccepted, true)
  assert.deepEqual(policy.files, [{ path: old, sha256: hash(oldText) }])
})

test('disabled protection can cache a legacy TAP baseline without an outer plan', async () => {
  const project = await fixture()
  project.write('test/no-plan.cjs', `
    const crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex'))
    console.log('ok 1 - old behavior')
  `)
  const candidate = addCandidate(project)
  assert.equal((await syncMain(project.ctx, { source: candidate })).result, 'advanced')
  project.ctx.integrity.writeJson(project.ctx.paths.config(), project.ctx.config)
  assert.equal((await acquireLock(project.ctx)).acquired, true)
  try {
    const disabled = await reconcileTestMigration(project.ctx, { baseline: project.head, disable: true, by: 'operator' })
    assert.equal(disabled.state, 'pass', disabled.detail)
  } finally {
    project.ctx.lock.release()
  }
  const next = structuredClone(project.ctx.config)
  next.project.regression.cmd = 'node test/no-plan.cjs'
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  const measured = await measureBaseline(project.ctx, { commit: candidate })
  assert.equal(measured.entry.state, 'pass')
  assert.equal(measured.entry.tapPlanComplete, false)
  assert.ok(cachedBaseline(project.state(), candidate, project.ctx.config), 'disabled mode retains the legacy baseline behavior')
})

test('a zero-exit baseline with a TAP bailout cannot be green', async () => {
  const project = await fixture()
  addCandidate(project)
  project.write('test/bail.cjs', `
    const crypto = require('node:crypto')
    const registry = JSON.parse(process.env.RATCHET_MIGRATION_RETIRED_FILES)
    console.log('TAP version 13')
    console.log('# RATCHET_MIGRATION_REGISTRY_SHA256 ' + crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex'))
    console.log('ok 1 - incomplete result')
    console.log('1..1')
    console.log('    Bail out! nested failure')
  `)
  const candidate = project.commit('bailout suite')
  const next = structuredClone(project.ctx.config)
  next.project.regression.cmd = 'node test/bail.cjs'
  project.ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: next, env: project.ctx.env, log: () => {} })
  const measured = await measureBaseline(project.ctx, { commit: candidate, allowProposed: true })
  assert.equal(measured.entry.exitCode, 0)
  assert.equal(measured.entry.state, 'undetermined')
  assert.equal(measured.entry.tapPlanComplete, false)
})
