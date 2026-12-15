import { matchGlob } from './globs.mjs'
import { sha256 } from './fsx.mjs'

const MAX_FILES = 2000

/**
 * Fingerprint the declared repository source inputs of a check at one immutable tree.
 * This describes Git objects only. It does not attest to runtime dependencies or the environment.
 */
export function sourceDependencies(patterns, tree) {
  if (!Array.isArray(patterns) || patterns.length === 0) return { state: 'undeclared' }
  if (!Array.isArray(tree)) return { state: 'unknown', reason: 'source tree unavailable', patterns }
  const selected = tree.filter((entry) => patterns.some((pattern) => matchGlob(pattern, entry.path)))
  const unmatched = patterns.filter((pattern) => !tree.some((entry) => matchGlob(pattern, entry.path)))
  if (selected.length > MAX_FILES) return { state: 'unknown', reason: 'too many matching source files', patterns }
  const files = selected.map(({ path, mode, type, sha }) => ({ path, mode, type, sha }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const digest = sha256(JSON.stringify({ patterns, files }))
  return { state: unmatched.length ? 'incomplete' : 'recorded', patterns, files, unmatched, digest }
}

/** Explain a refresh without treating equal declared inputs as proof for a different commit. */
export function compareDependencies(previous, current) {
  if (!['recorded', 'incomplete'].includes(current?.state) || !['recorded', 'incomplete'].includes(previous?.state)
      || !Array.isArray(previous.files) || !Array.isArray(current.files)
      || !previous.files.every((file) => file && typeof file.path === 'string')
      || !current.files.every((file) => file && typeof file.path === 'string')
      || typeof previous.digest !== 'string' || typeof current.digest !== 'string') return { state: 'unknown' }
  const before = new Map(previous.files.map((file) => [file.path, file]))
  const after = new Map(current.files.map((file) => [file.path, file]))
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const changed = paths.filter((path) => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path)))
  return { state: changed.length || previous.digest !== current.digest ? 'changed' : 'unchanged', changed }
}
