/** Candidate path checks. Resolve links and scope boundaries before permitting any candidate command to run. */
import { posix } from 'node:path'
import { matchAny } from './globs.mjs'
import { policyOf } from './profiles.mjs'

export const MODE_SYMLINK = '120000'

export const MODE_GITLINK = '160000'

/** The most symbolic links one resolution follows; more counts as escaping (a loop cannot be shown to stay inside). */
export const MAX_LINK_HOPS = 40

/** Case- and normalization-folded copies of link maps, for `linkAt`. */
const foldedLinkMaps = new WeakMap()

/**
 * @param {string} path
 * @returns {string} the path as a case-insensitive, normalization-insensitive file system (the macOS
 *   default) compares it
 */
function foldPath(path) {
  return path.normalize('NFC').toLowerCase()
}

/**
 * The target of the link at a path, if one is there. A path that names a link only when compared without
 * regard to case or Unicode normalization counts too: on such a file system (the macOS default) `up` opens
 * the link `UP`, and following it where the file system would not only errs on the safe side.
 * @param {ReadonlyMap<string, string>} links
 * @param {string} path
 * @returns {string | undefined}
 */
function linkAt(links, path) {
  if (links.size === 0) return undefined
  const exact = links.get(path)
  if (exact !== undefined) return exact
  let folded = foldedLinkMaps.get(links)
  if (folded === undefined) {
    folded = new Map()
    for (const [key, target] of links) {
      if (!folded.has(foldPath(key))) folded.set(foldPath(key), target)
    }
    foldedLinkMaps.set(links, folded)
  }
  return folded.get(foldPath(path))
}

/**
 * Whether a symbolic link points outside the repository (section 7.2 step 3), resolved the way the
 * operating system resolves it in a checkout of the tree: component by component from the link's
 * directory, following every link of the tree met on the way (`links`) before a later `..` applies. So
 * `x -> up/../outside` escapes when `up -> .` is a link of the tree, though each looks internal on its
 * own. It escapes when an absolute target is met, when a `..` climbs above the repository root, or when
 * more than `maxHops` links are followed (a loop, which cannot be shown to stay inside). A component that
 * does not exist is passed through as a directory, which can only call more links escaping.
 *
 * @param {string} path the link's repository-relative path
 * @param {string} target the link's target
 * @param {ReadonlyMap<string, string>} [links] every symbolic link of the tree, path to target (default:
 *   none, which resolves the target lexically); not changed between calls
 * @param {number} [maxHops]
 * @returns {boolean}
 */
export function symlinkEscapes(path, target, links = new Map(), maxHops = MAX_LINK_HOPS) {
  if (target.startsWith('/')) return true
  const at = posix.dirname(path).split('/').filter((part) => part !== '' && part !== '.')
  let pending = target.split('/')
  let hops = 0
  while (pending.length > 0) {
    const part = pending.shift()
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (at.length === 0) return true
      at.pop()
      continue
    }
    at.push(part)
    const next = linkAt(links, at.join('/'))
    if (next === undefined) continue
    hops += 1
    if (hops > maxHops || next.startsWith('/')) return true
    at.pop()
    pending = [...next.split('/'), ...pending]
  }
  return false
}

/**
 * @param {{ path: string, target: string }[]} symlinks from `git.inspectLinks`
 * @returns {Map<string, string>} path to target
 */
function linkMap(symlinks) {
  return new Map(symlinks.map((link) => [link.path, link.target]))
}

/**
 * The symbolic links of `candidate` that point outside the repository and that the change from `base` is
 * answerable for (section 7.2 step 3): a link added or changed by it, or an unchanged link that escapes in
 * `candidate` but not in `base` (another link the change added, changed or removed now leads it out).
 * Every link is resolved against all the links of its own tree. Links that already escaped in `base`
 * (the human's) are not reported.
 *
 * @param {object} ctx
 * @param {{ base: string, candidate: string, changes: { path: string, status: string, oldMode: string, newMode: string }[] }} options
 * @returns {Promise<string[]>} sorted paths
 */
export async function escapingLinks(ctx, { base, candidate, changes }) {
  // Resolution depends only on the links of a tree: when none changed, nothing can newly escape.
  if (!changes.some((change) => change.oldMode === MODE_SYMLINK || change.newMode === MODE_SYMLINK)) return []
  const after = linkMap((await ctx.git.inspectLinks(candidate)).symlinks)
  const before = linkMap((await ctx.git.inspectLinks(base)).symlinks)
  const changed = new Set(changes.filter((change) => change.status !== 'D' && change.newMode === MODE_SYMLINK).map((change) => change.path))
  const escaping = []
  for (const [path, target] of after) {
    if (!symlinkEscapes(path, target, after)) continue
    const answerable = changed.has(path) || !before.has(path) || !symlinkEscapes(path, before.get(path), before)
    if (answerable) escaping.push(path)
  }
  return escaping.sort()
}

/**
 * Whether a path is inside a task's scope: every path when the scope is empty, else a path its globs
 * match. A test steward's scope holds test files only (QUALITY.md Q2): a path outside the protected set
 * that its `rewrites` do not name is outside it, whatever its globs say, so that a rewrite cannot change
 * the product code its kill set is planted in.
 * @param {object} task
 * @param {string} path
 * @param {{ matches: (path: string) => boolean }} protectedSet the task's effective protected set
 * @returns {boolean}
 */
export function inScope(task, path, protectedSet) {
  if (task.scope.length > 0 && !matchAny(task.scope, path)) return false
  return !policyOf(task).writesTests || protectedSet.matches(path) || (task.rewrites ?? []).includes(path)
}

/**
 * The scope violations among the paths changed between the contract base and the candidate (section 7.2
 * step 3): a forbidden path, a path outside a non-empty scope (for a test steward, a path that is not a
 * protected test file: `inScope`), a symlink added or changed that points outside the repository (see
 * `escapingLinks`), an added gitlink.
 *
 * @param {object} ctx
 * @param {{ task: object, base: string, candidate: string, changes: { path: string, status: string, oldMode: string, newMode: string }[], protectedSet: { matches: (path: string) => boolean } }} options
 * @returns {Promise<{ path: string, why: string }[]>}
 */
export async function scopeViolations(ctx, { task, base, candidate, changes, protectedSet }) {
  const violations = []
  const flagged = new Set()
  const flag = (path, why) => {
    if (flagged.has(path)) return
    flagged.add(path)
    violations.push({ path, why })
  }
  for (const change of changes) {
    if (matchAny(ctx.config.limits.forbiddenPaths, change.path)) flag(change.path, 'a forbidden path')
    else if (task.scope.length > 0 && !matchAny(task.scope, change.path)) flag(change.path, 'outside the task scope')
    else if (!inScope(task, change.path, protectedSet)) flag(change.path, 'not a test file, and a test steward changes test files only')
  }
  for (const path of await escapingLinks(ctx, { base, candidate, changes })) flag(path, 'a symbolic link that points outside the repository')
  for (const change of changes) {
    if (change.status !== 'D' && change.newMode === MODE_GITLINK && change.oldMode !== MODE_GITLINK) flag(change.path, 'a nested git repository (gitlink)')
  }
  return violations
}
