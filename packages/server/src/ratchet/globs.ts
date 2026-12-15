/**
 * Ratchet's glob dialect (`globs.mjs`, DESIGN.md §4), matched against a whole repository-relative POSIX path,
 * case-sensitively: `*` any run of characters except `/`, `**` any run including `/` (runs of two or more `*`
 * are one `**`), `?` one character other than `/`; everything else literal. Matched as a state machine, so the
 * cost is bounded by path length times pattern length whatever the pattern (globs can come from an agent).
 */

const KIND = { literal: 0, one: 1, star: 2, globstar: 3 } as const
type Token = { kind: (typeof KIND)[keyof typeof KIND]; ch: string }

function tokens(glob: string): Token[] {
  const out: Token[] = []
  let stars = 0
  const flush = () => {
    if (stars > 0) out.push({ kind: stars === 1 ? KIND.star : KIND.globstar, ch: '' })
    stars = 0
  }
  for (const ch of glob) {
    if (ch === '*') {
      stars += 1
      continue
    }
    flush()
    out.push(ch === '?' ? { kind: KIND.one, ch: '' } : { kind: KIND.literal, ch })
  }
  flush()
  return out
}

/** Whether `path` matches `glob` in Ratchet's dialect. */
export function globMatch(glob: string, path: string): boolean {
  const pattern = tokens(glob)
  // The pattern positions reachable after the characters read so far; a star may match nothing.
  const close = (states: Set<number>) => {
    for (const k of states) {
      const token = pattern[k]
      if (token !== undefined && (token.kind === KIND.star || token.kind === KIND.globstar)) states.add(k + 1)
    }
    return states
  }
  let states = close(new Set([0]))
  for (const ch of path) {
    const next = new Set<number>()
    for (const k of states) {
      const token = pattern[k]
      if (token === undefined) continue
      if (token.kind === KIND.literal && token.ch === ch) next.add(k + 1)
      else if (token.kind === KIND.one && ch !== '/') next.add(k + 1)
      else if (token.kind === KIND.star && ch !== '/') next.add(k)
      else if (token.kind === KIND.globstar) next.add(k)
    }
    if (next.size === 0) return false
    states = close(next)
  }
  return states.has(pattern.length)
}

/** Whether any of `globs` matches `path`. */
export function matchAny(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => globMatch(glob, path))
}
