/**
 * The only code that opens files under a project (ARCHITECTURE §1, PRODUCT SEC-2).
 *
 * It is built on an injectable `ReadFs` that names read operations only, so there is no write, rename,
 * unlink, chmod or mkdir anywhere in reach (a test scans this module's imports to keep it so). It refuses
 * any path outside the project's roots, including one that leaves them through a symbolic link. A file that
 * does not exist reads as null.
 *
 * Consistency (research 01 §5.5): Ratchet replaces every record by rename, so a file is read through one
 * descriptor from open to close and is always a whole old or whole new version. `readTail` reports the
 * inode and size of the descriptor it read, so a caller tailing a file sees a rotation as a changed inode
 * instead of mixing two files.
 */
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileStat, ReadonlyFiles, TailRead } from '../module.ts'

/** The read operations the layer needs. `node:fs/promises` provides them; tests inject fakes. */
export interface ReadFs {
  readFile(path: string): Promise<Buffer>
  open(path: string, flags: 'r'): Promise<ReadHandle>
  readdir(path: string): Promise<string[]>
  stat(path: string): Promise<StatLike>
  realpath(path: string): Promise<string>
}

export interface ReadHandle {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  stat(): Promise<StatLike>
  close(): Promise<void>
}

export interface StatLike {
  size: number
  mtimeMs: number
  ino: number
  isFile(): boolean
  isDirectory(): boolean
}

export const nodeReadFs: ReadFs = {
  readFile: (path) => readFile(path),
  open: (path, flags) => open(path, flags),
  readdir: (path) => readdir(path),
  stat: (path) => stat(path),
  realpath: (path) => realpath(path),
}

/** A path outside the project's roots was asked for: a programming error, never user input reaching disk. */
export class OutsideRootsError extends Error {
  readonly code = 'E_OUTSIDE_ROOTS'
}

/** Errors that mean "there is no such file here now". */
const ABSENT = new Set(['ENOENT', 'ENOTDIR'])

function isAbsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ABSENT.has(String((error as { code?: unknown }).code))
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function toStat(stats: StatLike): FileStat {
  return {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ino: stats.ino,
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
  }
}

/**
 * Build the reader for a project. `roots` are absolute directories (state directory, work root, session
 * stores); each is also resolved through symbolic links once, when it exists.
 */
export async function createProjectFiles(roots: readonly string[], fs: ReadFs = nodeReadFs): Promise<ReadonlyFiles> {
  const lexical = roots.map((root) => resolve(root))
  const real = await Promise.all(
    lexical.map(async (root) => {
      try {
        return await fs.realpath(root)
      } catch {
        return root
      }
    }),
  )
  const allowed = [...new Set([...lexical, ...real])]

  /** The real path to open, or null when it does not exist; throws when it is outside the roots. */
  async function locate(path: string): Promise<string | null> {
    const absolute = resolve(path)
    if (!allowed.some((root) => within(root, absolute)))
      throw new OutsideRootsError(`not under a project root: ${absolute}`)
    let target: string
    try {
      target = await fs.realpath(absolute)
    } catch (error) {
      if (isAbsent(error)) return null
      throw error
    }
    if (!allowed.some((root) => within(root, target))) {
      throw new OutsideRootsError(`leaves the project roots through a link: ${absolute} -> ${target}`)
    }
    return target
  }

  /** Run a read; a file that vanished between locating and reading reads as absent. */
  async function absentAsNull<T>(path: string, read: (target: string) => Promise<T>): Promise<T | null> {
    const target = await locate(path)
    if (target === null) return null
    try {
      return await read(target)
    } catch (error) {
      if (isAbsent(error)) return null
      throw error
    }
  }

  async function readRangeOf(target: string, start: number, end: number | null): Promise<TailRead> {
    const handle = await fs.open(target, 'r')
    try {
      const stats = await handle.stat()
      const stop = Math.min(stats.size, end ?? stats.size)
      const length = Math.max(0, stop - start)
      const buffer = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return { ino: stats.ino, size: stats.size, bytes: filled === length ? buffer : buffer.subarray(0, filled) }
    } finally {
      await handle.close()
    }
  }

  return {
    roots: allowed,
    read: (path) => absentAsNull(path, (target) => fs.readFile(target)),
    readText: async (path) => (await absentAsNull(path, (target) => fs.readFile(target)))?.toString('utf8') ?? null,
    readRange: async (path, start, end) =>
      (await absentAsNull(path, (target) => readRangeOf(target, Math.max(0, start), end)))?.bytes ?? null,
    readTail: (path, from, maxBytes) =>
      absentAsNull(path, (target) =>
        readRangeOf(target, Math.max(0, from), maxBytes === undefined ? null : Math.max(0, from) + maxBytes),
      ),
    list: (dir) => absentAsNull(dir, (target) => fs.readdir(target)),
    stat: (path) => absentAsNull(path, async (target) => toStat(await fs.stat(target))),
  }
}
