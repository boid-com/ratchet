import { migrationPolicy } from './migration-policy.mjs'
/** Validate a declared regression-test migration against the runner's own discovery. */
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { parseJson, readFileLimited, sha256 } from './fsx.mjs'
import { ensureBaseline, runStep, runRegression, suiteEnv } from './regression.mjs'
import { runArgv } from './exec.mjs'
import { assertSealed } from './escalations.mjs'
import { isRatchetError } from './errors.mjs'
import { repoPathProblem } from './ledger.mjs'
import { validateConfig } from './config.mjs'
import { loadState } from './state.mjs'

const LIMIT = 4 * 1024 * 1024
const COMMIT_ID = /^[a-f0-9]{40}([a-f0-9]{24})?$/

// The caller may be validating the integration tip itself. Check each distinct edge once.
async function coversBoth(ctx, ancestor, base, candidate) {
  if (base !== null && base !== undefined && base !== candidate && !(await ctx.git.isAncestor(ancestor, base))) return false
  return ctx.git.isAncestor(ancestor, candidate)
}

function inCheckout(cwd, path) {
  if (repoPathProblem(path) !== null) throw new Error(`invalid repository path: ${path}`)
  const root = realpathSync(cwd)
  const full = join(root, path)
  const actual = realpathSync(full)
  const rel = relative(root, actual)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || lstatSync(full).isSymbolicLink()) throw new Error(`path leaves checkout: ${path}`)
  return full
}

function bytes(cwd, path) {
  const file = inCheckout(cwd, path)
  const read = readFileLimited(file, LIMIT)
  if (read === null) throw new Error(`migration file is missing: ${path}`)
  if (read.truncated) throw new Error(`file exceeds migration limit: ${path}`)
  return read.data
}

function stringList(value, name) {
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string' || !v.trim())) throw new Error(`${name} must be a non-empty string array`)
  if (new Set(value).size !== value.length) throw new Error(`${name} contains duplicates`)
  return value
}

/** Validate the immutable activation baseline without consulting a checkout. */
export async function migrationBaselineProblem(ctx, { baseline, base, candidate }) {
  if (typeof baseline !== 'string' || !COMMIT_ID.test(baseline)) return 'migration baseline must be a full immutable commit SHA'
  const commit = await ctx.git.resolveCommit(baseline)
  if (commit !== baseline || !(await coversBoth(ctx, baseline, base, candidate))) {
    return 'migration baseline is missing or is not an ancestor of the integration and candidate commits'
  }
  return null
}

/** Changed declarations plus task contract declarations that still exist in the candidate. */
export async function migrationCandidatePaths(ctx, { base = null, candidate, contractPaths = [] }) {
  const protection = loadState(ctx).testMigrationProtection
  if (protection?.enabled === false) return []
  if (ctx.config.project.regression.migration == null && !protection?.enabled) return []
  const changes = base ? await ctx.git.diffTree(base, candidate) : []
  const paths = [...new Set([...contractPaths, ...changes.map((change) => change.path)])]
  const baseline = ctx.config.project.regression.migration?.baseline
  if (typeof baseline !== 'string' || !COMMIT_ID.test(baseline)) return paths
  // Prior attempt bases can predate activation. Only the current candidate must descend from it here.
  if (await migrationBaselineProblem(ctx, { baseline, base: candidate, candidate })) return paths
  const protectedPaths = new Set(protection?.paths ?? [])
  const relevant = []
  for (const path of paths) {
    if (!path.endsWith('.migration.json') || protectedPaths.has(path)) {
      relevant.push(path)
      continue
    }
    const [atBaseline, atCandidate] = await Promise.all([
      ctx.git.readFile(baseline, path, { maxBytes: LIMIT }),
      ctx.git.readFile(candidate, path, { maxBytes: LIMIT }),
    ])
    if (!atBaseline || !atCandidate || atBaseline.sha !== atCandidate.sha || atBaseline.mode !== atCandidate.mode) relevant.push(path)
  }
  return relevant
}

/** Validate the very bytes that identify this configuration. Do not reopen it between checks. */
function configFingerprint(ctx) {
  const path = ctx.paths.config()
  const read = readFileLimited(path, LIMIT)
  if (read === null) return null
  if (read.truncated) throw new Error('project configuration exceeds migration limit')
  const current = validateConfig(parseJson(read.data.toString('utf8'), path), { source: path })
  if (JSON.stringify(current.project.regression) !== JSON.stringify(ctx.config.project.regression)) throw new Error('regression configuration changed since the context was loaded')
  return sha256(read.data)
}

