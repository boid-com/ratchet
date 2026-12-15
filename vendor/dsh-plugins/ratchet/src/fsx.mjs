/**
 * File helpers: atomic writes, JSON, exclusive create, recursive remove, directories, SHA-256.
 *
 * Everything here is synchronous: the supervisor is the single writer of its state, and a synchronous
 * write cannot interleave with the timers and child-process events of the same process.
 *
 * Expected failures (a missing or unparseable file, an unsafe removal) are RatchetErrors. Anything else
 * the operating system reports (permissions, a full disk) propagates as the original error.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { RatchetError } from './errors.mjs'

const TEMP_NAME = /^\..*\.tmp-\d+-[0-9a-f]{12}$/
const HASH_CHUNK_BYTES = 1 << 20
/** Errors from link(2) that mean "this filesystem has no hard links", not "the target exists". */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES'])
/** Errors from fsync on a directory that mean "not supported here"; the rename itself already happened. */
const DIR_FSYNC_UNSUPPORTED = new Set(['EISDIR', 'EINVAL', 'EPERM', 'EACCES', 'ENOTSUP', 'EBADF'])
/** Errors from rm that a chmod of the tree can cure. */
const RM_RETRYABLE = new Set(['EACCES', 'EPERM', 'ENOTEMPTY', 'EBUSY'])
/** Errors from open(O_NOFOLLOW) when the final path component is a symbolic link. */
const SYMLINK_REFUSED = new Set(['ELOOP', 'EMLINK', 'EFTYPE'])

/**
 * SHA-256 of a string (UTF-8) or of bytes.
 * @param {string | Uint8Array} data
 * @returns {string} lower-case hex digest
 */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * SHA-256 of a file's content, read in chunks so the file is never held in memory whole.
 * @param {string} file
 * @returns {string} lower-case hex digest
 * @throws {RatchetError} `E_FILE_MISSING` when the file does not exist
 */
export function sha256File(file) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') throw new RatchetError('E_FILE_MISSING', `file not found: ${file}`, { file })
    throw error
  }
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) break
      hash.update(buffer.subarray(0, n))
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

/**
 * Whether a directory-entry name is one of this module's temporary files (left behind only by a crash
 * between write and rename). Listings of state directories should skip such names.
 * @param {string} name a base name, not a path
 * @returns {boolean}
 */
export function isTempName(name) {
  return TEMP_NAME.test(name)
}

/**
 * Create a directory and its missing ancestors.
 * @param {string} dir
 * @returns {string} `dir`
 */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Flush a directory's entry table to disk so a rename or create inside it survives a power loss.
 * Filesystems that cannot fsync a directory are tolerated.
 * @param {string} dir
 * @returns {void}
 */
