/**
 * The glob dialect of DESIGN.md section 4 and the scope overlap rule of section 6.2.
 *
 * A glob is matched against a whole repository-relative POSIX path, case-sensitively:
 *
 *   `*`   any run of characters except `/` (the run may be empty)
 *   `**`  any run of characters including `/` (the run may be empty)
 *   `?`   exactly one character other than `/`
 *
 * Every other character is literal. There are no braces, classes, escapes or negation, and a name that
 * starts with a dot is matched like any other. Note that `**` is not segment-aware: `**` followed by
 * `/x` needs a `/` in the path, so it matches `a/x` and not a top-level `x`.
 *
 * Matching simulates the pattern as a state machine, so its cost is bounded by path length times
 * pattern length whatever the pattern (globs can come from a planner agent).
 */

const LITERAL = 0
const ONE = 1
const STAR = 2
const GLOBSTAR = 3

const COMPILED_LIMIT = 2000
const compiled = new Map()

/**
 * Turn a glob into tokens: `{ kind, ch }` per pattern element. Runs of two or more `*` are one `**`.
 * @param {string} glob
 * @returns {{ tokens: { kind: number, ch: string }[], literal: boolean }}
 */
function compile(glob) {
  const cached = compiled.get(glob)
  if (cached) return cached
  const tokens = []
  let literal = true
  let stars = 0
  const flushStars = () => {
    if (stars === 0) return
    tokens.push({ kind: stars === 1 ? STAR : GLOBSTAR, ch: '' })
    stars = 0
  }
  for (const ch of glob) {
    if (ch === '*') {
      stars += 1
      literal = false
      continue
    }
    flushStars()
    if (ch === '?') {
      tokens.push({ kind: ONE, ch: '' })
      literal = false
    } else {
      tokens.push({ kind: LITERAL, ch })
    }
  }
  flushStars()
  const result = { tokens, literal }
  if (compiled.size >= COMPILED_LIMIT) compiled.clear()
  compiled.set(glob, result)
  return result
}

/**
 * Mark every state reachable without consuming a character: a `*` or `**` may match the empty run.
 * @param {Uint8Array} states
 * @param {{ kind: number }[]} tokens
 * @returns {boolean} whether any state is active
 */
function closeOverEmpty(states, tokens) {
  let any = false
  for (let j = 0; j < tokens.length; j += 1) {
    if (!states[j]) continue
    any = true
    if (tokens[j].kind === STAR || tokens[j].kind === GLOBSTAR) states[j + 1] = 1
  }
  return any || states[tokens.length] === 1
}

/**
 * Whether a glob matches a whole path.
 * @param {string} glob
 * @param {string} path repository-relative POSIX path
 * @returns {boolean}
 */
export function matchGlob(glob, path) {
  if (typeof glob !== 'string' || typeof path !== 'string') throw new TypeError('matchGlob: glob and path must be strings')
  const { tokens, literal } = compile(glob)
  if (literal) return glob === path
  const count = tokens.length
  let current = new Uint8Array(count + 1)
  let next = new Uint8Array(count + 1)
  current[0] = 1
  closeOverEmpty(current, tokens)
  for (const ch of path) {
    next.fill(0)
    for (let j = 0; j < count; j += 1) {
      if (!current[j]) continue
      const token = tokens[j]
      if (token.kind === LITERAL) {
        if (token.ch === ch) next[j + 1] = 1
      } else if (token.kind === ONE) {
        if (ch !== '/') next[j + 1] = 1
      } else if (token.kind === STAR) {
        if (ch !== '/') next[j] = 1
      } else {
        next[j] = 1
      }
    }
    if (!closeOverEmpty(next, tokens)) return false
    const swap = current
    current = next
    next = swap
  }
  return current[count] === 1
}

/**
 * Whether any of the globs matches the path.
 * @param {readonly string[]} globs
 * @param {string} path repository-relative POSIX path
 * @returns {boolean} false for an empty list
 */
export function matchAny(globs, path) {
  for (const glob of globs) {
    if (matchGlob(glob, path)) return true
  }
  return false
}

/**
 * The literal prefix of a glob: the characters before its first `*` or `?` (the whole glob when it has
 * neither).
 * @param {string} glob
 * @returns {string}
 */
export function literalPrefix(glob) {
  const at = glob.search(/[*?]/)
  return at === -1 ? glob : glob.slice(0, at)
}

/**
 * The scope overlap rule of section 6.2: two scopes overlap unless, for every pair of globs taken one
 * from each, neither glob's literal prefix is a string prefix of the other's.
 *
 * An empty scope means "anything not forbidden" (section 5.1), so it overlaps every scope. Batching never
 * asks about an empty scope (it requires non-empty scopes), and answering "overlap" keeps a caller that
 * forgets that check on the safe side.
 *
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean} true when tasks with these scopes must not run in the same batch
 */
export function scopesOverlap(a, b) {
  if (a.length === 0 || b.length === 0) return true
  for (const left of a) {
    const leftPrefix = literalPrefix(left)
    for (const right of b) {
      const rightPrefix = literalPrefix(right)
      if (leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix)) return true
    }
  }
  return false
}

/**
 * Check that a value is a usable glob. A glob that could never match a repository-relative path (empty,
 * absolute, ending in `/`, or with an empty, `.` or `..` segment) is rejected, because a protected or
 * scope glob that silently matches nothing is worse than an error.
 *
 * @param {unknown} glob
 * @returns {string | null} `null` when the glob is valid, otherwise the reason it is not
 */
export function validateGlob(glob) {
  if (typeof glob !== 'string') return 'must be a string'
  if (glob === '') return 'must not be empty'
  if (glob.includes('\0')) return 'must not contain a NUL character'
  if (glob.startsWith('/')) return 'must be relative to the repository root (no leading "/")'
  if (glob.endsWith('/')) return 'must not end with "/" (write "dir/**" for everything under dir)'
  for (const segment of glob.split('/')) {
    if (segment === '') return 'must not contain an empty path segment ("//")'
    if (segment === '.' || segment === '..') return `must not contain a "${segment}" path segment`
  }
  return null
}
