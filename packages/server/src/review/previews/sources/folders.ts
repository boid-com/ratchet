/**
 * External folders the user registered as preview sources (ruling 18, ARCHITECTURE §15): for the platformer,
 * the exported playtest builds (`playtests/<commit>/example-playtest.pck`) and preserved clips. Registrations
 * live in this server's own data directory; the folders themselves are only read: no symlink is followed,
 * only regular files are listed, and a folder that overlaps any registered project's repository, state
 * directory or work root is refused (those are read through their own sources), judged on real paths so a
 * symlinked ancestor cannot reach them.
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { type Preview, type PreviewFolder, PreviewFolderListSchema, parse } from '@ratchet-ui/shared'
import { mediaOf } from '../media.ts'
import type { PreviewRecord } from '../types.ts'

const MAX_FILES = 2000
const MAX_SEGMENTS = 8
const PLACEHOLDER: Readonly<Record<string, string>> = {
  commit: '(?<commit>[0-9a-f]{7,64})',
  task: '(?<task>[A-Za-z0-9_-]{1,64})',
  try: '(?<try>[1-9][0-9]{0,5})',
}

export class FolderError extends Error {
  readonly code = 'invalid'
}

/** One pattern segment as a regular expression: literals, `*`, `{commit}`, `{task}`, `{try}`. */
export function segmentPattern(segment: string): RegExp {
  let source = ''
  for (const part of segment.split(/(\{[a-z]+\}|\*)/)) {
    if (part === '') continue
    if (part === '*') source += '[^/]*'
    else if (/^\{[a-z]+\}$/.test(part)) {
      const name = part.slice(1, -1)
      const group = PLACEHOLDER[name]
      if (!group) throw new FolderError(`unknown placeholder ${part}; use {commit}, {task} or {try}`)
      source += group
    } else source += part.replace(/[.+?^$()[\]\\|]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

export function checkPattern(pattern: string): string[] {
  if (isAbsolute(pattern) || pattern.includes('\\') || pattern.includes('\0'))
    throw new FolderError('the pattern is a path relative to the folder')
  const segments = pattern.split('/')
  if (segments.length > MAX_SEGMENTS) throw new FolderError(`at most ${MAX_SEGMENTS} levels`)
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..')
      throw new FolderError('the pattern has an empty, "." or ".." level')
    segmentPattern(segment)
  }
  return segments
}

const inside = (root: string, path: string) => {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** A path with every symlink on the way resolved, or null when it does not exist. */
const real = (path: string): string | null => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** Whether `path` is a directory that is itself no link and has no link above it (it is its own real path). */
const isRealFolder = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory() && real(path) === resolve(path)
  } catch {
    return false
  }
}

export interface FolderMatch {
  path: string
  relative: string
  commit: string | null
  task: string | null
  attempt: number | null
  bytes: number
  mtimeMs: number
}

/** Files under `root` matching `pattern`, never following a symlink. */
export function matchFolder(root: string, pattern: string): FolderMatch[] {
  const segments = checkPattern(pattern).map(segmentPattern)
  const out: FolderMatch[] = []
  const walk = (dir: string, depth: number, rel: string[], groups: Record<string, string>) => {
    if (out.length >= MAX_FILES) return
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    const re = segments[depth] as RegExp
    const last = depth === segments.length - 1
    for (const name of names) {
      const match = re.exec(name)
      if (!match) continue
      const path = join(dir, name)
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(path)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      const next = { ...groups, ...(match.groups ?? {}) }
      if (last) {
        if (!stat.isFile()) continue
        out.push({
          path,
          relative: [...rel, name].join('/'),
          commit: next.commit ?? null,
          task: next.task ?? null,
          attempt: next.try ? Number(next.try) : null,
          bytes: stat.size,
          mtimeMs: stat.mtimeMs,
        })
        if (out.length >= MAX_FILES) return
      } else if (stat.isDirectory()) walk(path, depth + 1, [...rel, name], next)
    }
  }
  walk(root, 0, [], {})
  return out
}

/** The registrations of one project, kept in `<dataDir>/previews/<project>/folders.json`. */
export class FolderRegistry {
  readonly #file: string

  constructor(dataDir: string, projectId: string) {
    this.#file = join(dataDir, 'previews', projectId.replace(/[^A-Za-z0-9_.-]/g, '_'), 'folders.json')
  }

  list(): PreviewFolder[] {
    try {
      return parse(PreviewFolderListSchema, JSON.parse(readFileSync(this.#file, 'utf8')))?.folders ?? []
    } catch {
      return []
    }
  }

  #save(folders: PreviewFolder[]): void {
    const dir = join(this.#file, '..')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${this.#file}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temp, `${JSON.stringify({ folders }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, this.#file)
  }

  /**
   * Register a folder under its real path. Refused when it is not a directory or is a link, or when it
   * overlaps (inside or around) one of the `forbidden` roots, compared both as given and with links resolved.
   */
  add(input: Omit<PreviewFolder, 'id' | 'createdAt'>, forbidden: readonly string[], now: Date): PreviewFolder {
    checkPattern(input.pattern)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(input.path)
    } catch {
      throw new FolderError(`there is no folder ${input.path}`)
    }
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new FolderError(`${input.path} is not a folder (links are not followed)`)
    const path = real(input.path)
    if (path === null) throw new FolderError(`there is no folder ${input.path}`)
    for (const root of forbidden) {
      if (!root) continue
      for (const r of new Set([resolve(root), real(root) ?? resolve(root)])) {
        if (inside(r, path) || inside(path, r) || inside(r, input.path) || inside(input.path, r))
          throw new FolderError(`${input.path} overlaps ${root}; files there are read through their own sources`)
      }
    }
    const folder: PreviewFolder = { ...input, path, id: randomUUID().slice(0, 12), createdAt: now.toISOString() }
    this.#save([...this.list(), folder])
    return folder
  }

  remove(id: string): boolean {
    const folders = this.list()
    const kept = folders.filter((f) => f.id !== id)
    if (kept.length === folders.length) return false
    this.#save(kept)
    return true
  }
}

/** Previews of one registered folder; `resolveCommit` turns an abbreviated id into a full one (or null). */
export async function folderPreviews(
  folder: PreviewFolder,
  resolveCommit: (id: string) => Promise<string | null>,
): Promise<PreviewRecord[]> {
  const records: PreviewRecord[] = []
  // Registered under its real path: if a link has since replaced it or a folder above it, read nothing.
  if (!isRealFolder(folder.path)) return records
  for (const match of matchFolder(folder.path, folder.pattern)) {
    const media = mediaOf(match.relative)
    const commit = match.commit ? await resolveCommit(match.commit) : null
    const preview: Preview = {
      id: `fld-${folder.id}-${createHash('sha256').update(match.relative).digest('hex').slice(0, 16)}`,
      source: 'folder',
      kind: media.kind,
      label: `${folder.label}: ${match.relative.split('/').at(-1)}`,
      evidence: folder.evidence,
      commit,
      taskId: match.task ?? folder.task,
      attempt: match.attempt ?? folder.attempt,
      name: match.relative,
      mediaType: media.type,
      bytes: match.bytes,
      sha256: null,
      createdAt: new Date(match.mtimeMs).toISOString(),
      discovery: null,
    }
    records.push({ preview, locator: { kind: 'file', path: match.path } })
  }
  return records
}
