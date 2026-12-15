/**
 * Looks (FLOW.md F6.4): a task's recipe for images of the product, run by the supervisor on a candidate that
 * passed the done gate, so that the reviewer can judge it as the owner would.
 *
 * `runLook` runs `task.look.cmd` on a fresh copy of the candidate, after `project.setup`, with
 * `RATCHET_LOOK_DIR` naming an empty directory, and keeps the images and short clips it left there in the
 * try's evidence under `look/`. A look decides nothing: one that fails or makes no image never fails a try.
 * It runs the candidate's code with the supervisor's privileges, so the integrity manifest is verified
 * before anything it produced is used, as after a counterexample.
 */
import { chmodSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isRatchetError } from './errors.mjs'
import { assertSealed } from './escalations.mjs'
import { copyFile, ensureDir, fileType, listDir, makeTempDir, removeRecursive, sha256, writeAtomic, writeJson } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { runStep } from './regression.mjs'

/** What a look may keep: images and short clips. */
export const LOOK_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm'])
/** Extensions a reviewer is given to look at (a clip is kept for the owner, not shown). */
export const IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
export const MAX_LOOK_FILES = 12
export const MAX_LOOK_BYTES = 8 * 1024 * 1024
/** A kept file's name: plain, short, with one of the extensions. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

/**
 * The extension of a file name, lowercase, with its dot.
 * @param {string} name
 * @returns {string}
 */
