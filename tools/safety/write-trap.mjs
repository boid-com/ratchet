/**
 * Preload (`node --import ./tools/safety/write-trap.mjs`): every file-system call that could change
 * something under `RATCHET_UI_WRITE_TRAP` (a colon-separated list of directories) throws instead, and is
 * reported on stderr as `WRITE-TRAP <operation> <path>` (TESTING §4.1: no writes when observing).
 *
 * It wraps `node:fs`, `node:fs/promises` and the `fs.promises` object, for the write-like operations, and
 * `open` with a flag other than read-only.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'

const roots = (process.env.RATCHET_UI_WRITE_TRAP ?? '')
  .split(':')
  .filter((r) => r !== '')
  .map((r) => resolve(r))

const inside = (path) => {
  if (typeof path !== 'string' && !(path instanceof URL) && !Buffer.isBuffer(path)) return false
  const abs = resolve(path instanceof URL ? path.pathname : String(path))
  return roots.some((r) => abs === r || abs.startsWith(`${r}/`))
}

const WRITES = [
  'writeFile',
  'appendFile',
  'mkdir',
  'rm',
  'rmdir',
  'unlink',
  'rename',
  'copyFile',
  'cp',
  'symlink',
  'link',
  'chmod',
  'chown',
  'lchown',
  'utimes',
  'lutimes',
  'truncate',
  'mkdtemp',
]
const readOnlyFlag = (flags) =>
  flags === undefined || flags === 'r' || flags === 'rs' || flags === 0 || flags === fs.constants.O_RDONLY

function trap(op, path) {
  const message = `WRITE-TRAP ${op} ${String(path)}`
  process.stderr.write(`${message}\n`)
  const error = new Error(message)
  error.code = 'EROFS'
  return error
}

function wrap(target, name, kind) {
  const original = target[name]
  if (typeof original !== 'function') return
  target[name] = function trapped(...args) {
    const paths =
      name === 'rename' || name === 'copyFile' || name === 'cp' || name === 'link' || name === 'symlink'
        ? [args[0], args[1]]
        : [args[0]]
    if (paths.some(inside)) {
      const error = trap(name, paths.find(inside))
      if (kind === 'callback' && typeof args.at(-1) === 'function') return void args.at(-1)(error)
      if (kind === 'promise') return Promise.reject(error)
      throw error
    }
    return original.apply(this, args)
  }
}

if (roots.length > 0) {
  for (const name of WRITES) {
    wrap(fs, name, 'callback')
    wrap(fs, `${name}Sync`, 'sync')
    wrap(fsp, name, 'promise')
    wrap(fs.promises, name, 'promise')
  }
  for (const [target, name, kind] of [
    [fs, 'open', 'callback'],
    [fs, 'openSync', 'sync'],
    [fsp, 'open', 'promise'],
    [fs.promises, 'open', 'promise'],
    [fs, 'createWriteStream', 'sync'],
  ]) {
    const original = target[name]
    target[name] = function trapped(path, flags, ...rest) {
      const opts = name === 'createWriteStream' ? flags : undefined
      const flag = name === 'createWriteStream' ? (opts?.flags ?? 'w') : flags
      if (inside(path) && !readOnlyFlag(flag)) {
        const error = trap(name, path)
        if (kind === 'callback' && typeof rest.at(-1) === 'function') return void rest.at(-1)(error)
        if (kind === 'promise') return Promise.reject(error)
        throw error
      }
      return original.call(this, path, flags, ...rest)
    }
  }
  syncBuiltinESMExports()
}
