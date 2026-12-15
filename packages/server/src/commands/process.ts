import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { ANNOUNCE_LOCK, COMMAND_TAG, callOffWait } from '../ratchet/cli.ts'
import type { CommandRow } from './store.ts'

export const RECOVERY_WAIT_MS = 120_000

/** Cancel retry sleep without leaving one abort listener behind per attempt. */
export async function delay(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await wait(ms, undefined, { signal })
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) throw error
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Wait until a process is gone, up to `ms`. */
async function waitForExit(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (processAlive(pid) && Date.now() < deadline) await wait(100)
}

/** Whether `pid` is a Ratchet child this server started for command `id` (Linux: its environment says so). */
function isOurChild(pid: number, id: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`${COMMAND_TAG}=${id}`)
  } catch {
    return false
  }
}

/**
 * Recovery must identify our command before signaling it. A child already
 * holding the lock may finish normally. Never replay while it is still alive.
 */
export async function settleOrphan(row: CommandRow): Promise<boolean> {
  const pid = row.pid
  if (pid === null || !processAlive(pid) || !isOurChild(pid, row.id)) return true
  if (row.state !== 'running' && row.argv.includes(`--${ANNOUNCE_LOCK}`)) callOffWait(pid)
  await waitForExit(pid, RECOVERY_WAIT_MS)
  return !processAlive(pid)
}
