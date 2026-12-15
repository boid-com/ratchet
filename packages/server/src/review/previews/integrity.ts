/**
 * Whether a project file a receipt named is still the file it named: the same size and content hash. Both
 * readers of preview bytes ask it before reading (the preview origin, the first lines of a text preview).
 * A file is hashed again only when its identity (inode, size, modification time) changed.
 */
import { createHash } from 'node:crypto'
import type { ReadonlyFiles } from '../../module.ts'

export type IntegrityCheck = (files: ReadonlyFiles, path: string, sha256: string, bytes: number) => Promise<boolean>

const CHUNK = 256 * 1024

export function createIntegrityCheck(): IntegrityCheck {
  /** Verified project files, by path and identity. */
  const verified = new Map<string, string>()
  return async (files, path, sha256, bytes) => {
    const stat = await files.stat(path)
    if (stat === null || !stat.isFile || stat.size !== bytes) return false
    const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${sha256}`
    if (verified.get(path) === identity) return true
    const hash = createHash('sha256')
    for (let at = 0; at < stat.size; at += CHUNK) {
      const chunk = await files.readRange(path, at, Math.min(stat.size, at + CHUNK))
      if (chunk === null) return false
      hash.update(chunk)
    }
    if (hash.digest('hex') !== sha256) return false
    if (verified.size > 2000) verified.clear()
    verified.set(path, identity)
    return true
  }
}