/** Retired declarations stay retired unless a candidate actually introduces them again. */
async function selectDeclarations(ctx, { anchor, base, candidate, protection, paths, enrollOverride, retiredOverride }) {
  const baseChanges = await ctx.git.diffTree(anchor, base ?? candidate)
  const candidateChanges = base === null || base === candidate ? baseChanges : await ctx.git.diffTree(anchor, candidate)
  const changed = new Set()
  for (const entry of [...baseChanges, ...candidateChanges]) {
    changed.add(entry.path)
    if (entry.oldPath) changed.add(entry.oldPath)
  }
  const retired = new Set([...(protection?.retiredPaths ?? []).filter((path) => !enrollOverride.includes(path)), ...retiredOverride])
  const directChanges = new Set()
  if (retired.size > 0 && base !== null && base !== candidate) {
    for (const entry of await ctx.git.diffTree(base, candidate)) {
      if (entry.status === 'D') continue
      directChanges.add(entry.path)
      if (entry.oldPath) directChanges.add(entry.oldPath)
    }
  }
  const reintroduced = new Set()
  for (const path of retired) {
    if (!directChanges.has(path) || retiredOverride.includes(path)) continue
    const file = await ctx.git.readFile(candidate, path, { maxBytes: LIMIT })
    if (file && file.type === 'blob' && file.mode !== '120000' && !file.truncated) {
      const value = JSON.parse(file.data.toString('utf8'))
      if (value && Object.hasOwn(value, 'removeFromActiveDiscovery')) reintroduced.add(path)
    }
  }
  const activated = new Set((protection?.paths ?? []).filter((path) => !retiredOverride.includes(path)))
  for (const path of changed) {
    if (!path.endsWith('.migration.json')) continue
    if (retired.has(path) && !reintroduced.has(path)) continue
    const prior = await ctx.git.readFile(base ?? candidate, path, { maxBytes: LIMIT })
    if (prior && prior.type === 'blob' && prior.mode !== '120000' && !prior.truncated) {
      const parsed = JSON.parse(prior.data.toString('utf8'))
      if (parsed && Object.hasOwn(parsed, 'removeFromActiveDiscovery')) activated.add(path)
    }
  }
  const selected = [...new Set([...paths, ...changed, ...activated])].filter((p) => p.endsWith('.migration.json') && (!retired.has(p) || reintroduced.has(p))).sort()
  return { selected, activated }
}

/** Check every active manifest, replacement and pinned input against the candidate's Git blobs. */
async function readDeclarations(ctx, { cwd, candidate, policy, selected, activated, checkEmpty }) {
  const manifests = []
  const checked = new Map()
  const registered = new Set(policy.descriptions)
  const candidateBytes = async (path, optional = false) => {
    const treeFile = await ctx.git.readFile(candidate, path, { maxBytes: LIMIT })
    if (optional && treeFile === null) return null
    if (treeFile === null || treeFile.type !== 'blob' || treeFile.mode === '120000' || treeFile.truncated) throw new Error('candidate does not contain a bounded regular file: ' + path)
    const disk = bytes(cwd, path)
    if (!disk.equals(treeFile.data)) throw new Error('checkout differs from candidate: ' + path)
    checked.set(path, disk)
    return disk
  }
  for (const path of selected) {
    const raw = await candidateBytes(path, !activated.has(path))
    if (raw === null) continue
    const value = JSON.parse(raw.toString('utf8'))
    if (!Object.hasOwn(value, 'removeFromActiveDiscovery')) {
      if (activated.has(path)) throw new Error('active migration declaration was removed: ' + path)
      continue
    }
    const removed = stringList(value.removeFromActiveDiscovery, `${path}: removeFromActiveDiscovery`)
    const replacements = stringList(value.replacementWrappers ?? (value.replacementWrapper ? [value.replacementWrapper] : null), `${path}: replacementWrappers`)
    const descriptions = stringList(value.retiredTapDescriptions ?? (value.retiredTapDescription ? [value.retiredTapDescription] : null), `${path}: retiredTapDescriptions`)
    if (!Array.isArray(value.legacyFilesRetainedUnchanged)) throw new Error(`${path}: legacyFilesRetainedUnchanged must be an array`)
    const legacy = new Map(value.legacyFilesRetainedUnchanged.map((entry) => [entry.path, entry.sha256]))
    for (const old of removed) {
      const expected = legacy.get(old)
      if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`${path}: ${old} needs a pinned SHA-256`)
      const actual = sha256(await candidateBytes(old))
      if (actual !== expected) throw new Error(`${path}: ${old} does not match its pinned SHA-256`)
    }
    for (const replacement of replacements) await candidateBytes(replacement)
    for (const description of descriptions) {
      if (!registered.has(description)) throw new Error(`${path}: retired TAP description is not registered: ${description}`)
    }
    manifests.push({ path, sha256: sha256(raw), removed, replacements, descriptions })
  }
  if (manifests.length === 0 && !checkEmpty) return null
  for (const approval of policy.active) {
    for (const input of approval.inputs) await candidateBytes(input.path)
  }
  return { manifests, checked }
}

