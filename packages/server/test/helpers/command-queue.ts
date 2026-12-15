/**
 * Shared by the command queue's tests against the real vendored Ratchet (commands-sandbox*.test.ts): a sandbox
 * whose worker takes a set time, a queue over it, task and cycle helpers, and the cleanups each test registers.
 * Each test file calls `useCommandQueueCleanups()` once.
 */

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach } from 'vitest'
import { CommandsService } from '../../src/commands/service.ts'
import { createRatchetCli, vendoredEntry } from '../../src/ratchet/cli.ts'
import { createSandbox, type Sandbox, until } from './sandbox.ts'

export const HARNESS = fileURLToPath(new URL('./queue-process.ts', import.meta.url))
export const cli = createRatchetCli({ entry: vendoredEntry() })
export const who = { actor: 'ui:owner' }
export const cleanups: Array<() => void | Promise<void>> = []

/** Run every cleanup a test registered, newest first, after each test. */
export function useCommandQueueCleanups(): void {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })
}

export function sandboxFor(seconds: number): Sandbox {
  const sandbox = createSandbox({ workerSeconds: seconds })
  cleanups.push(() => sandbox.dispose())
  return sandbox
}

export function queue(sandbox: Sandbox, lockWaitSeconds = 2): CommandsService {
  const service = new CommandsService({
    db: new DatabaseSync(join(sandbox.dir, 'ui.sqlite')),
    projects: (id) => (id === sandbox.project.id ? sandbox.project : null),
    cli: () => cli,
    dataDir: join(sandbox.dir, 'data'),
    lockWaitSeconds,
    retryDelayMs: 50,
  })
  cleanups.push(() => service.stop())
  return service
}

export function addTask(sandbox: Sandbox, id: string): void {
  const result = sandbox.ratchet([
    'task',
    'add',
    '--id',
    id,
    '--title',
    id,
    '--goal',
    `make ${id}`,
    '--check',
    `sh test/check.sh ${id}`,
  ])
  if (result.code !== 0) throw new Error(`task add ${id}: ${result.stderr}`)
}

export async function busyCycle(sandbox: Sandbox, taskId: string) {
  addTask(sandbox, taskId)
  const tick = sandbox.tick()
  await until(
    () => sandbox.journal().some((e) => e.type === 'attempt.start' && e.taskId === taskId),
    `${taskId} to start`,
  )
  return tick
}

export const humanActions = (sandbox: Sandbox, action: string) =>
  sandbox.journal().filter((e) => e.type === 'human.action' && e.action === action)
