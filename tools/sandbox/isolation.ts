/**
 * Evidence that sandboxes stay out of a running project's way (CLAUDE.md rules 1 and 3, RULINGS 1–2): what a
 * sandbox could create outside itself if it were misconfigured, listed before and after.
 *
 * The live run keeps creating and removing entries deep inside its own work root, transient
 * `ratchet-<uuid>.service` units and `/tmp/ratchet-job-*` directories (its systemd backend), so this
 * compares only places a running project does not change on its own: the top level of `~/.cache/ratchet/` and
 * of its lease pools, and timer unit files. Job directories are not compared (and not read: their specs
 * hold a running project's environment); a sandbox cannot make one, because it uses the process backend, which
 * `processBackendOnly` checks, and its agents run outside any `ratchet-*` unit (`serviceOf`).
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface OutsideSnapshot {
  ratchetCache: string[]
  leasePools: string[]
  timerUnits: string[]
}

const list = (dir: string, filter: (name: string) => boolean = () => true): string[] =>
  existsSync(dir) ? readdirSync(dir).filter(filter).sort() : []

/** What exists now in the places a misconfigured sandbox would write to. */
export function snapshotOutside(home = homedir()): OutsideSnapshot {
  return {
    ratchetCache: list(join(home, '.cache', 'ratchet')),
    leasePools: list(join(home, '.cache', 'ratchet', 'leases')),
    timerUnits: list(join(home, '.config', 'systemd', 'user'), (n) => n.startsWith('ratchet-')),
  }
}

/**
 * Where Ratchet would have put this repository's work root had the sandbox not set `worktreeRoot`
 * (`<cache>/ratchet/<basename>-<sha256(repo)[:8]>`, research 01 §1.2): it must never exist.
 */
export function defaultWorkRoot(repo: string, home = homedir()): string {
  const hash = createHash('sha256').update(repo).digest('hex').slice(0, 8)
  return join(home, '.cache', 'ratchet', `${repo.split('/').at(-1)}-${hash}`)
}

/** Whether a Ratchet configuration keeps its processes on the process backend with no shared lease pool. */
export function processBackendOnly(config: { execution?: { backend?: string; key?: string } }): boolean {
  return (config.execution?.backend ?? 'process') === 'process' && (config.execution?.key ?? '') === ''
}

/** Entries present in `after` and not in `before`, per place. Empty when nothing new appeared. */
export function newOutside(before: OutsideSnapshot, after: OutsideSnapshot): string[] {
  const found: string[] = []
  for (const key of Object.keys(before) as Array<keyof OutsideSnapshot>) {
    const seen = new Set(before[key])
    for (const name of after[key]) if (!seen.has(name)) found.push(`${key}: ${name}`)
  }
  return found
}

/**
 * The systemd unit a process runs in, from /proc/<pid>/cgroup, or null when it is not in a `.service`
 * (a sandbox's agents must never be in a `ratchet-*` unit: the process backend starts them directly).
 */
export function serviceOf(pid: number): string | null {
  try {
    const segments = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split(/[/\n]/)
    return segments.filter((s) => s.endsWith('.service')).at(-1) ?? null
  } catch {
    return null
  }
}

/**
 * Whether `text` names `path` itself or something under it, not a sibling whose name only begins the same:
 * the demo's sandbox `…/sandboxes/demo` is not `…/sandboxes/demo-test-1` (a gate's test sandbox) or
 * `…/sandboxes/demo-real`.
 */
export function namesPath(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}(?![\\w.-])`).test(text)
}

/** Pids of processes whose command line names the path `needle` (see `namesPath`). */
export function pidsNaming(needle: string): number[] {
  const pids: number[] = []
  for (const entry of list('/proc', (n) => /^\d+$/.test(n))) {
    try {
      if (namesPath(readFileSync(`/proc/${entry}/cmdline`, 'utf8'), needle)) pids.push(Number(entry))
    } catch {
      // gone
    }
  }
  return pids.filter((pid) => pid !== process.pid)
}