/** Count discoveries rather than trusting membership. Duplicate registration fails the gate. */
function verifyDiscovery(raw, policy, manifests) {
  const discovery = JSON.parse(raw.toString('utf8'))
  if (!discovery || !Array.isArray(discovery.files) || discovery.files.some((v) => typeof v !== 'string' || repoPathProblem(v) !== null)) throw new Error('regression discovery must return JSON with a files array of repository paths')
  if (policy.registryConfigured) {
    const expectedRegistry = sha256(JSON.stringify(policy.files))
    if (discovery.registrySha256 !== expectedRegistry) throw new Error('discovery runner did not attest the sealed migration registry')
  }
  const counts = new Map()
  for (const path of discovery.files) counts.set(path, (counts.get(path) ?? 0) + 1)
  const count = (path) => counts.get(path) ?? 0
  for (const migration of manifests) {
    for (const path of migration.removed) if (count(path) !== 0) throw new Error(`${migration.path}: retired test ${path} is still discovered`)
    for (const path of migration.replacements) if (count(path) !== 1) throw new Error(`${migration.path}: replacement ${path} must be discovered exactly once (found ${count(path)})`)
  }
}

/** A retirement needs complete TAP evidence from the prior suite, even if the replacement passes. */
async function confirmRetirements(ctx, { base, candidate, policy, signal }) {
  const priorCommit = base ?? candidate
  const priorPolicy = await migrationPolicy(ctx, priorCommit)
  const priorDescriptions = new Set(priorPolicy.descriptions)
  const newDescriptions = policy.descriptions.filter((description) => !priorDescriptions.has(description))
  if (newDescriptions.length) {
    const prior = await ensureBaseline(ctx, { commit: priorCommit, signal })
    if (prior.aborted) return false
    if (!prior.configured || !prior.entry || prior.entry.format !== 'tap' || prior.entry.tapPlanComplete !== true
        || !['pass', 'fail'].includes(prior.entry.state) || !['pass', 'fail'].includes(prior.entry.run)
        || !Number.isInteger(prior.entry.exitCode) || !prior.entry.passed || !prior.entry.failed
        || newDescriptions.some((description) => !Object.hasOwn(prior.entry.passed, description) && !Object.hasOwn(prior.entry.failed, description))) {
      throw new Error('approved retired descriptions must appear in the prior full-suite TAP results')
    }
  }
  return true
}

/**
 * `paths` are changed/contract files on this exact checkout, not a scan of historical migrations.
 * Discovery is an opt-in trusted project command returning JSON {files: [repo-relative paths]}.
 * It must use the same configuration as the full regression runner. Undeclared removal or renaming
 * of a discovered test is outside this declaration-based gate.
 */
