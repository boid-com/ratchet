/**
 * The capabilities of a Ratchet release, read from its own source without running it (ratchet-view's guard, lane D,
 * VIEW1 1b): an observe-only project runs no Ratchet command, not even `version --json`. A release lists them in
 * `src/cli.mjs` as `export const CAPABILITIES = Object.freeze([...])` (section 11.1); one that has no such list
 * (`da327fb`) has none of them. Read-only, cached by file and modification time.
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const cache = new Map<string, { mtimeMs: number; capabilities: string[] }>()

/** The capability names a release's CLI source declares; [] when it declares none. */
export function capabilitiesIn(source: string): string[] {
  const start = source.indexOf('export const CAPABILITIES = Object.freeze([')
  if (start < 0) return []
  const end = source.indexOf('])', start)
  const list = source.slice(start, end < 0 ? undefined : end).replace(/\/\/[^\n]*/g, '')
  return [...list.matchAll(/'([a-z][a-z0-9.-]*)'/g)].map((match) => match[1] as string)
}

/**
 * The capabilities of the release an entry point (`…/bin/ratchet.mjs`) belongs to, or null when its source cannot be
 * read (no entry, a moved release).
 */
export function releaseCapabilities(entry: string | null): string[] | null {
  if (entry === null) return null
  const source = join(dirname(entry), '..', 'src', 'cli.mjs')
  try {
    const { mtimeMs } = statSync(source)
    const known = cache.get(source)
    if (known !== undefined && known.mtimeMs === mtimeMs) return known.capabilities
    const capabilities = capabilitiesIn(readFileSync(source, 'utf8'))
    cache.set(source, { mtimeMs, capabilities })
    return capabilities
  } catch {
    return null
  }
}
