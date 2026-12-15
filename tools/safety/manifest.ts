/**
 * A manifest of a directory tree: for every file and directory its size, modification time, inode, mode
 * and (for files) content hash. Equal manifests before and after mean nothing in the tree changed.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type Manifest = Record<string, string>

export function manifest(root: string, { hash = true } = {}): Manifest {
  const out: Manifest = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const st = lstatSync(abs)
      const digest = hash && st.isFile() ? createHash('sha256').update(readFileSync(abs)).digest('hex') : ''
      out[abs.slice(root.length)] = `${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}:${digest}`
      if (st.isDirectory()) walk(abs)
    }
  }
  walk(root)
  return out
}

/** Paths whose entry differs between two manifests (added, removed or changed). */
export function manifestDiff(before: Manifest, after: Manifest): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...keys].filter((k) => before[k] !== after[k]).sort()
}
