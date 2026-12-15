/**
 * Projects on this host that could be added (PRODUCT PRJ-2): from Ratchet's schedule units, from the default
 * work roots under `<cache>/ratchet/`, and from a bounded search for `.ratchet/config.json`. Each candidate
 * says how it was found. A path this process cannot read is never reported.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { Candidate } from '@ratchet-ui/shared'
import { cacheHome, projectId, STATE_DIR_NAME } from '../ratchet/paths.ts'
import { readTickUnits } from './units.ts'

export interface CandidateSources {
  /** systemd user directories to read tick units from (default `~/.config/systemd/user`). */
  systemdDirs?: readonly string[]
  /** `<cache>/ratchet` (default from `XDG_CACHE_HOME`). */
  ratchetCache?: string
  /** Directories to search (default: the home directory). */
  searchRoots?: readonly string[]
  /** How deep below a search root a repository may be (default 3). */
  maxDepth?: number
  /** The most directories one search visits (default 5,000). */
  maxDirs?: number
  /** Ids of projects already registered. */
  registered?: ReadonlySet<string>
}

export function defaultSources(env: NodeJS.ProcessEnv = process.env): Required<Omit<CandidateSources, 'registered'>> {
  const home = env.HOME ?? homedir()
  return {
    systemdDirs: [join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'systemd', 'user')],
    ratchetCache: join(cacheHome(env), 'ratchet'),
    searchRoots: [home],
    maxDepth: 3,
    maxDirs: 5000,
  }
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor'])

function readable(path: string, directory = false): boolean {
  try {
    accessSync(path, directory ? constants.R_OK | constants.X_OK : constants.R_OK)
    return true
  } catch {
    return false
  }
}

function real(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** A state directory this process can use: readable, with a readable `config.json`. */
function usableStateDir(stateDir: string): boolean {
  return readable(stateDir, true) && readable(join(stateDir, 'config.json'))
}

/** Breadth-first search for repositories with `.ratchet/config.json`, bounded in depth and size. */
function search(roots: readonly string[], maxDepth: number, maxDirs: number): string[] {
  const found: string[] = []
  let visited = 0
  const queue: { dir: string; depth: number }[] = roots.map((dir) => ({ dir, depth: 0 }))
  while (queue.length > 0 && visited < maxDirs) {
    const { dir, depth } = queue.shift() as { dir: string; depth: number }
    visited += 1
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    if (entries.some((entry) => entry.name === STATE_DIR_NAME && entry.isDirectory())) found.push(dir)
    if (depth >= maxDepth) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return found
}

const workRootHash = (repo: string) => createHash('sha256').update(repo).digest('hex').slice(0, 8)

export function findCandidates(sources: CandidateSources = {}): Candidate[] {
  const defaults = defaultSources()
  const systemdDirs = sources.systemdDirs ?? defaults.systemdDirs
  const ratchetCache = sources.ratchetCache ?? defaults.ratchetCache
  const searchRoots = sources.searchRoots ?? defaults.searchRoots
  const registered = sources.registered ?? new Set<string>()
  const byKey = new Map<string, Candidate>()
  const note = (repo: string, stateDir: string, how: Candidate['found'][number]['how'], evidence: string) => {
    const realRepo = real(repo)
    const realState = real(stateDir)
    if (realRepo === null || realState === null || !readable(realRepo, true) || !usableStateDir(realState)) return
    const key = `${realRepo}\0${realState}`
    const id = projectId(realRepo, realState)
    const entry = byKey.get(key) ?? {
      repo: realRepo,
      stateDir: realState,
      found: [],
      id,
      registered: registered.has(id),
    }
    if (!entry.found.some((f) => f.how === how && f.evidence === evidence)) entry.found.push({ how, evidence })
    byKey.set(key, entry)
  }

  for (const dir of systemdDirs) {
    for (const unit of readTickUnits(dir)) {
      if (unit.repo === null) continue
      note(unit.repo, unit.stateDir ?? join(unit.repo, STATE_DIR_NAME), 'timer-unit', unit.unit)
    }
  }
  for (const repo of search(searchRoots, sources.maxDepth ?? defaults.maxDepth, sources.maxDirs ?? defaults.maxDirs)) {
    note(repo, join(repo, STATE_DIR_NAME), 'search', join(repo, STATE_DIR_NAME, 'config.json'))
  }
  // A default work root names the repository's basename and a hash of its path: it confirms a candidate.
  let workRoots: string[] = []
  try {
    workRoots = readdirSync(ratchetCache).filter((name) => /^.+-[0-9a-f]{8}$/.test(name))
  } catch {
    workRoots = []
  }
  for (const candidate of byKey.values()) {
    const name = `${basename(candidate.repo)}-${workRootHash(candidate.repo)}`
    if (workRoots.includes(name)) candidate.found.push({ how: 'work-root', evidence: join(ratchetCache, name) })
  }
  return [...byKey.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.stateDir.localeCompare(b.stateDir))
}
