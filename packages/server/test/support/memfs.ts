/**
 * An in-memory file system for deterministic tests of the read-only layer: files have inodes, a rename
 * moves the inode, an open handle keeps reading its inode after the path is replaced (as a real descriptor
 * does), and appends grow the inode in place. Only the read side is exposed as a `ReadFs`.
 */
import { dirname, resolve } from 'node:path'
import type { ReadFs, ReadHandle, StatLike } from '../../src/fs/readonly.ts'

interface Node {
  ino: number
  data: Buffer
  mtimeMs: number
}

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
}

export class MemFs {
  readonly #files = new Map<string, Node>()
  readonly #dirs = new Set<string>()
  #nextIno = 1
  #clock = 1
  /** Called between a handle's open and its read: lets a test replace the file mid-read. */
  onOpen: ((path: string) => void) | null = null

  mkdir(path: string): void {
    for (let dir = resolve(path); !this.#dirs.has(dir); dir = dirname(dir)) {
      this.#dirs.add(dir)
      if (dir === dirname(dir)) break
    }
  }

  /** Create or replace a file (a new inode, as Ratchet's rename-replace gives). */
  write(path: string, data: string | Buffer): void {
    this.mkdir(dirname(path))
    this.#files.set(resolve(path), { ino: this.#nextIno++, data: Buffer.from(data), mtimeMs: this.#clock++ })
  }

  /** Append in place (the same inode). */
  append(path: string, data: string | Buffer): void {
    const node = this.#files.get(resolve(path))
    if (node === undefined) {
      this.write(path, data)
      return
    }
    node.data = Buffer.concat([node.data, Buffer.from(data)])
    node.mtimeMs = this.#clock++
  }

  rename(from: string, to: string): void {
    const node = this.#files.get(resolve(from))
    if (node === undefined) throw enoent(from)
    this.#files.delete(resolve(from))
    this.#files.set(resolve(to), node)
  }

  unlink(path: string): void {
    this.#files.delete(resolve(path))
  }

  exists(path: string): boolean {
    return this.#files.has(resolve(path))
  }

  #stat(node: Node | null): StatLike {
    return {
      size: node?.data.length ?? 0,
      mtimeMs: node?.mtimeMs ?? 0,
      ino: node?.ino ?? 0,
      isFile: () => node !== null,
      isDirectory: () => node === null,
    }
  }

  readonly fs: ReadFs = {
    readFile: async (path) => {
      const node = this.#files.get(resolve(path))
      if (node === undefined) throw enoent(path)
      return Buffer.from(node.data)
    },
    open: async (path) => {
      const node = this.#files.get(resolve(path))
      if (node === undefined) throw enoent(path)
      this.onOpen?.(resolve(path))
      const handle: ReadHandle = {
        read: async (buffer, offset, length, position) => {
          const slice = node.data.subarray(position, position + length)
          slice.copy(buffer, offset)
          return { bytesRead: slice.length }
        },
        stat: async () => this.#stat(node),
        close: async () => {},
      }
      return handle
    },
    readdir: async (path) => {
      const dir = resolve(path)
      if (!this.#dirs.has(dir)) throw enoent(path)
      const names = new Set<string>()
      for (const file of this.#files.keys()) if (dirname(file) === dir) names.add(file.slice(dir.length + 1))
      for (const sub of this.#dirs) if (dirname(sub) === dir && sub !== dir) names.add(sub.slice(dir.length + 1))
      return [...names]
    },
    stat: async (path) => {
      const absolute = resolve(path)
      const node = this.#files.get(absolute)
      if (node !== undefined) return this.#stat(node)
      if (this.#dirs.has(absolute)) return this.#stat(null)
      throw enoent(path)
    },
    realpath: async (path) => {
      const absolute = resolve(path)
      if (this.#files.has(absolute) || this.#dirs.has(absolute)) return absolute
      throw enoent(path)
    },
  }
}