export async function validateTestMigrations(ctx, { cwd, candidate, base = null, paths, signal = null, verifyRegression = false, reconcile = false, forceRegression = false, retiredOverride = [], enrollOverride = [], allowEmpty = false }) {
  const settings = ctx.config.project.regression.migration
  const protection = loadState(ctx).testMigrationProtection ?? null
  if (protection?.enabled === false && !reconcile) return { state: 'skipped', candidate }
  if (settings === null || settings === undefined) {
    return protection === null || protection.enabled === false
      ? { state: 'skipped', candidate }
      : { state: 'fail', candidate, detail: 'test migration protection is active but its configuration is disabled; reconcile it explicitly' }
  }
  try {
    const policy = await migrationPolicy(ctx, candidate, { enrollOverride, allowDisabled: reconcile, allowProposed: true })
    const baseline = settings.baseline
    const baselineProblem = await migrationBaselineProblem(ctx, { baseline, base, candidate })
    if (baselineProblem) throw new Error(baselineProblem)
    if (!reconcile && protection?.baseline && protection.baseline !== baseline) throw new Error('migration baseline changed without explicit reconciliation')
    const anchor = protection?.anchor ?? baseline
    if (anchor !== baseline && !(await coversBoth(ctx, anchor, base, candidate))) throw new Error('migration activation anchor is not an ancestor of the integration and candidate commits')
    const { selected, activated } = await selectDeclarations(ctx, {
      anchor, base, candidate, protection, paths, enrollOverride, retiredOverride,
    })
    const declarations = await readDeclarations(ctx, { cwd, candidate, policy, selected, activated, checkEmpty: forceRegression || allowEmpty })
    if (!declarations) return { state: 'skipped', candidate }
    const { manifests, checked } = declarations
    const configSha256 = configFingerprint(ctx)
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-migration-'))
    try {
      const output = join(dir, 'discovery.json')
      const result = await runStep(ctx, { cmd: settings.cmd, timeoutSec: settings.timeoutSec, cwd, outputFile: output, env: { ...suiteEnv(ctx.config), RATCHET_MIGRATION_RETIRED_FILES: policy.registryConfigured ? JSON.stringify(policy.files) : null }, signal })
      assertSealed(ctx, 'regression test discovery ran')
      if (result.state !== 'pass' || result.truncated) return { state: result.aborted ? 'aborted' : 'fail', candidate, detail: `regression discovery did not complete successfully: ${result.detail ?? result.state}` }
      if (configFingerprint(ctx) !== configSha256) throw new Error('project configuration changed during discovery')
      const read = readFileLimited(output, LIMIT)
      if (read === null || read.truncated) throw new Error('regression discovery output is missing or exceeds migration limit')
      const raw = read.data
      for (const [path, before] of checked) {
        if (!bytes(cwd, path).equals(before)) throw new Error('discovery changed a migration file: ' + path)
      }
      verifyDiscovery(raw, policy, manifests)
      const discoverySha256 = sha256(raw)
      const changedNow = base === null ? [] : await ctx.git.diffTree(base, candidate)
      const relevantPaths = new Set([...manifests.flatMap((migration) => [migration.path, ...migration.removed, ...migration.replacements]), ...policy.active.flatMap((approval) => approval.inputs.map((entry) => entry.path))])
      const migrationChanged = protection === null || protection.discoverySha256 !== discoverySha256 || (policy.active.length > 0 && protection.policySha256 !== policy.policySha256)
        || changedNow.some((entry) => relevantPaths.has(entry.path) || (entry.oldPath && relevantPaths.has(entry.oldPath)))
      if (!(await confirmRetirements(ctx, { base, candidate, policy, signal }))) {
        return { state: 'aborted', candidate, detail: 'baseline regression was interrupted' }
      }
      let regression = null
      if (verifyRegression && (migrationChanged || forceRegression)) {
        const candidateTree = await ctx.git.treeOf(candidate)
        const cleanCandidate = async () => {
          const head = await runArgv({ argv: ['git', 'rev-parse', 'HEAD^{tree}'], cwd, timeoutSec: 10, env: ctx.env, signal })
          const diff = await runArgv({ argv: ['git', 'diff', '--quiet', 'HEAD', '--'], cwd, timeoutSec: 10, env: ctx.env, signal })
          return head.state === 'pass' && head.stdout.trim() === candidateTree && diff.state === 'pass'
        }
        if (!(await cleanCandidate())) throw new Error('migration checkout differs from the candidate before regression')
        const suite = await runRegression(ctx, { cwd, candidate, enrollOverride, allowDisabled: reconcile, allowProposed: true, outputFile: join(dir, 'regression.out'), signal })
        assertSealed(ctx, 'regression test migration suite ran')
        if (suite.result.aborted) return { state: 'aborted', candidate, detail: 'regression test migration suite was interrupted' }
        if (!suite.configured || suite.result.state !== 'pass' || suite.result.exitCode !== 0
            || suite.result.truncated || suite.measurement?.state !== 'pass'
            || Object.values(suite.measurement?.failed ?? {}).some((count) => count > 0)) {
          return { state: 'fail', candidate, detail: `test migration: full regression did not pass cleanly: ${suite.measurement?.detail || suite.result.detail || suite.result.state}` }
        }
        if (!(await cleanCandidate())) throw new Error('migration checkout differs from the candidate after regression')
        const again = await validateTestMigrations(ctx, { cwd, candidate, base, paths, signal, reconcile, retiredOverride, enrollOverride, allowEmpty: forceRegression && manifests.length === 0 })
        if (again.state !== 'pass') return again
        if (again.configSha256 !== configSha256 || again.discoverySha256 !== discoverySha256 || again.policySha256 !== policy.policySha256) {
          return { state: 'fail', candidate, detail: 'test migration discovery changed during full regression' }
        }
        if (!(await cleanCandidate())) throw new Error('migration checkout differs from the candidate after discovery recheck')
        regression = { state: 'pass', exitCode: suite.result.exitCode, outputSha256: suite.result.outputSha256 }
      }
      return { state: 'pass', candidate, baseline, anchor, configSha256, discoverySha256, policySha256: policy.policySha256, transactions: policy.active.filter((entry) => !entry.previouslyAccepted).map((entry) => ({ path: entry.path, approvalSha256: entry.approvalSha256, commit: candidate })), manifests, requiredRegression: migrationChanged, ...(regression ? { regression } : {}) }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } catch (error) {
    if (isRatchetError(error, 'E_INTEGRITY_VIOLATION') || isRatchetError(error, 'E_GIT') || isRatchetError(error, 'E_GATE_INPUTS')) throw error
    if (signal?.aborted) return { state: 'aborted', candidate, detail: 'test migration validation was interrupted' }
    return { state: 'fail', candidate, detail: `test migration: ${error.message}` }
  }
}
