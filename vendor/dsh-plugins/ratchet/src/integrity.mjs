/**
 * The integrity manifest of DESIGN.md section 9.6: tamper evidence for the files the supervisor and the
 * CLI write.
 *
 * `integrity.json` holds, for each covered file, the SHA-256 that was last written through this module,
 * and the byte length and SHA-256 of the current journal file:
 *
 *   {
 *     "version": 1,
 *     "files": { "config.json": "<sha256>", "tasks/T0001.json": "<sha256>", "/abs/overlay.yml": "<sha256>" },
 *     "journal": { "bytes": 1234, "sha256": "<sha256>", "seq": 17 },
 *     "pending": null | { "path": "tasks/T0001.json", "sha256": "<sha256>" | null }
 *                     | { "path": "journal/journal.jsonl", "bytes": 1300, "sha256": "<sha256>", "seq": 18 }
 *   }
 *
 * Keys are paths relative to the state directory (POSIX separators), or absolute paths for covered files
 * outside it (a `dsh` runner's patch file).
 *
 * **Sealed write.** Every write to a covered file: record `pending` for the new content, rename the new
 * file into place, then move `pending` into the entry. A crash leaves the file with either its old or
 * its pending content, and verification accepts exactly those two for the pending path. A pending
 * `sha256` of null stands for a removal. No entry is ever computed from the disk content of a file this
 * module did not itself just write; the one exception is `trust`, which is the human saying so.
 *
 * **Covered set.** Every file with an entry (whatever was written through `write`), and in addition these
 * locations, where a file that exists without an entry is a violation: `config.json`, `goal.lock.json`,
 * `DECISIONS.md`, `LESSONS.md`, `state.json`, every `tasks/*.json`, every `escalations/*.json`, every
 * `requests/*.json` (FLOW.md F1), every `rulings/*.json` (FLOW.md F7), `areas.json` (FLOW.md F3), `links.json` (FLOW.md F14), the `heldout/` tree. Every file named in a `dsh` runner's `patches` and the receipt named by every
 * `accepted.receipt` must have an entry. The current journal file is covered by length and hash.
 *
 * **Operator files** (section 9.6). Every sealed write of a key in `copyKeys()` (`config.json`,
 * `LESSONS.md`, `DECISIONS.md`) also writes its content to `sealed/<key>`. With `restoreKeys()` non-empty
 * (`limits.onOperatorEdit: "restore"`), a verification whose every violation is such a key, modified,
 * removed or created outside ratchet, and whose sealed copy has the hash of the manifest entry, sets the
 * edited file aside under `set-aside/`, puts the sealed content back, reports the result as passing and
 * calls `onRestore([{ path, setAside }])` after leaving the manifest's critical section.
 *
 * **Concurrency.** The manifest is shared by the supervisor and by CLI commands that run without the
 * supervisor lock, so every read-modify-write of it, the journal append included, happens inside one
 * short file mutex and starts from the manifest on disk.
 *
 * Everything here is synchronous.
 */
import { isObject } from './records.mjs'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { RatchetError } from './errors.mjs'
import {
  appendFile, exists, fileType, isTempName, jsonText, listDir, parseJson, readTextIfExists, realpathAllowMissing, removeFile,
  removeRecursive, sha256, sha256File, stageWrite, walkFiles,
} from './fsx.mjs'
import { lastJournalSeq } from './journal.mjs'
import { withFileMutex } from './lock.mjs'
import { isInside } from './paths.mjs'

/** Version of the manifest format. */
export const MANIFEST_VERSION = 1

const EMPTY_SHA256 = sha256('')
const HEX64 = /^[0-9a-f]{64}$/
const NOT_A_FILE = 'not-a-file'
/** FLOW.md F17.1: the key of a task record, whose sealed copy is `sealed/tasks__<name>`. */
const TASK_KEY = /^tasks\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\.json)$/
const READ_CHUNK_BYTES = 1 << 20

/**
 * The patch files of every `dsh` runner in a configuration: files the manifest must cover.
 * @param {{ runners?: Record<string, { preset?: string, patches?: string[] }> }} config validated config
 * @returns {string[]} absolute paths, without duplicates
 */
export function dshPatchFiles(config) {
  const files = new Set()
  for (const runner of Object.values(config?.runners ?? {})) {
    if (runner?.preset !== 'dsh') continue
    for (const patch of runner.patches ?? []) files.add(patch)
  }
  return [...files]
}

/**
 * @param {unknown} entry
 * @returns {boolean} whether the value is a journal state `{ bytes, sha256, seq }`
 */
