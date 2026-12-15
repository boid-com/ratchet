/**
 * A runner may start commands in new sessions, outside its process group (T1-8). On Linux, stop leftovers
 * still working in this invocation's unique scratch checkout. This is bounded cleanup, not confinement:
 * a command that changes to another directory before discovery is outside its reach.
 */
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isInside } from './paths.mjs'
import { monoNow, sleep } from './clock.mjs'

/** A fresh, non-secret invocation identity, inherited by the runner's commands. */
export const SCRATCH_PROCESS_ENV = 'RATCHET_PROCESS_SCOPE'

/** Read the start identity, not just a PID that the kernel may have reused. No ps fallback. */
function identity(procRoot, pid) {
  try {
    const text = readFileSync(`${procRoot}/${pid}/stat`, 'latin1')
    const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/)
    if (['Z', 'X', 'x'].includes(fields[0]) || !/^\d+$/.test(fields[19] ?? '')) return null
    return fields[19]
  } catch {
    return null
  }
}

function processes(procRoot) {
  return readdirSync(procRoot).filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => pid > 1 && pid !== process.pid)
}

function sameDirectory(scope) {
  try {
    const stat = lstatSync(scope.root)
    return stat.isDirectory() && stat.dev === scope.dev && stat.ino === scope.ino && realpathSync(scope.root) === scope.root
  } catch {
    return false
  }
}

/**
 * Capture the directory's identity and all pre-existing process identities before a runner starts. Only
 * a real, uniquely named Ratchet scratch directory qualifies: no symlink, repository or shared root.
 * `procRoot` is injectable for refusal tests. Null leaves the platform's existing group cleanup in place.
 */
export function captureScratchProcesses(ctx, cwd, { procRoot = process.platform === 'linux' ? '/proc' : null } = {}) {
  if (procRoot === null || ctx.paths.describeWorkDir?.(cwd)?.kind !== 'scratch') return null
  try {
    const root = realpathSync(cwd)
    if (root !== cwd || root === ctx.repo || isInside(ctx.stateDir, root)) return null
    const stat = lstatSync(root)
    if (!stat.isDirectory()) return null
    const before = new Map(processes(procRoot).map((pid) => [pid, identity(procRoot, pid)]))
    return { root, dev: stat.dev, ino: stat.ino, procRoot, before, uid: process.getuid(), marker: randomUUID() }
  } catch {
    return null
  }
}

/** The invocation's same-user process, still in its scratch directory. A shared cwd is not ownership. */
function candidate(scope, pid) {
  try {
    if (statSync(`${scope.procRoot}/${pid}`).uid !== scope.uid) return null
    const token = identity(scope.procRoot, pid)
    if (token === null || scope.before.has(pid)) return null
    const entries = readFileSync(`${scope.procRoot}/${pid}/environ`, 'utf8').split('\0')
    if (!entries.includes(`${SCRATCH_PROCESS_ENV}=${scope.marker}`)) return null
    const cwd = readlinkSync(`${scope.procRoot}/${pid}/cwd`)
    if (!isInside(scope.root, cwd)) return null
    // Reject a PID reuse while its cwd was being read.
    return identity(scope.procRoot, pid) === token ? { pid, token } : null
  } catch {
    return null
  }
}

/**
 * Stop only newly discovered process identities bearing this invocation's marker in the captured
 * directory. Recheck all three before each
 * signal; never signal a process group. A reused PID, changed cwd or replaced directory is not authority
 * to signal. An observed process that leaves the directory remains an unconfirmed cleanup, not a target.
 */
export async function stopScratchProcesses(scope, { graceSeconds = 1, signalProcess = (pid, signal) => process.kill(pid, signal) } = {}) {
  if (scope === null) return null
  const seen = new Map()
  const signalled = new Set()
  const until = monoNow() + Math.max(0, graceSeconds * 1000)
  const reapUntil = until + 1000
  let readable = true
  const discover = () => {
    if (!sameDirectory(scope)) { readable = false; return }
    try {
      for (const pid of processes(scope.procRoot)) {
        const proc = candidate(scope, pid)
        if (proc !== null && !seen.has(pid)) seen.set(pid, proc)
      }
    } catch {
      readable = false
    }
  }
  const send = (proc, signal) => {
    if (!sameDirectory(scope)) { readable = false; return }
    const now = candidate(scope, proc.pid)
    if (now === null || now.token !== proc.token) return
    try {
      signalProcess(proc.pid, signal)
      signalled.add(proc.pid)
    } catch (error) {
      if (error.code !== 'ESRCH') readable = false
    }
  }
  const alive = () => [...seen.values()].filter((proc) => identity(scope.procRoot, proc.pid) === proc.token)
  discover()
  for (const proc of seen.values()) {
    send(proc, 'SIGCONT')
    send(proc, 'SIGTERM')
  }
  while (readable && alive().length > 0 && monoNow() < until) {
    await sleep(Math.min(25, Math.max(1, until - monoNow())))
    const known = new Set(seen.keys())
    discover()
    for (const proc of seen.values()) if (!known.has(proc.pid)) {
      send(proc, 'SIGCONT')
      send(proc, 'SIGTERM')
    }
  }
  discover()
  for (const proc of alive()) send(proc, 'SIGKILL')
  while (readable && alive().length > 0 && monoNow() < reapUntil) {
    await sleep(25)
    discover()
    for (const proc of alive()) send(proc, 'SIGKILL')
  }
  const remaining = alive().map((proc) => proc.pid)
  return { gone: readable && remaining.length === 0, stopped: signalled.size, remaining }
}