function extensionOf(name) {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/**
 * Whether a file of a look is an image a reviewer can be shown.
 * @param {string} name
 * @returns {boolean}
 */
export function isImage(name) {
  return IMAGE_EXTENSIONS.includes(extensionOf(name))
}

/**
 * Read a file the look wrote, never through a symbolic link: opened with `O_NOFOLLOW`, and kept only when the
 * descriptor is a regular file of at most `maxBytes` (a file swapped for a link or a directory after it was
 * listed is left out).
 * @param {string} path
 * @param {number} maxBytes
 * @returns {Buffer | null}
 */
export function readLookFile(path, maxBytes) {
  let fd
  try {
    // O_NONBLOCK: a FIFO left there is not waited on; it is no regular file and is left out.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const buffer = Buffer.alloc(stat.size)
    let read = 0
    while (read < stat.size) {
      const n = readSync(fd, buffer, read, stat.size - read, read)
      if (n === 0) break
      read += n
    }
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/**
 * The directory of a try's look in its evidence.
 * @param {object} ctx
 * @param {string} taskId
 * @param {number} attempt
 * @returns {string}
 */
export function lookDir(ctx, taskId, attempt) {
  return join(ctx.paths.evidenceDir(taskId, attempt), 'look')
}

/**
 * Pick the files a look keeps from the directory its command wrote into: plain files at its top level, with
 * a look extension and a plain name, at most `MAX_LOOK_BYTES` each, the first `MAX_LOOK_FILES` by name.
 * @param {string} dir
 * @returns {{ kept: string[], skipped: number }}
 */
export function pickLookFiles(dir) {
  const kept = []
  let skipped = 0
  for (const name of listDir(dir).sort()) {
    const path = join(dir, name)
    const fit = fileType(path) === 'file' && NAME.test(name) && LOOK_EXTENSIONS.includes(extensionOf(name)) && statSync(path).size <= MAX_LOOK_BYTES
    if (fit && kept.length < MAX_LOOK_FILES) kept.push(name)
    else skipped += 1
  }
  return { kept, skipped }
}

/**
 * Run a task's look on a candidate (FLOW.md F6.4) and keep what it made in the try's evidence.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {{ id: string, look: { cmd: string, timeoutSec: number } }} options.task
 * @param {number} options.attempt
 * @param {string} options.candidate the commit the done gate passed
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ state: 'ok' | 'failed' | 'undetermined', images: { name: string, bytes: number, sha256: string }[],
 *   skipped: number, exitCode: number | null, detail: string, aborted: boolean }>} `images` lists every kept file,
 *   clips included
 */
export async function runLook(ctx, { task, attempt, candidate, signal = null }) {
  const evidence = lookDir(ctx, task.id, attempt)
  removeRecursive(evidence)
  ensureDir(evidence)
  const out = makeTempDir(ctx.paths.scratchRoot(), 'look-')
  const result = { state: 'undetermined', images: [], skipped: 0, exitCode: null, detail: '', aborted: false }
  try {
    await lookRun(ctx, { task, attempt, candidate, signal, evidence, out, result })
    // The look ran the candidate's code: nothing it made is used before the manifest is verified.
    assertSealed(ctx, 'the look ran')
    if (!result.aborted) keepLookFiles(out, evidence, result)
  } finally {
    removeLookDir(ctx, out)
  }
  if (result.aborted) return result
  writeJson(join(evidence, 'look.json'), {
    cmd: task.look.cmd, state: result.state, exitCode: result.exitCode, images: result.images, skipped: result.skipped, detail: result.detail,
  })
  ctx.journal.append('look.result', { taskId: task.id, attempt, state: result.state, images: result.images.length })
  return result
}

/**
 * The look's command on a fresh copy of the candidate, after `project.setup`. A git failure while the copy is
 * made leaves the look undetermined, and the review goes on without it.
 */
async function lookRun(ctx, { task, attempt, candidate, signal, evidence, out, result }) {
  try {
    await ctx.git.withScratch({ commit: candidate, dir: ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'look' }) }, async (cwd) => {
      const prepared = await runSetup(ctx, { cwd, outputFile: join(evidence, 'setup.out'), signal })
      if (prepared.aborted === true) {
        Object.assign(result, { aborted: true, detail: 'the supervisor was interrupted' })
        return
      }
      if (prepared.state !== 'skipped' && prepared.state !== 'pass') {
        result.detail = `project.setup did not pass in the checkout the look runs in: ${prepared.detail}`
        return
      }
      const ran = await runStep(ctx, { cmd: task.look.cmd, timeoutSec: task.look.timeoutSec, cwd, outputFile: join(evidence, 'look.out'), env: { RATCHET_LOOK_DIR: out }, signal })
      if (ran.aborted === true) {
        Object.assign(result, { aborted: true, detail: 'the supervisor was interrupted' })
        return
      }
      result.exitCode = ran.exitCode ?? null
      result.state = ran.state === 'pass' ? 'ok' : ran.state === 'fail' ? 'failed' : 'undetermined'
      result.detail = ran.state === 'pass' ? '' : (ran.detail ?? '')
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    Object.assign(result, { state: 'undetermined', detail: `git failed while the look's checkout was made: ${error.message}` })
  }
}

/**
 * Keep the images and clips the look left in its directory (FLOW.md F6.4). A directory the look made
 * unreadable keeps nothing and says so; it never stops the supervisor.
 */
function keepLookFiles(out, evidence, result) {
  let picked
  try {
    chmodSync(out, 0o700)
    picked = pickLookFiles(out)
  } catch (error) {
    if (isRatchetError(error) || typeof error?.code !== 'string') throw error
    Object.assign(result, { state: result.state === 'ok' ? 'failed' : result.state, detail: `the look's directory could not be read (${error.code})` })
    return
  }
  const { kept, skipped } = picked
  result.skipped = skipped
  for (const name of kept) {
    // RATCHET_LOOK_DIR is under the work root, outside the repository and the state directory; what is kept
    // is read from its top level through one descriptor that never follows a link.
    const data = readLookFile(join(out, name), MAX_LOOK_BYTES)
    if (data === null) {
      result.skipped += 1
      continue
    }
    writeAtomic(join(evidence, name), data)
    result.images.push({ name, bytes: data.length, sha256: sha256(data) })
  }
  if (result.state === 'ok' && result.images.length === 0) result.detail = 'the look made no image'
}

/** Remove the look's directory; one its command made unremovable is left for the work root's clean-up. */
function removeLookDir(ctx, out) {
  try {
    chmodSync(out, 0o700)
    removeRecursive(out)
  } catch (error) {
    if (isRatchetError(error) || typeof error?.code !== 'string') throw error
    ctx.log?.('warn', `the look's directory ${out} could not be removed (${error.code})`)
  }
}

/**
 * Copy a look's images into a directory a reviewer can read (its I/O directory).
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number, images: readonly { name: string }[], into: string }} options
 * @returns {string[]} the absolute paths of the copies, in order
 */
export function copyLookImages(ctx, { taskId, attempt, images, into }) {
  const from = lookDir(ctx, taskId, attempt)
  const paths = []
  for (const { name } of images) {
    if (!isImage(name) || fileType(join(from, name)) !== 'file') continue
    copyFile(join(from, name), join(into, name))
    paths.push(join(into, name))
  }
  return paths
}