function isJournalState(entry) {
  return isObject(entry) && Number.isInteger(entry.bytes) && entry.bytes >= 0 && typeof entry.sha256 === 'string'
    && HEX64.test(entry.sha256) && Number.isInteger(entry.seq) && entry.seq >= 0
}

/**
 * Build the integrity helpers of one state directory. This is `ctx.integrity`.
 *
 * | Helper | Does |
 * |---|---|
 * | `write(file, data, { mode })` | sealed write of text or bytes; returns the SHA-256 |
 * | `writeJson(file, value)` | sealed write of `fsx.jsonText(value)` |
 * | `update(file, fn)` | sealed read-modify-write in one critical section: `fn(currentBytes or null)` returns the new content, or `undefined` to leave the file alone; refuses a file whose content is not what the manifest says |
 * | `updateJson(file, fn, { fallback })` | the same for a JSON file: `fn(value)` returns the new value or `undefined` |
 * | `remove(file)` | sealed removal; returns whether the file existed |
 * | `removeTree(dir)` | sealed removal of every covered file under a directory, then the directory |
 * | `verify({ restore, asked })` | `{ ok, paths, violations: [{ path, reason }], restored? }`; reasons: `modified`, `missing`, `unsealed`, `not-a-file`, `corrupt`; `restored` lists the operator files put back (section 9.6; not with `restore: false`); `asked` (FLOW.md F19, `ratchet restore`): state.json and the task records that keep a copy are put back whatever `limits.onOutsideEdit` says and however often, the operator files as `limits.onOperatorEdit` says |
 * | `refreshCopies()`, `sealedContent(file)` | keep the sealed copies of the operator files; read a covered file as ratchet sealed it |
 * | `sealedBytes(file)` | the file's bytes when it is on disk exactly as ratchet sealed it, else null (FLOW.md F1.5: a request record is trusted only then, and parsed from these very bytes) |
 * | `trust()` | re-seal from disk (the human vouches for the files as they are) |
 * | `covers(file)` | whether the manifest has an entry for the file |
 * | `manifest()` | a copy of the manifest, for `doctor` and tests |
 * | `journalAppend(makeLine, { rotateAbove, rotate })` | used by the journal: assign the next `seq`, append one line, keep the journal entry current |
 *
 * @param {object} options
 * @param {object} options.paths `ctx.paths`
 * @param {() => string[]} [options.patchFiles] the absolute paths the configuration names as `dsh` runner
 *   patches (see `dshPatchFiles`)
 * @param {() => string[]} [options.readOnlyKeys] keys kept at mode 0444 by every sealed write
 * @param {() => string[]} [options.copyKeys] keys whose sealed writes also keep a copy under `sealed/`
 * @param {() => string[]} [options.restoreKeys] keys a verification restores from that copy instead of
 *   reporting them (section 9.6, `limits.onOperatorEdit: "restore"`)
 * @param {() => boolean} [options.copyTasks] FLOW.md F17.1: task records keep a sealed copy too
 *   (`limits.onOutsideEdit: "restore"`)
 * @param {((key: string) => boolean) | null} [options.restoreKey] FLOW.md F17.1: whether a key is restored
 *   from its copy (default: it is one of `restoreKeys()`)
 * @param {(key: string) => boolean} [options.restoreAllowed] FLOW.md F17.1: whether a key may be restored
 *   once more (false: it was put back too often lately, and the verification reports it instead)
 * @param {(restored: { path: string, setAside: string | null }[]) => void} [options.onRestore] called after
 *   a verification restored files, outside the manifest's critical section
 * @param {() => string} [options.stamp] the timestamp in a set-aside file's name (ISO)
 * @param {() => void} [options.confirm] called before every sealed write, update, removal and `trust`;
 *   it throws to refuse the write. The context passes the supervisor lock's `confirm` here, so no
 *   covered file is written by a process that has lost the lock (section 9.1). Journal appends are not
 *   guarded: a process that lost the lock must still be able to say so
 * @returns {Readonly<Record<string, Function>>}
 */
