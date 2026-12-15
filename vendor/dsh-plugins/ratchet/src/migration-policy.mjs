/**
 * Candidate-scoped retirement policy. Every activating manifest and replacement is pinned in
 * sealed operator configuration. The same commit always selects the same policy.
 */
import { createHash } from 'node:crypto'
import { repoPathProblem } from './ledger.mjs'
import { loadState } from './state.mjs'

const LIMIT = 4 * 1024 * 1024
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const list = (value) => Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'string' && x !== '')

function approvalDigest(approval) {
  const sorted = (values) => values.map(({ path, sha256 }) => ({ path, sha256 })).sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1
    if (a.sha256 !== b.sha256) return a.sha256 < b.sha256 ? -1 : 1
    return 0
  })
  return digest(JSON.stringify({ path: approval.path, sha256: approval.sha256, replacements: sorted(approval.replacements), inputs: sorted(approval.inputs) }))
}

export async function migrationPolicy(ctx, candidate, { enrollOverride = [], allowDisabled = false, allowProposed = false } = {}) {
  const regression = ctx.config.project.regression
  const settings = regression.migration
  const files = [...(settings?.retiredFiles ?? [])]
  const descriptions = [...(regression.retired ?? [])]
  const active = []
  const state = loadState(ctx)
  const tip = state.integration
  const approvalsEnabled = state.testMigrationProtection?.enabled !== false || allowDisabled
  const accepted = state.testMigrationProtection?.transactions ?? []
  let changed = null
  for (const approval of approvalsEnabled ? (settings?.approvedMigrations ?? []) : []) {
    const manifest = await ctx.git.readFile(candidate, approval.path, { maxBytes: LIMIT })
    if (!manifest || manifest.type !== 'blob' || manifest.mode === '120000' || manifest.truncated || digest(manifest.data) !== approval.sha256) continue
    const approvalSha256 = approvalDigest(approval)
    let previouslyAccepted = false
    for (const entry of accepted) {
      if (entry.approvalSha256 === approvalSha256 && await ctx.git.isAncestor(entry.commit, candidate)) {
        previouslyAccepted = true
        break
      }
    }
    let authorized = previouslyAccepted
    if (!authorized && enrollOverride.includes(approval.path)) authorized = true
    if (!authorized && allowProposed && candidate !== tip && tip !== null && !(await ctx.git.isAncestor(candidate, tip))) {
      if (changed === null) changed = new Set((await ctx.git.diffTree(tip, candidate)).filter((entry) => entry.status !== 'D').map((entry) => entry.path))
      const alreadyProtected = state.testMigrationProtection?.paths?.includes(approval.path) === true
      authorized = changed.has(approval.path) || (alreadyProtected && [...approval.replacements, ...approval.inputs].some((entry) => changed.has(entry.path)))
    }
    if (!authorized) continue
    let ready = true
    const pinned = [...approval.replacements, ...approval.inputs]
    if (new Set(pinned.map((entry) => entry.path)).size !== pinned.length) throw new Error('approved migration contains duplicate replacement inputs: ' + approval.path)
    for (const replacement of pinned) {
      const entry = await ctx.git.readFile(candidate, replacement.path, { maxBytes: LIMIT })
      if (!entry || entry.type !== 'blob' || entry.mode === '120000' || entry.truncated || digest(entry.data) !== replacement.sha256) { ready = false; break }
    }
    if (!ready) continue
    if (active.some((entry) => entry.path === approval.path)) throw new Error('multiple migration approvals match one candidate: ' + approval.path)
    const value = JSON.parse(manifest.data.toString('utf8'))
    const removed = value.removeFromActiveDiscovery
    const wrappers = value.replacementWrappers ?? (value.replacementWrapper ? [value.replacementWrapper] : null)
    const tap = value.retiredTapDescriptions ?? (value.retiredTapDescription ? [value.retiredTapDescription] : null)
    if (!list(removed) || !list(wrappers) || !list(tap) || !Array.isArray(value.legacyFilesRetainedUnchanged)) throw new Error('approved migration has an invalid retirement declaration: ' + approval.path)
    if (new Set(removed).size !== removed.length || new Set(wrappers).size !== wrappers.length || new Set(tap).size !== tap.length) throw new Error('approved migration has duplicate retirement entries: ' + approval.path)
    const approvedWrappers = approval.replacements.map((entry) => entry.path).sort()
    if (JSON.stringify([...wrappers].sort()) !== JSON.stringify(approvedWrappers)) throw new Error('approved migration replacement paths do not match: ' + approval.path)
    for (const path of removed) {
      if (repoPathProblem(path) !== null) throw new Error('approved migration has an invalid retired path: ' + path)
      const prior = value.legacyFilesRetainedUnchanged.filter((entry) => entry?.path === path)
      if (prior.length !== 1 || !/^[a-f0-9]{64}$/.test(prior[0].sha256 ?? '')) throw new Error('approved migration needs one pinned retired file: ' + path)
      const blob = await ctx.git.readFile(candidate, path, { maxBytes: LIMIT })
      if (!blob || blob.type !== 'blob' || blob.mode === '120000' || blob.truncated || digest(blob.data) !== prior[0].sha256) throw new Error('approved migration retired file does not match: ' + path)
      const existing = files.find((entry) => entry.path === path)
      if (existing && existing.sha256 !== prior[0].sha256) throw new Error('approved migration conflicts with an existing retirement: ' + path)
      if (!existing) files.push({ path, sha256: prior[0].sha256 })
    }
    for (const description of tap) if (!descriptions.includes(description)) descriptions.push(description)
    active.push({ path: approval.path, sha256: approval.sha256, approvalSha256, inputs: pinned, previouslyAccepted })
  }
  return { files, descriptions, active, policySha256: digest(JSON.stringify({ files, descriptions, active: active.map(({ previouslyAccepted, ...entry }) => entry) })), registryConfigured: Array.isArray(settings?.retiredFiles) || (approvalsEnabled && (settings?.approvedMigrations?.length ?? 0) > 0) }
}