export function fsyncDir(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch (error) {
    if (!DIR_FSYNC_UNSUPPORTED.has(error.code)) throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * The temporary path used to stage a write of `file`: a hidden name in the same directory, so the final
 * rename never crosses a filesystem. The name never ends in the target's extension.
 * @param {string} file
 * @returns {string}
 */
function tempPathFor(file) {
  const base = basename(file).slice(0, 96)
  return join(dirname(file), `.${base}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
}

/**
 * First half of an atomic write: write `data` to a new temporary file beside `file` and fsync it. The
 * target is untouched until `commitWrite`. Missing parent directories are created.
 *
 * @param {string} file final path
 * @param {string | Uint8Array} data content (a string is written as UTF-8)
 * @param {{ mode?: number }} [options] permission bits of the new file (default 0o644)
 * @returns {{ file: string, temp: string }} handle for `commitWrite` or `discardWrite`
 */
export function stageWrite(file, data, { mode = 0o644 } = {}) {
  ensureDir(dirname(file))
  const temp = tempPathFor(file)
  let fd
  try {
    fd = openSync(temp, 'wx', mode)
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    removeFile(temp)
    throw error
  }
  return { file, temp }
}

/**
 * Second half of an atomic write: rename the staged temporary file over the target and fsync the
 * directory. Readers see either the old content or the new, never a mixture.
 * @param {{ file: string, temp: string }} staged from `stageWrite`
 * @returns {void}
 */
export function commitWrite(staged) {
  try {
    renameSync(staged.temp, staged.file)
  } catch (error) {
    removeFile(staged.temp)
    throw error
  }
  fsyncDir(dirname(staged.file))
}

/**
 * Abandon a staged write, removing its temporary file.
 * @param {{ file: string, temp: string }} staged from `stageWrite`
 * @returns {void}
 */
export function discardWrite(staged) {
  removeFile(staged.temp)
}

/**
 * Write a file atomically: temporary file in the same directory, fsync, rename, fsync of the directory.
 * Missing parent directories are created.
 * @param {string} file
 * @param {string | Uint8Array} data content (a string is written as UTF-8)
 * @param {{ mode?: number }} [options] permission bits of the new file (default 0o644)
 * @returns {void}
 */
export function writeAtomic(file, data, options) {
  commitWrite(stageWrite(file, data, options))
}

/**
 * The exact text `writeJson` stores for a value: two-space indentation and one trailing newline.
 * @param {unknown} value
 * @returns {string}
 */
export function jsonText(value) {
  const text = JSON.stringify(value, null, 2)
  if (text === undefined) throw new TypeError('jsonText: value is not serializable as JSON')
  return `${text}\n`
}

/**
 * Parse JSON text, tolerating a leading byte-order mark.
 * @param {string} text
 * @param {string} [label] what the text is, for the error message (usually a file path)
 * @returns {unknown}
 * @throws {RatchetError} `E_JSON_INVALID` when the text is not valid JSON
 */
export function parseJson(text, label = 'JSON text') {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  try {
    return JSON.parse(body)
  } catch (error) {
    throw new RatchetError('E_JSON_INVALID', `${label}: invalid JSON: ${error.message}`, { label }, { cause: error })
  }
}

/**
 * Read a text file as UTF-8.
 * @param {string} file
 * @returns {string}
 * @throws {RatchetError} `E_FILE_MISSING` when the file does not exist
 */
export function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new RatchetError('E_FILE_MISSING', `file not found: ${file}`, { file })
    throw error
  }
}

/**
 * Read a text file as UTF-8, or return `null` when it does not exist.
 * @param {string} file
 * @returns {string | null}
 */
export function readTextIfExists(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Read and parse a JSON file.
 * @param {string} file
 * @returns {unknown}
 * @throws {RatchetError} `E_FILE_MISSING` when absent, `E_JSON_INVALID` when unparseable
 */
export function readJson(file) {
  return parseJson(readText(file), file)
}

/**
 * Read and parse a JSON file, or return `fallback` when the file does not exist.
 * @param {string} file
 * @param {unknown} [fallback] returned when the file is absent (default `null`)
 * @returns {unknown}
 * @throws {RatchetError} `E_JSON_INVALID` when the file exists but is unparseable
 */
export function readJsonIfExists(file, fallback = null) {
  const text = readTextIfExists(file)
  return text === null ? fallback : parseJson(text, file)
}

/**
 * Write a value as JSON, atomically (see `writeAtomic` and `jsonText`).
 * @param {string} file
 * @param {unknown} value
 * @returns {void}
 */
export function writeJson(file, value) {
  writeAtomic(file, jsonText(value))
}

/**
 * Create a file only if nothing exists at that path. The content is complete the moment the file becomes
 * visible: it is written and fsynced under a temporary name and then hard-linked into place, which fails
 * if the target exists. On a filesystem without hard links it falls back to an exclusive open.
 *
 * @param {string} file
 * @param {string | Uint8Array} [data] content (default empty)
 * @param {{ mode?: number }} [options] permission bits of the new file (default 0o644)
 * @returns {boolean} true when this call created the file, false when something already existed there
 */
export function createExclusive(file, data = '', options) {
  const staged = stageWrite(file, data, options)
  try {
    linkSync(staged.temp, file)
  } catch (error) {
    if (error.code === 'EEXIST') return false
    if (!LINK_UNSUPPORTED.has(error.code)) throw error
    return createExclusiveByOpen(file, data, options)
  } finally {
    discardWrite(staged)
  }
  fsyncDir(dirname(file))
  return true
}

/**
 * Exclusive create through `open(O_CREAT | O_EXCL)`, for filesystems without hard links.
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {{ mode?: number }} [options]
 * @returns {boolean} true when created, false when the path already existed
 */
function createExclusiveByOpen(file, data, { mode = 0o644 } = {}) {
  let fd
  try {
    fd = openSync(file, 'wx', mode)
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  fsyncDir(dirname(file))
  return true
}

/**
 * Append to a file with a single write call, creating the file and its directory when missing.
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {{ fsync?: boolean }} [options] fsync the file after the write (default false)
 * @returns {number} bytes appended
 */
export function appendFile(file, data, { fsync = false } = {}) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  ensureDir(dirname(file))
  const fd = openSync(file, 'a')
  try {
    let written = 0
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written)
    if (fsync) fsyncSync(fd)
    return written
  } finally {
    closeSync(fd)
  }
}

/**
 * Copy a file to a destination that becomes visible only when complete (copy to a temporary name beside
 * the destination, then rename). Missing parent directories are created.
 * @param {string} source
 * @param {string} destination
 * @returns {void}
 * @throws {RatchetError} `E_FILE_MISSING` when the source does not exist
 */
export function copyFile(source, destination) {
  ensureDir(dirname(destination))
  const temp = tempPathFor(destination)
  try {
    copyFileSync(source, temp)
    renameSync(temp, destination)
  } catch (error) {
    removeFile(temp)
    if (error.code === 'ENOENT' && !exists(source)) {
      throw new RatchetError('E_FILE_MISSING', `file not found: ${source}`, { file: source })
    }
    throw error
  }
}

/**
 * Read at most `maxBytes` bytes from a regular file. Use it for files an agent wrote: their
 * size is not under the supervisor's control, and the path may be a symbolic link, a FIFO or a device
 * placed there to make the supervisor read something else or block forever. Only a regular file that is
 * not reached through a final symbolic link is read, and opening never blocks.
 *
 * @param {string} file
 * @param {number} maxBytes
 * @param {number} [from] byte offset, or a negative offset relative to the file end
 * @returns {{ data: Buffer, size: number, truncated: boolean } | null} the bytes read, the file's full
 *   size, and whether the file is longer than what was read; `null` when the file does not exist
 * @throws {RatchetError} `E_FILE_NOT_REGULAR` when the path is a symbolic link, directory, FIFO, socket or
 *   device
 */
export function readFileLimited(file, maxBytes, from = 0) {
  if (!Number.isSafeInteger(from)) throw new TypeError('readFileLimited: from must be an integer byte offset')
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError('readFileLimited: maxBytes must be a non-negative integer')
  const notRegular = () => new RatchetError('E_FILE_NOT_REGULAR', `not a regular file: ${file}`, { file })
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (SYMLINK_REFUSED.has(error.code) || error.code === 'ENXIO' || error.code === 'EOPNOTSUPP') throw notRegular()
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw notRegular()
    const size = stat.size
    const start = from < 0 ? Math.max(0, size + from) : Math.min(size, from)
    const buffer = Buffer.allocUnsafe(Math.min(size - start, maxBytes))
    let offset = 0
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, start + offset)
      if (n === 0) break
      offset += n
    }
    return { data: buffer.subarray(0, offset), size, truncated: size > offset }
  } finally {
    closeSync(fd)
  }
}

/**
 * What kind of directory entry a path is, without following a final symbolic link.
 * @param {string} path
 * @returns {'file' | 'dir' | 'symlink' | 'other' | null} `null` when nothing exists at the path
 */
export function fileType(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isFile()) return 'file'
  if (stat.isDirectory()) return 'dir'
  return 'other'
}

/**
 * Whether a directory entry exists at the path (a dangling symbolic link counts as existing).
 * @param {string} path
 * @returns {boolean}
 */
export function exists(path) {
  return fileType(path) !== null
}

/**
 * Whether the path is a regular file (not a symbolic link to one).
 * @param {string} path
 * @returns {boolean}
 */
export function isFile(path) {
  return fileType(path) === 'file'
}

/**
 * Whether the path is a directory (not a symbolic link to one).
 * @param {string} path
 * @returns {boolean}
 */
export function isDirectory(path) {
  return fileType(path) === 'dir'
}

/**
 * Names in a directory, sorted by code unit; an empty list when the directory does not exist.
 * @param {string} dir
 * @returns {string[]}
 */
export function listDir(dir) {
  try {
    return readdirSync(dir).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

/**
 * Every non-directory entry below a directory, as sorted POSIX-style paths relative to it. Symbolic links
 * are listed and never followed. An empty list when the directory does not exist.
 * @param {string} dir
 * @returns {string[]}
 */
export function walkFiles(dir) {
  const out = []
  const visit = (abs, rel) => {
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT' && rel === '') return
      throw error
    }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) visit(join(abs, entry.name), childRel)
      else out.push(childRel)
    }
  }
  visit(dir, '')
  return out.sort()
}

/**
 * Create a new, uniquely named directory inside `parent` (created when missing).
 * @param {string} parent
 * @param {string} [prefix] start of the new directory's name
 * @returns {string} absolute path of the new directory
 */
export function makeTempDir(parent, prefix = 'tmp-') {
  ensureDir(parent)
  return mkdtempSync(join(resolve(parent), prefix))
}

/**
 * Remove one file or symbolic link.
 * @param {string} file
 * @returns {boolean} true when something was removed, false when nothing existed there
 */
export function removeFile(file) {
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Refuse to recursively remove anything that could not plausibly be a directory ratchet created.
 * @param {string} target
 * @returns {string} the resolved absolute path
 * @throws {RatchetError} `E_UNSAFE_REMOVE`
 */
function assertRemovable(target) {
  const refuse = (why) => new RatchetError('E_UNSAFE_REMOVE', `refusing to remove ${JSON.stringify(target)}: ${why}`, { target })
  if (typeof target !== 'string' || target === '') throw refuse('not a path')
  if (!isAbsolute(target)) throw refuse('the path is not absolute')
  const abs = resolve(target)
  const { root } = parse(abs)
  if (abs === root) throw refuse('it is the filesystem root')
  if (dirname(abs) === root) throw refuse('it is a top-level directory')
  if (abs === resolve(homedir())) throw refuse('it is the home directory')
  return abs
}

/**
 * Give the owner full access to every directory of a tree so its entries can be unlinked. Symbolic links
 * are never followed. Best effort: a directory that cannot be changed is left for `rm` to report.
 * @param {string} abs
 * @returns {void}
 */
function makeTreeRemovable(abs) {
  let stat
  try {
    stat = lstatSync(abs)
  } catch {
    return
  }
  if (!stat.isDirectory()) return
  try {
    chmodSync(abs, 0o700)
  } catch {
    return
  }
  let entries
  try {
    entries = readdirSync(abs, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isDirectory()) makeTreeRemovable(join(abs, entry.name))
  }
}

/**
 * Remove a file or a whole directory tree. Missing paths are fine. Symbolic links are removed, never
 * followed. Read-only directories inside the tree (which agents and build tools do create) are made
 * writable and removed too.
 *
 * @param {string} target absolute path
 * @returns {void}
 * @throws {RatchetError} `E_UNSAFE_REMOVE` for a relative path, the filesystem root, a top-level
 *   directory or the home directory
 */
export function removeRecursive(target) {
  const abs = assertRemovable(target)
  const options = { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }
  try {
    rmSync(abs, options)
    return
  } catch (error) {
    if (!RM_RETRYABLE.has(error.code)) throw error
  }
  makeTreeRemovable(abs)
  rmSync(abs, options)
}

/**
 * Make a directory exist and be empty, removing whatever was there.
 * @param {string} dir absolute path
 * @returns {string} `dir`
 */
export function emptyDir(dir) {
  removeRecursive(dir)
  return ensureDir(dir)
}

/**
 * The real path of a location that may not exist yet: the deepest existing ancestor is resolved through
 * symbolic links (and to its on-disk spelling), and the missing remainder is appended unchanged.
 * @param {string} path absolute or relative to the current directory
 * @returns {string} absolute path
 */
export function realpathAllowMissing(path) {
  let current = resolve(path)
  const missing = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    const parent = dirname(current)
    if (parent === current) return resolve(path)
    missing.push(basename(current))
    current = parent
  }
}
