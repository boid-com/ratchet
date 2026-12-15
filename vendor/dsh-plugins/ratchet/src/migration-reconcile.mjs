/** Explicit reconciliation of the sealed migration baseline while the integration lock is held. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { assertRefs } from './integrate.mjs'
import { runSetup } from './gate.mjs'
import { validateTestMigrations } from './test-migration.mjs'
import { loadState, updateState } from './state.mjs'

export async function reconcileTestMigration(ctx, { baseline, disable = false, retire = null, enroll = null, by, signal = null }) {
  if (!ctx.lock) return { state: 'fail', detail: 'migration reconciliation requires the supervisor lock' }
  const state = loadState(ctx)
  const saved = state.testMigrationProtection ?? null
  const settings = ctx.config.project.regression.migration
  if (!settings || settings.baseline !== baseline) {
    return { state: 'fail', detail: 'configure migration discovery with the requested baseline before reconciliation' }
  }
  if (!saved && !enroll) return { state: 'fail', detail: 'select a historical migration with --enroll to activate it' }
  if (retire !== null && enroll !== null) return { state: 'fail', detail: 'retire and enroll one declaration at a time' }
  const previous = saved ?? { enabled: true, baseline, anchor: baseline, paths: [], retiredPaths: [] }
  if (!Array.isArray(previous.paths)) return { state: 'fail', detail: 'the activated migration record is invalid' }
  if (retire !== null && !previous.paths.includes(retire)) return { state: 'fail', detail: 'the retired path is not an activated migration' }
  await assertRefs(ctx, { state })
  const tip = state.integration
  const currentFile = retire === null ? null : await ctx.git.readFile(tip, retire)
  if (retire !== null && currentFile === null && previous.enabled) return { state: 'fail', detail: 'an enabled migration must be verified before its declaration is retired' }
  const retiredOverride = retire !== null && currentFile === null ? [retire] : []
  const dir = ctx.paths.scratch({ purpose: 'migration-reconcile' })
  const proof = await ctx.git.withScratch({ commit: tip, dir }, async (cwd) => {
    const setup = await runSetup(ctx, { cwd, signal })
    if (setup.state !== 'skipped' && setup.state !== 'pass') return { state: setup.aborted ? 'aborted' : 'fail', detail: 'migration reconciliation setup failed: ' + setup.detail }
    return validateTestMigrations(ctx, { cwd, candidate: tip, base: tip, paths: [...previous.paths, ...(enroll ? [enroll] : [])], signal, verifyRegression: true, reconcile: true, forceRegression: true, retiredOverride, enrollOverride: enroll ? [enroll] : [] })
  })
  if (proof.state !== 'pass' || proof.regression?.state !== 'pass') return proof
  if (enroll && !proof.manifests.some((manifest) => manifest.path === enroll)) return { state: 'fail', detail: 'the enrolled path is not a migration declaration' }
  await assertRefs(ctx)
  const next = {
    enabled: !disable,
    baseline,
    anchor: previous.anchor,
    paths: [...new Set([...previous.paths, ...proof.manifests.map((manifest) => manifest.path)])].filter((path) => path !== retire).sort(),
    retiredPaths: [...new Set([...(previous.retiredPaths ?? []).filter((path) => path !== enroll), ...(retire === null ? [] : [retire])])].sort(),
    discoverySha256: proof.discoverySha256,
    policySha256: proof.policySha256,
    transactions: [...(previous.transactions ?? []), ...(proof.transactions ?? [])],
  }
  // Record the requested transition first, so an interruption after the state write retains the actor and intent.
  ctx.journal.append('test-migration.reconcile-requested', { by, from: saved?.baseline ?? null, to: baseline, disabled: disable, retired: retire, enrolled: enroll, commit: tip })
  // Config updates use the same integrity lock as updateState, so check inside this transaction.
  updateState(ctx, (current) => {
    ctx.lock.confirm()
    const config = readFileSync(ctx.paths.config())
    const hash = createHash('sha256').update(config).digest('hex')
    if (hash !== proof.configSha256 || current.integration !== tip
        || JSON.stringify(current.testMigrationProtection ?? null) !== JSON.stringify(saved)) {
      throw new Error('migration configuration or integration changed during reconciliation')
    }
    current.testMigrationProtection = next
    current.testMigrationReconciliation = { by, at: ctx.clock.iso(), from: saved?.baseline ?? null, to: baseline, disabled: disable, retired: retire, enrolled: enroll, commit: tip }
  })
  ctx.journal.append('test-migration.reconciled', { by, from: saved?.baseline ?? null, to: baseline, disabled: disable, retired: retire, enrolled: enroll, commit: tip, discoverySha256: proof.discoverySha256 })
  return { state: 'pass', from: saved?.baseline ?? null, to: baseline, disabled: disable, retired: retire, enrolled: enroll, commit: tip, proof }
}