export function createIntegrity({
  paths, patchFiles = () => [], confirm = () => {}, readOnlyKeys = () => [],
  copyKeys = () => [], restoreKeys = () => [], onRestore = () => {}, stamp = () => new Date().toISOString(),
  copyTasks = () => false, restoreKey = null, restoreAllowed = () => true,
}) {
  const restorableKey = restoreKey ?? ((key) => restoreKeys().includes(key))
  const manifestFile = paths.integrity()
  const mutexFile = `${manifestFile}.mutex`
  const journalFile = paths.journal()
  const JOURNAL_KEY = 'journal/journal.jsonl'
  /** The journal as this process last left it: `{ bytes, sha256, hash }`, `hash` positioned at `bytes`. */
  let journalCache = null

  const stateReal = () => realpathAllowMissing(paths.stateDir)

  /**
   * The manifest key of a file: its path relative to the state directory, or its absolute path when it
   * lies outside. The directory part is resolved through symbolic links; the final component is not.
   */
  function keyOf(file) {
    if (typeof file !== 'string' || !isAbsolute(file)) throw new TypeError(`integrity: not an absolute path: ${JSON.stringify(file)}`)
    const abs = join(realpathAllowMissing(dirname(resolve(file))), basename(file))
    const root = stateReal()
    if (abs !== root && isInside(root, abs)) return relative(root, abs).split(sep).join('/')
    return abs
  }

  const fileOf = (key) => (key.startsWith('/') ? key : join(stateReal(), ...key.split('/')))

  /** Keys that are never sealed as ordinary files. */
  const reserved = () => new Set([keyOf(manifestFile), keyOf(mutexFile), keyOf(paths.lock()), JOURNAL_KEY, '__proto__'])

  function sealableKey(file) {
    const key = keyOf(file)
    if (reserved().has(key)) {
      throw new RatchetError('E_INTEGRITY_PATH', `${key} is managed by ratchet itself and cannot be written as a covered file`, { path: key })
    }
    return key
  }

  /** @returns {string | null} SHA-256 of a regular file, null when nothing is there, `not-a-file` otherwise */
  function contentHash(file) {
    const kind = fileType(file)
    if (kind === null) return null
    if (kind !== 'file') return NOT_A_FILE
    return sha256File(file)
  }

  const freshManifest = () => ({ version: MANIFEST_VERSION, files: {}, journal: null, pending: null })

  /** The sealed copy of an operator file (and, FLOW.md F17.1, of a task record), or null for a key that keeps none. */
  const copyOf = (key) => {
    if (copyKeys().includes(key) && !key.startsWith('/') && !key.includes('/')) return paths.sealedCopy(key)
    const task = TASK_KEY.exec(key)
    return task !== null && copyTasks() ? paths.sealedCopy(`tasks__${task[1]}`) : null
  }

  /** Keep the sealed copy of a key in step with the content just sealed (section 9.6). */
  function writeCopy(key, bytes) {
    const copy = copyOf(key)
    if (copy === null) return
    const staged = stageWrite(copy, bytes)
    try {
      renameSync(staged.temp, staged.file)
    } catch (error) {
      removeFile(staged.temp)
      throw error
    }
  }

  /**
   * Read the manifest from disk. A missing manifest is an empty one (a new project). An unreadable one
   * is also treated as empty, and flagged: every covered file then counts as unsealed until `trust`.
   * @returns {{ manifest: { version: number, files: Record<string, string>, journal: object | null, pending: object | null }, corrupt: boolean }}
   */
  function loadManifest() {
    const text = readTextIfExists(manifestFile)
    if (text === null) return { manifest: freshManifest(), corrupt: false }
    let value
    try {
      value = JSON.parse(text)
    } catch {
      return { manifest: freshManifest(), corrupt: true }
    }
    const valid = isObject(value) && value.version === MANIFEST_VERSION && isObject(value.files)
      && Object.values(value.files).every((hash) => typeof hash === 'string' && HEX64.test(hash))
      && (value.journal === null || value.journal === undefined || isJournalState(value.journal))
      && (value.pending === null || value.pending === undefined || validPending(value.pending))
    if (!valid) return { manifest: freshManifest(), corrupt: true }
    const { bytes, sha256: hash, seq } = value.journal ?? {}
    return {
      manifest: {
        version: MANIFEST_VERSION,
        files: { ...value.files },
        journal: value.journal ? { bytes, sha256: hash, seq } : null,
        pending: value.pending ? { ...value.pending } : null,
      },
      corrupt: false,
    }
  }

  function validPending(pending) {
    if (!isObject(pending) || typeof pending.path !== 'string' || pending.path === '') return false
    if (pending.path === JOURNAL_KEY) return isJournalState(pending)
    return pending.sha256 === null || (typeof pending.sha256 === 'string' && HEX64.test(pending.sha256))
  }

  /** Write the manifest: temporary file, fsync, rename. */
  function saveManifest(manifest) {
    const files = {}
    for (const key of Object.keys(manifest.files).sort()) files[key] = manifest.files[key]
    const staged = stageWrite(manifestFile, jsonText({ version: MANIFEST_VERSION, files, journal: manifest.journal, pending: manifest.pending }))
    try {
      renameSync(staged.temp, staged.file)
    } catch (error) {
      removeFile(staged.temp)
      throw error
    }
  }

  /** @returns {{ bytes: number, sha256: string, kind: 'file' | 'absent' | 'other' }} the journal file as it is on disk */
  function journalOnDisk() {
    const kind = fileType(journalFile)
    if (kind === null) return { bytes: 0, sha256: EMPTY_SHA256, kind: 'absent' }
    if (kind !== 'file') return { bytes: -1, sha256: '', kind: 'other' }
    return { bytes: statSync(journalFile).size, sha256: sha256File(journalFile), kind: 'file' }
  }

  /**
   * Resolve a pending entry left by a crash: the file has either its pending content (the write
   * happened: take the pending hash) or anything else (keep the old entry; if the content is neither,
   * verification reports it). Changes only the manifest in memory.
   */
  function settle(manifest) {
    const { pending } = manifest
    if (pending === null) return
    manifest.pending = null
    if (pending.path === JOURNAL_KEY) {
      const disk = journalOnDisk()
      if (disk.bytes === pending.bytes && disk.sha256 === pending.sha256) {
        manifest.journal = { bytes: pending.bytes, sha256: pending.sha256, seq: pending.seq }
      }
      return
    }
    if (contentHash(fileOf(pending.path)) !== pending.sha256) return
    if (pending.sha256 === null) delete manifest.files[pending.path]
    else manifest.files[pending.path] = pending.sha256
  }

  /**
   * Run `fn(manifest)` inside the manifest's critical section, starting from the manifest on disk with
   * any leftover pending entry resolved.
   */
  function transact(fn) {
    return withFileMutex(mutexFile, () => {
      const { manifest } = loadManifest()
      settle(manifest)
      return fn(manifest)
    })
  }

  /** The three steps of a sealed write, inside a transaction. */
  function sealWrite(manifest, file, key, bytes, mode) {
    const digest = sha256(bytes)
    // Section 9.6, operator files: read-only on disk when limits.operatorFilesReadOnly is set, so an
    // editor or an agent's file tool cannot change them in place; this write replaces the file by a rename.
    const effective = mode ?? (readOnlyKeys().includes(key) ? 0o444 : undefined)
    const staged = stageWrite(file, bytes, effective === undefined ? undefined : { mode: effective })
    try {
      manifest.pending = { path: key, sha256: digest }
      saveManifest(manifest)
      renameSync(staged.temp, staged.file)
    } catch (error) {
      removeFile(staged.temp)
      throw error
    }
    manifest.files[key] = digest
    manifest.pending = null
    saveManifest(manifest)
    writeCopy(key, bytes)
    return digest
  }

  /** The three steps of a sealed removal, inside a transaction. */
  function sealRemove(manifest, file, key) {
    const present = exists(file)
    if (!present && !Object.hasOwn(manifest.files, key)) return false
    manifest.pending = { path: key, sha256: null }
    saveManifest(manifest)
    removeFile(file)
    delete manifest.files[key]
    manifest.pending = null
    saveManifest(manifest)
    const copy = copyOf(key)
    if (copy !== null) removeFile(copy)
    return present
  }

  const toBytes = (data, what) => {
    if (typeof data === 'string') return Buffer.from(data, 'utf8')
    if (data instanceof Uint8Array) return data
    throw new TypeError(`integrity.${what}: data must be a string or bytes`)
  }

  function write(file, data, { mode } = {}) {
    const key = sealableKey(file)
    const bytes = toBytes(data, 'write')
    confirm()
    return transact((manifest) => sealWrite(manifest, file, key, bytes, mode))
  }

  function writeJson(file, value) {
    return write(file, jsonText(value))
  }

  function update(file, fn) {
    const key = sealableKey(file)
    confirm()
    return transact((manifest) => {
      const kind = fileType(file)
      if (kind !== null && kind !== 'file') throw violationError([{ path: key, reason: NOT_A_FILE }])
      const current = kind === null ? null : readFileSync(file)
      const expected = Object.hasOwn(manifest.files, key) ? manifest.files[key] : null
      const actual = current === null ? null : sha256(current)
      if (actual !== expected) {
        throw violationError([{ path: key, reason: actual === null ? 'missing' : expected === null ? 'unsealed' : 'modified' }])
      }
      const next = fn(current)
      if (next === undefined) return undefined
      return sealWrite(manifest, file, key, toBytes(next, 'update'), undefined)
    })
  }

  function updateJson(file, fn, { fallback = null } = {}) {
    let result
    update(file, (current) => {
      const value = current === null ? structuredClone(fallback) : parseJson(current.toString('utf8'), file)
      const next = fn(value)
      result = next === undefined ? value : next
      return next === undefined ? undefined : jsonText(next)
    })
    return result
  }

  function remove(file) {
    const key = sealableKey(file)
    confirm()
    return transact((manifest) => sealRemove(manifest, file, key))
  }

  function removeTree(dir) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw new TypeError('integrity.removeTree: dir must be an absolute path')
    const prefix = `${keyOf(dir)}/`
    confirm()
    const keys = transact((manifest) => Object.keys(manifest.files).filter((key) => key.startsWith(prefix)))
    for (const key of keys) remove(fileOf(key))
    removeRecursive(dir)
    return keys.length
  }

  /** Keys of the files that exist in the locations where every file must have an entry. */
  function coveredKeysOnDisk() {
    const keys = []
    for (const file of [paths.config(), paths.goalLock(), paths.decisions(), paths.lessons(), paths.notes(), paths.state(), paths.areas(), paths.links()]) {
      if (exists(file)) keys.push(keyOf(file))
    }
    for (const dir of [paths.tasksDir(), paths.escalationsDir(), paths.requestsDir(), paths.rulingsDir(), paths.flakyDir()]) {
      for (const name of listDir(dir)) {
        if (name.endsWith('.json') && !isTempName(name)) keys.push(keyOf(join(dir, name)))
      }
    }
    // FLOW.md F4.1: the requirement audit's sealed runs (not the outputs beside them).
    const runs = join(paths.auditsDir(), 'requirements')
    for (const name of listDir(runs)) {
      if (/^[1-9]\d{0,8}\.json$/.test(name)) keys.push(keyOf(join(runs, name)))
    }
    // FLOW.md F9.3: the owner's remarks and their images.
    for (const name of listDir(paths.feedbackDir())) {
      if (!isTempName(name)) keys.push(keyOf(join(paths.feedbackDir(), name)))
    }
    const heldout = paths.heldoutDir()
    for (const rel of walkFiles(heldout)) {
      if (!isTempName(basename(rel))) keys.push(keyOf(join(heldout, ...rel.split('/'))))
    }
    return keys
  }

  /** Keys of the files that must have an entry: `dsh` runner patches and the receipts of accepted tasks. */
  function requiredKeys() {
    const keys = new Set()
    for (const file of patchFiles()) {
      if (typeof file === 'string' && isAbsolute(file)) keys.add(keyOf(file))
    }
    const tasksDir = paths.tasksDir()
    for (const name of listDir(tasksDir)) {
      if (!name.endsWith('.json') || isTempName(name)) continue
      let receipt
      try {
        receipt = JSON.parse(readFileSync(join(tasksDir, name), 'utf8'))?.accepted?.receipt
      } catch {
        // A task file that cannot be read as JSON names no receipt; its own hash is checked like any other.
        continue
      }
      if (typeof receipt !== 'string') continue
      try {
        keys.add(keyOf(paths.fromStateRel(receipt)))
      } catch {
        // A receipt path that leaves the state directory names no file of ours.
      }
    }
    return keys
  }

  function violationError(violations) {
    const list = violations.map((violation) => violation.path)
    return new RatchetError('E_INTEGRITY_VIOLATION', `integrity violation: ${violations.map((v) => `${v.path} (${v.reason})`).join(', ')}`, { paths: list, violations })
  }

  /**
   * What putting back one violated key would write: its sealed content (null: the key has no entry, and the
   * file goes), or null when it cannot be put back (no copy, or a copy that does not hash to the entry).
   * @returns {{ key: string, content: Buffer | null } | null}
   */
  function restorePlan(manifest, key, reason) {
    if (!['modified', 'missing', 'unsealed'].includes(reason)) return null
    const expected = Object.hasOwn(manifest.files, key) ? manifest.files[key] : null
    const copy = copyOf(key)
    if (copy === null) return null
    if (expected === null) return { key, content: null }
    if (fileType(copy) !== 'file') return null
    const content = readFileSync(copy)
    return sha256(content) === expected ? { key, content } : null
  }

  /**
   * Section 9.6: put back the sealed content of operator files edited outside ratchet, when those are
   * the only violations and every sealed copy matches its entry. Inside the critical section.
   *
   * `asked` (FLOW.md F19, `ratchet restore`): a person asked for it, so state.json and the task records are put
   * back from their copies whatever `limits.onOutsideEdit` says (the operator files only as
   * `limits.onOperatorEdit` says: a hand edit of them is often meant, and `trust` seals it), with no limit on
   * how often; those that cannot be stay violations. A damaged manifest vouches for nothing, and nothing is
   * put back from it.
   * @returns {{ path: string, setAside: string | null }[] | null} null when the violations stay
   */
  function restoreOperatorFiles(manifest, violations, { asked = false } = {}) {
    if (violations.length === 0) return null
    if (asked && violations.some((violation) => violation.reason === 'corrupt')) return null
    const plan = []
    for (const { path: key, reason } of violations) {
      // FLOW.md F17.1: the same file put back again and again within a short time is a real halt.
      const asks = asked && (restorableKey(key) || key === 'state.json' || TASK_KEY.test(key))
      const entry = asks || (restorableKey(key) && restoreAllowed(key)) ? restorePlan(manifest, key, reason) : null
      if (entry !== null) plan.push(entry)
      else if (!asked) return null
    }
    if (plan.length === 0) return null
    const at = String(stamp()).replace(/[:.]/g, '-')
    const restored = []
    for (const { key, content } of plan) {
      const file = fileOf(key)
      let setAside = null
      if (fileType(file) === 'file') {
        setAside = join(paths.setAsideDir(), `${key}.${at}`)
        const staged = stageWrite(setAside, readFileSync(file))
        try {
          renameSync(staged.temp, staged.file)
        } catch (error) {
          removeFile(staged.temp)
          throw error
        }
      }
      if (content === null) {
        removeFile(file)
      } else {
        const mode = readOnlyKeys().includes(key) ? 0o444 : undefined
        const staged = stageWrite(file, content, mode === undefined ? undefined : { mode })
        try {
          renameSync(staged.temp, staged.file)
        } catch (error) {
          removeFile(staged.temp)
          throw error
        }
      }
      restored.push({ path: key, setAside })
    }
    return restored
  }

  function verify({ restore = true, asked = false } = {}) {
    const result = withFileMutex(mutexFile, () => {
      const found = check()
      const violations = found.violations
      const restored = restore || asked ? restoreOperatorFiles(found.manifest, violations, { asked }) : null
      if (restored === null) return { ok: violations.length === 0, paths: violations.map((violation) => violation.path), violations }
      const again = check()
      return { ok: again.violations.length === 0, paths: again.violations.map((violation) => violation.path), violations: again.violations, restored }
    })
    if (result.restored !== undefined && result.restored.length > 0) onRestore(result.restored)
    return result
  }

  /** Compare the state directory with the manifest; inside the critical section. */
  function check() {
    const { manifest, corrupt } = loadManifest()
    const found = new Map()
    const flag = (key, reason) => {
      if (!found.has(key)) found.set(key, reason)
    }
    if (corrupt) flag(keyOf(manifestFile), 'corrupt')

    const pending = manifest.pending !== null && manifest.pending.path !== JOURNAL_KEY ? manifest.pending : null
    const required = requiredKeys()
    const keys = new Set([...Object.keys(manifest.files), ...coveredKeysOnDisk(), ...required])
    if (pending !== null) keys.add(pending.path)
    for (const key of keys) {
      const actual = contentHash(fileOf(key))
      const expected = Object.hasOwn(manifest.files, key) ? manifest.files[key] : null
      const matchesEntry = actual === expected
      const matchesPending = pending !== null && pending.path === key && actual === pending.sha256
      if (matchesEntry && actual === null && required.has(key)) flag(key, 'missing')
      if (matchesEntry || matchesPending) continue
      flag(key, actual === null ? 'missing' : actual === NOT_A_FILE ? NOT_A_FILE : expected === null ? 'unsealed' : 'modified')
    }

    const disk = journalOnDisk()
    const accepted = [manifest.journal ?? { bytes: 0, sha256: EMPTY_SHA256 }]
    if (manifest.pending !== null && manifest.pending.path === JOURNAL_KEY) accepted.push(manifest.pending)
    if (!accepted.some((state) => state.bytes === disk.bytes && state.sha256 === disk.sha256)) {
      flag(JOURNAL_KEY, disk.kind === 'absent' ? 'missing' : disk.kind === 'other' ? NOT_A_FILE : 'modified')
    }

    const violations = [...found]
      .map(([path, reason]) => ({ path, reason }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return { manifest, violations }
  }

  /**
   * Write the sealed copy of every operator file whose content is what the manifest says and whose copy
   * is missing or differs (tick step 3: projects sealed before copies existed).
   * @returns {string[]} the keys whose copy was written
   */
  function refreshCopies() {
    return withFileMutex(mutexFile, () => {
      const { manifest } = loadManifest()
      const written = []
      // FLOW.md F17.1: with task copies on, every sealed task record has one from the first verification.
      const taskKeys = copyTasks() ? Object.keys(manifest.files).filter((key) => TASK_KEY.test(key)) : []
      for (const key of [...copyKeys(), ...taskKeys]) {
        const copy = copyOf(key)
        const expected = Object.hasOwn(manifest.files, key) ? manifest.files[key] : null
        if (copy === null || expected === null) continue
        const file = fileOf(key)
        if (fileType(file) !== 'file') continue
        const bytes = readFileSync(file)
        if (sha256(bytes) !== expected) continue
        if (fileType(copy) === 'file' && sha256File(copy) === expected) continue
        writeCopy(key, bytes)
        written.push(key)
      }
      return written
    })
  }

  /**
   * The content of a covered file as ratchet sealed it (section 8.1: an edit made outside ratchet does
   * not reach a prompt): when the file differs from its entry and its sealed copy matches the entry, the
   * copy; otherwise the file as it is (an unsealed or unmatched file is reported by `verify`), or null
   * when there is none.
   * @param {string} file absolute path
   * @returns {Buffer | null}
   */
  function sealedContent(file) {
    const key = keyOf(file)
    const { manifest } = loadManifest()
    const expected = Object.hasOwn(manifest.files, key) ? manifest.files[key] : null
    const pending = manifest.pending !== null && manifest.pending.path === key ? manifest.pending.sha256 : undefined
    const bytes = fileType(file) === 'file' ? readFileSync(file) : null
    if (expected === null) return bytes
    if (bytes !== null) {
      const digest = sha256(bytes)
      if (digest === expected || digest === pending) return bytes
    }
    const copy = copyOf(key)
    if (copy !== null && fileType(copy) === 'file') {
      const sealed = readFileSync(copy)
      if (sha256(sealed) === expected) return sealed
    }
    return bytes
  }

  /**
   * The bytes of `file` when it is on disk exactly as ratchet sealed it (its manifest entry, or the sealed
   * write in progress), else null. Read under the manifest's mutex, so a concurrent sealed write is never
   * mistaken for an edit, and the caller parses the very bytes that were checked.
   * @param {string} file absolute path
   * @returns {Buffer | null}
   */
  function sealedBytes(file) {
    const key = keyOf(file)
    return withFileMutex(mutexFile, () => {
      const { manifest } = loadManifest()
      if (!Object.hasOwn(manifest.files, key) || fileType(file) !== 'file') return null
      const bytes = readFileSync(file)
      const digest = sha256(bytes)
      return digest === manifest.files[key] || (manifest.pending?.path === key && digest === manifest.pending.sha256) ? bytes : null
    })
  }

  function trust() {
    confirm()
    return withFileMutex(mutexFile, () => {
      const { manifest: old } = loadManifest()
      const files = {}
      const skip = reserved()
      for (const key of new Set([...Object.keys(old.files), ...coveredKeysOnDisk(), ...requiredKeys()])) {
        if (skip.has(key)) continue
        const hash = contentHash(fileOf(key))
        if (hash !== null && hash !== NOT_A_FILE) files[key] = hash
      }
      const disk = journalOnDisk()
      const journal = {
        bytes: disk.kind === 'file' ? disk.bytes : 0,
        sha256: disk.kind === 'file' ? disk.sha256 : EMPTY_SHA256,
        seq: Math.max(old.journal?.seq ?? 0, old.pending?.path === JOURNAL_KEY ? old.pending.seq : 0, lastJournalSeq(paths)),
      }
      saveManifest({ version: MANIFEST_VERSION, files, journal, pending: null })
      // The human vouches for the operator files as they are: they are the sealed content now.
      for (const key of copyKeys()) {
        if (Object.hasOwn(files, key)) writeCopy(key, readFileSync(fileOf(key)))
      }
      journalCache = null
      return { files: Object.keys(files).length, journal }
    })
  }

  function covers(file) {
    const key = keyOf(file)
    return Object.hasOwn(loadManifest().manifest.files, key)
  }

  /** Feed bytes `from` (inclusive) to `to` (exclusive) of the journal file into a hash. */
  function hashJournalRange(hash, from, to) {
    if (to <= from) return true
    const fd = openSync(journalFile, 'r')
    try {
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, to - from))
      let position = from
      while (position < to) {
        const read = readSync(fd, buffer, 0, Math.min(buffer.length, to - position), position)
        if (read === 0) return false
        hash.update(buffer.subarray(0, read))
        position += read
      }
      return true
    } finally {
      closeSync(fd)
    }
  }

  /**
   * A hash object positioned at the end of the journal as the manifest describes it, or null when the
   * file on disk is not that journal (it was changed outside ratchet). The running hash of this process
   * is reused, extended, or rebuilt as needed, so an ordinary append reads nothing.
   */
  function journalHashAt(base) {
    const kind = fileType(journalFile)
    if (kind !== null && kind !== 'file') return null
    const size = kind === null ? 0 : statSync(journalFile).size
    if (size !== base.bytes) return null
    if (journalCache !== null && journalCache.bytes === base.bytes && journalCache.sha256 === base.sha256) return journalCache.hash.copy()
    if (journalCache !== null && journalCache.bytes < base.bytes) {
      const extended = journalCache.hash.copy()
      if (hashJournalRange(extended, journalCache.bytes, base.bytes) && extended.copy().digest('hex') === base.sha256) return extended
    }
    const rebuilt = createHash('sha256')
    if (!hashJournalRange(rebuilt, 0, base.bytes)) return null
    return rebuilt.copy().digest('hex') === base.sha256 ? rebuilt : null
  }

  /**
   * Append one line to the journal and keep its manifest entry current (sections 5.4 and 9.6).
   *
   * Inside the manifest's critical section: the next `seq` is the manifest's plus one; `makeLine(seq)`
   * returns the line; the pending journal entry (new length and hash) is recorded; the line is appended
   * with a single write and fsynced; the pending entry becomes the entry. If the file then exceeds
   * `rotateAbove` bytes, `rotate()` is called between a pending and a committed empty entry.
   *
   * If the journal on disk is not the journal the manifest describes, the line is still appended and
   * `seq` still advances, but the entry's length and hash are left alone, so verification keeps
   * reporting the journal until a human runs `trust`.
   *
   * @param {(seq: number) => string} makeLine returns one line ending in a newline
   * @param {{ rotateAbove?: number, rotate?: (() => void) | null }} [options]
   * @returns {{ seq: number, bytes: number | null, sealed: boolean, rotated: boolean }}
   */
  function journalAppend(makeLine, { rotateAbove = Infinity, rotate = null } = {}) {
    return transact((manifest) => {
      const base = manifest.journal ?? { bytes: 0, sha256: EMPTY_SHA256, seq: 0 }
      const seq = base.seq + 1
      const line = makeLine(seq)
      if (typeof line !== 'string' || !line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) {
        throw new TypeError('integrity.journalAppend: makeLine must return exactly one line ending in a newline')
      }
      const bytes = Buffer.from(line, 'utf8')
      const hash = journalHashAt(base)
      journalCache = null
      if (hash === null) {
        manifest.journal = { ...base, seq }
        saveManifest(manifest)
        appendFile(journalFile, bytes, { fsync: true })
        return { seq, bytes: null, sealed: false, rotated: false }
      }
      hash.update(bytes)
      const next = { bytes: base.bytes + bytes.length, sha256: hash.copy().digest('hex'), seq }
      manifest.pending = { path: JOURNAL_KEY, ...next }
      saveManifest(manifest)
      appendFile(journalFile, bytes, { fsync: true })
      manifest.journal = next
      manifest.pending = null
      saveManifest(manifest)
      journalCache = { bytes: next.bytes, sha256: next.sha256, hash }
      if (rotate === null || next.bytes <= rotateAbove) return { seq, bytes: next.bytes, sealed: true, rotated: false }

      const empty = { bytes: 0, sha256: EMPTY_SHA256, seq }
      journalCache = null
      manifest.pending = { path: JOURNAL_KEY, ...empty }
      saveManifest(manifest)
      rotate()
      manifest.journal = empty
      manifest.pending = null
      saveManifest(manifest)
      journalCache = { bytes: 0, sha256: EMPTY_SHA256, hash: createHash('sha256') }
      return { seq, bytes: 0, sealed: true, rotated: true }
    })
  }

  return Object.freeze({
    write,
    writeJson,
    update,
    updateJson,
    remove,
    removeTree,
    verify,
    refreshCopies,
    sealedContent,
    sealedBytes,
    trust,
    covers,
    manifest: () => structuredClone(loadManifest().manifest),
    journalAppend,
  })
}
