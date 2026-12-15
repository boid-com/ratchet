/**
 * Is a process alive, and is it the process a record names? Read from `/proc` only, the way Ratchet's own
 * `lock.mjs` processInfo does on Linux, so the answer means the same thing to both. Nothing here signals a
 * process (not even signal 0): this server observes processes it did not start (CLAUDE.md rule 1).
 *
 * A pid only means something on the host and in the PID namespace that recorded it; for any other record
 * the answer is `null` ("cannot tell"), and callers fall back to the lock's heartbeat.
 */
import { readFileSync, readlinkSync } from 'node:fs'
import { hostname } from 'node:os'

export interface ProcessView {
  /** true or false when this server can judge the pid; null when it cannot (other host or namespace). */
  alive: boolean | null
  /** Ratchet's start token (`ticks:<starttime>`) of the live process, when known. */
  startToken: string | null
}

export interface ProcReader {
  hostname(): string
  pidNamespace(): string | null
  stat(pid: number): string | null
}

export const linuxProc: ProcReader = {
  hostname: () => hostname(),
  pidNamespace: () => {
    try {
      return readlinkSync('/proc/self/ns/pid')
    } catch {
      return null
    }
  },
  stat: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'latin1')
    } catch {
      return null
    }
  },
}

/**
 * Judge a pid recorded by Ratchet. `host` and `pidNamespace` are the record's (lock, waiting file);
 * absent ones are taken to mean this host and namespace, as Ratchet does for its own records.
 */
export function processView(
  pid: number,
  where: { host?: string | null; pidNamespace?: string | null } = {},
  proc: ProcReader = linuxProc,
): ProcessView {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, startToken: null }
  if (where.host !== undefined && where.host !== null && where.host !== proc.hostname())
    return { alive: null, startToken: null }
  if (where.pidNamespace !== undefined && where.pidNamespace !== null && where.pidNamespace !== proc.pidNamespace()) {
    return { alive: null, startToken: null }
  }
  const stat = proc.stat(pid)
  if (stat === null) return { alive: false, startToken: null }
  // Fields after the command name, which may itself hold spaces and parentheses.
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(' ')
  if (fields[0] === 'Z' || fields[0] === 'X') return { alive: false, startToken: null }
  const start = fields[19]
  return { alive: true, startToken: start !== undefined && /^\d+$/.test(start) ? `ticks:${start}` : null }
}

/** Alive and, where both sides know it, started when the record says (a reused pid is not the same process). */
export function sameProcess(view: ProcessView, recordedStart: string | null | undefined): boolean | null {
  if (view.alive !== true) return view.alive
  if (typeof recordedStart === 'string' && view.startToken !== null && view.startToken !== recordedStart) return false
  return true
}
