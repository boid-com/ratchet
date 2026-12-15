import { sha256 } from './fsx.mjs'
import { compareDependencies, sourceDependencies } from './source-dependencies.mjs'

const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SOURCE_BYTES = 16 * 1024 * 1024
const MAX_CHANGED_PATHS = 20
const MAX_PATH_CHARS = 240

function boundedPaths(paths) {
  return paths.slice(0, MAX_CHANGED_PATHS).map((path) =>
    path.length <= MAX_PATH_CHARS ? path : path.slice(0, MAX_PATH_CHARS) + '…')
}

/** Compare an explicitly watched repository manifest with the current immutable integration tree.
 * Source equality is diagnostic only: runtime, external files and the environment are not tracked.
 * Manifests contain a full Git `revision` and a `source_files` map of path to SHA-256.
 */
export async function evidenceWatchPlan(ctx, state) {
  const watches = ctx.config.evidence?.watches ?? []
  if (watches.length === 0) return { enabled: false, watches: [] }
  const tip = state.integration
  const reports = []
  let currentTree = null
  if (typeof tip === 'string') {
    try { currentTree = await ctx.git.listTree(tip) } catch {}
  }
  for (const watch of watches) {
    const base = { id: watch.id, manifest: watch.manifest, refreshGoal: watch.refreshGoal,
      coverage: 'declared-source-only', runtime: 'not-tracked' }
    const unknown = (reason) => ({ ...base, state: 'unknown', reason, action: 'investigate',
      notice: `Investigate ${watch.id}: ${reason}.` })
    if (!currentTree) { reports.push(unknown('integration tree unavailable')); continue }
    try {
      const file = await ctx.git.readFile(tip, watch.manifest, { maxBytes: MAX_MANIFEST_BYTES })
      if (!file || file.type !== 'blob' || !['100644', '100755'].includes(file.mode) || file.truncated || !file.data) {
        reports.push(unknown('manifest missing, non-regular, or too large')); continue
      }
      const manifest = JSON.parse(file.data.toString('utf8'))
      const revision = manifest?.revision
      if (typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
          !manifest.source_files || typeof manifest.source_files !== 'object' || Array.isArray(manifest.source_files)) {
        reports.push(unknown('manifest needs a full revision and source_files SHA-256 map')); continue
      }
      if (await ctx.git.resolveCommit(revision) !== revision || !(await ctx.git.isAncestor(revision, tip))) {
        reports.push(unknown('captured revision is unavailable or is not an ancestor of integration')); continue
      }
      const capturedTree = await ctx.git.listTree(revision)
      const required = watch.sourceDependencies ?? []
      const patterns = [...required, ...(watch.optionalSourceDependencies ?? [])]
      const before = sourceDependencies(patterns, capturedTree)
      const after = sourceDependencies(patterns, currentTree)
      const unmatched = [...new Set([...(before.unmatched ?? []), ...(after.unmatched ?? [])])]
        .filter((pattern) => required.includes(pattern))
      if (required.length === 0 || !['recorded', 'incomplete'].includes(before.state) ||
          !['recorded', 'incomplete'].includes(after.state) || unmatched.length > 0) {
        reports.push({ ...unknown('required source dependencies are empty, unmatched, or unavailable'),
          unmatched: boundedPaths(unmatched) })
        continue
      }
      const entries = new Map(capturedTree.map((entry) => [entry.path, entry]))
      const sourceEntries = before.files.map((entry) => entries.get(entry.path))
      if (sourceEntries.some((entry) => !entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) ||
          sourceEntries.reduce((sum, entry) => sum + entry.size, 0) > MAX_SOURCE_BYTES) {
        reports.push(unknown('declared source files are non-regular or exceed the source byte limit')); continue
      }
      const blobs = new Map()
      const ids = [...new Set(sourceEntries.map((entry) => entry.sha))]
      for (let i = 0; i < ids.length; i += 8) {
        const group = ids.slice(i, i + 8)
        const results = await Promise.all(group.map((id) => ctx.git.readBlob(id, { maxBytes: MAX_SOURCE_BYTES })))
        for (let j = 0; j < group.length; j += 1) {
          if (!results[j].truncated) blobs.set(group[j], results[j].data)
        }
      }
      if (sourceEntries.some((entry) => !/^[a-f0-9]{64}$/.test(manifest.source_files[entry.path] ?? '') ||
          !blobs.has(entry.sha) || sha256(blobs.get(entry.sha)) !== manifest.source_files[entry.path])) {
        reports.push(unknown('manifest source hashes do not match the captured revision')); continue
      }
      const comparison = compareDependencies(before, after)
      if (comparison.state === 'unknown') { reports.push(unknown('source comparison unavailable')); continue }
      const changed = comparison.changed
      reports.push({ ...base, revision, tip, state: changed.length ? 'stale-source' : 'fresh-source',
        changed: boundedPaths(changed), changedCount: changed.length,
        pathsTruncated: changed.length > MAX_CHANGED_PATHS || changed.some((path) => path.length > MAX_PATH_CHARS),
        action: changed.length ? 'request-refresh' : 'none',
        ...(changed.length ? { notice: `Request a scoped refresh of ${watch.id}: ${watch.refreshGoal}` } : {}) })
    } catch {
      reports.push(unknown('manifest or source data could not be read'))
    }
  }
  return { enabled: true, watches: reports }
}
