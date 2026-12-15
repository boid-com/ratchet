/** Keep the verified checkout stable between the commands that share a gate receipt.
 * This catches drifting inputs in a trusted project. File modes are not a sandbox for same-user code.
 */
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { RatchetError } from './errors.mjs'
import { removeRecursive, sha256, sha256File, writeAtomic } from './fsx.mjs'

// A verifier's filenames must never get into a worker's feedback.
function changed() {
  throw new RatchetError('E_GATE_INPUTS', 'Gate inputs changed or could not be verified. Leave tracked files and checks unchanged. Write build output to $RATCHET_ARTIFACTS or an untracked directory.')
}

function inspect(fn) {
  try {
    return fn()
  } catch (error) {
    if (!error?.code) throw error
    changed()
  }
}

const stat = (file) => lstatSync(file, { bigint: true })
const digest = (file, link) => link ? sha256(readlinkSync(file, { encoding: 'buffer' })) : sha256File(file)

/** Pin bytes after Git has verified the materialized tree. Never consult a command's index or HEAD.
 * ctime and inode also catch changes a command undid before it exited. Directory timestamps are
 * deliberately ignored so installers and compilers can create their own outputs.
 */
function pin(file, link = false) {
  const info = stat(file)
  if (link ? !info.isSymbolicLink() : !info.isFile() || info.nlink !== 1n) changed()
  if (!link) chmodSync(file, Number(info.mode) & 0o555)
  return { link, info: stat(file), hash: digest(file, link) }
}

export async function gateInputs(ctx, tree) {
  const entries = await ctx.git.listTree(tree)
  const copies = new Map()
  const outputs = []

  function parents(copy, file) {
    const pending = []
    for (let dir = dirname(file); !copy.dirs.has(dir); dir = dirname(dir)) {
      pending.push(dir)
      if (dir === copy.cwd) break
      if (dir === dirname(dir)) changed()
    }
    for (const dir of pending.reverse()) {
      const info = stat(dir)
      if (!info.isDirectory()) changed()
      copy.dirs.set(dir, info)
    }
  }

  function attach(cwd) {
    const artifacts = mkdtempSync(cwd + '.artifacts-')
    outputs.push(artifacts)
    const copy = { tree, cwd, artifacts, files: new Map(), dirs: new Map() }
    copies.set(cwd, copy)
    inspect(() => {
      for (const entry of entries) {
        if (entry.type !== 'blob') continue
        const file = join(cwd, entry.path)
        parents(copy, file)
        copy.files.set(file, pin(file, entry.mode === '120000'))
      }
    })
  }

  function verify(cwd, { bytes = false } = {}) {
    const copy = copies.get(cwd)
    if (!copy) return null // A separate baseline or reference checkout.
    return inspect(() => {
      for (const [dir, before] of copy.dirs) {
        const now = stat(dir)
        if (!now.isDirectory() || now.dev !== before.dev || now.ino !== before.ino) changed()
      }
      for (const [file, { info, link, hash }] of copy.files) {
        const now = stat(file)
        if (now.dev !== info.dev || now.ino !== info.ino || now.mode !== info.mode || now.size !== info.size
          || now.ctimeNs !== info.ctimeNs || now.mtimeNs !== info.mtimeNs || (bytes && digest(file, link) !== hash)) changed()
      }
      return copy
    })
  }

  function protectHeldout(cwd, written) {
    const copy = verify(cwd)
    if (!copy) return
    inspect(() => {
      for (const rel of written) {
        const file = join(cwd, rel)
        parents(copy, file)
        copy.files.set(file, pin(file))
      }
    })
  }

  // Only the supervisor may substitute a planted bug. Pin that version during the trial, then
  // restore the original bytes and permissions even on timeout. Never follow a replaced link.
  async function withMutation(cwd, path, text, run) {
    const copy = verify(cwd)
    const file = join(cwd, path)
    const before = copy.files.get(file)
    if (!before || before.link) changed()
    const original = readFileSync(file)
    if (sha256(original) !== before.hash) changed()
    const replace = (data) => inspect(() => {
      writeAtomic(file, data, { mode: Number(before.info.mode) & 0o555 })
      copy.files.set(file, pin(file))
    })
    replace(text)
    copy.tree = null // A planted trial cannot attest to the original tree.
    try {
      return await run()
    } finally {
      verify(cwd)
      replace(original)
      if (copy.files.get(file).hash !== before.hash) changed()
      copy.tree = tree
    }
  }

  return { attach, protectHeldout, verify, withMutation, cleanup: () => outputs.forEach((dir) => removeRecursive(dir)) }
}
