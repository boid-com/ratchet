/**
 * Site previews from commit exports (ruling 18): for each move of the finished-work branch, the project's
 * website as of that commit, found by its `index.html` and exported with read-only `git archive` into this
 * server's previews cache the first time someone opens it. Nothing is built and nothing runs: what is served
 * is the committed files (a build runs only in a capture recipe, E8).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { IntegrationEntry, Preview } from '@ratchet-ui/shared'
import type { ReadonlyGit } from '../../../git/readonly.ts'
import type { PreviewRecord } from '../types.ts'

/** Where a site's `index.html` is looked for, in this order ('' is the repository root). */
export const SITE_ROOTS = ['site', 'public', 'dist', 'docs', 'www', ''] as const

/** The directory of the commit's site, or null when it has none. Cached by commit (commits never change). */
export async function siteRootOf(
  git: Pick<ReadonlyGit, 'text'>,
  commit: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  if (cache.has(commit)) return cache.get(commit) ?? null
  let root: string | null = null
  try {
    const listed = new Set(
      (
        await git.text('ls-tree', [
          '--name-only',
          commit,
          '--',
          ...SITE_ROOTS.map((r) => (r ? `${r}/index.html` : 'index.html')),
        ])
      )
        .split('\n')
        .filter(Boolean),
    )
    root = SITE_ROOTS.find((r) => listed.has(r ? `${r}/index.html` : 'index.html')) ?? null
  } catch {
    root = null
  }
  cache.set(commit, root)
  return root
}

export async function exportPreviews(
  git: Pick<ReadonlyGit, 'text'>,
  entries: readonly IntegrationEntry[],
  cache: Map<string, string | null>,
): Promise<PreviewRecord[]> {
  const records: PreviewRecord[] = []
  for (const entry of entries) {
    const root = await siteRootOf(git, entry.to, cache)
    if (root === null) continue
    const preview: Preview = {
      id: `exp-${entry.to.slice(0, 16)}`,
      source: 'export',
      kind: 'site',
      label: `Website as of ${entry.to.slice(0, 8)}`,
      evidence: null, // committed files shown as they are: nothing built, ran or looked at them
      commit: entry.to,
      taskId: entry.taskId,
      attempt: entry.attempt,
      name: root ? `${root}/index.html` : 'index.html',
      mediaType: 'text/html; charset=utf-8',
      bytes: null,
      sha256: null,
      createdAt: entry.at,
      discovery: null,
    }
    records.push({ preview, locator: { kind: 'export', commit: entry.to, root } })
  }
  return records
}

const COMPLETE = '.ratchet-ui-export-complete'

/** How many commits' sites the cache keeps; the least recently opened go first. */
export const EXPORTS_KEPT = 12

/** A temporary export older than this was left by a process that stopped mid-way. */
const ABANDONED_MS = 60 * 60 * 1000

/**
 * The directory holding the site of `commit`, exporting it on first use. An export is written to a temporary
 * directory and renamed into place once complete, so a reader never sees half a site. The cache holds at most
 * `keep` exports: each new one removes the least recently opened beyond that.
 */
export async function materialise(
  git: Pick<ReadonlyGit, 'exportTree'>,
  cacheDir: string,
  commit: string,
  root: string,
  keep: number = EXPORTS_KEPT,
): Promise<string> {
  const exports = join(cacheDir, 'exports')
  const dest = join(exports, commit)
  const site = root ? join(dest, root) : dest
  if (existsSync(join(dest, COMPLETE))) {
    touch(join(dest, COMPLETE))
    return site
  }
  mkdirSync(exports, { recursive: true, mode: 0o700 })
  const temp = join(exports, `${commit}.tmp-${randomUUID()}`)
  mkdirSync(temp, { mode: 0o700 })
  try {
    await git.exportTree(commit, temp, root ? [root] : [])
    writeFileSync(join(temp, COMPLETE), '')
    if (existsSync(join(dest, COMPLETE))) rmSync(temp, { recursive: true, force: true })
    else {
      rmSync(dest, { recursive: true, force: true })
      renameSync(temp, dest)
    }
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
  prune(exports, keep, commit)
  return site
}

/** Mark an export as opened now (at most once a minute: the mark is a file write). */
function touch(marker: string): void {
  try {
    if (Date.now() - statSync(marker).mtimeMs < 60_000) return
    const now = new Date()
    utimesSync(marker, now, now)
  } catch {
    // removed meanwhile: the next request exports it again
  }
}

const openedAt = (path: string): number => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Remove the least recently opened exports beyond `keep`, never `current`, and temporary exports a stopped
 * process left behind. A request reading a removed export gets "not found"; one already streaming finishes.
 */
function prune(exports: string, keep: number, current: string): void {
  const now = Date.now()
  const complete: { name: string; at: number }[] = []
  for (const name of readdirSync(exports)) {
    const path = join(exports, name)
    if (name.includes('.tmp-')) {
      if (now - openedAt(path) > ABANDONED_MS) rmSync(path, { recursive: true, force: true })
    } else if (name !== current) complete.push({ name, at: openedAt(join(path, COMPLETE)) })
  }
  complete.sort((a, b) => b.at - a.at)
  for (const old of complete.slice(Math.max(0, keep - 1)))
    rmSync(join(exports, old.name), { recursive: true, force: true })
}
