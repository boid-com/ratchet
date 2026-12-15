/**
 * A `ProjectContext` over a sandbox's real files, for modules tested before lane A's reader and live index
 * exist: the file layer reads from disk (no write functions), and the index re-reads task records on
 * `bump()` and notifies subscribers, as the real index does after a revision.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Change, ProjectView, TaskView } from '@ratchet-ui/shared'
import type { FileStat, LiveIndex, ProjectContext, ReadonlyFiles } from '../../src/module.ts'

export function diskFiles(roots: string[]): ReadonlyFiles {
  const inside = (path: string) => roots.some((root) => path === root || path.startsWith(`${root}/`))
  const guard = (path: string) => {
    if (!inside(path)) throw new Error(`outside the project's roots: ${path}`)
  }
  const tryOr = <T>(fn: () => T): T | null => {
    try {
      return fn()
    } catch {
      return null
    }
  }
  return {
    roots,
    async read(path) {
      guard(path)
      return tryOr(() => readFileSync(path))
    },
    async readText(path) {
      guard(path)
      return tryOr(() => readFileSync(path, 'utf8'))
    },
    async readRange(path, start, end) {
      guard(path)
      try {
        const handle = await open(path, 'r')
        try {
          const buffer = Buffer.alloc(Math.max(0, end - start))
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
          return buffer.subarray(0, bytesRead)
        } finally {
          await handle.close()
        }
      } catch {
        return null
      }
    },
    async readTail(path, from, maxBytes) {
      guard(path)
      try {
        const handle = await open(path, 'r')
        try {
          const stats = await handle.stat()
          const end = maxBytes === undefined ? stats.size : Math.min(stats.size, from + maxBytes)
          const buffer = Buffer.alloc(Math.max(0, end - from))
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, from)
          return { ino: stats.ino, size: stats.size, bytes: buffer.subarray(0, bytesRead) }
        } finally {
          await handle.close()
        }
      } catch {
        return null
      }
    },
    async list(dir) {
      guard(dir)
      return tryOr(() => readdirSync(dir))
    },
    async stat(path): Promise<FileStat | null> {
      guard(path)
      return tryOr(() => {
        const s = statSync(path)
        return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino, isFile: s.isFile(), isDirectory: s.isDirectory() }
      })
    },
  }
}

export interface SandboxProject {
  context: ProjectContext
  /** Re-read the records and notify the index's subscribers: a revision that names every task. */
  bump(): void
  /** A revision that changes only the supervisor's heartbeat, as the live index does every few seconds. */
  heartbeat(): void
}

export function sandboxProject(options: { id: string; repo: string; stateDir: string }): SandboxProject {
  const listeners = new Set<(rev: number, changes: Change[]) => void>()
  let rev = 1
  const readTasks = () =>
    readdirSync(join(options.stateDir, 'tasks'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(options.stateDir, 'tasks', name), 'utf8')) as Record<string, unknown>)
  const readState = () =>
    JSON.parse(readFileSync(join(options.stateDir, 'state.json'), 'utf8')) as Record<string, unknown>

  const index: LiveIndex = {
    get rev() {
      return rev
    },
    view: () =>
      ({
        tasks: readTasks().map((t) => ({ id: t.id })),
        activities: [],
        supervisor: { integration: readState().integration ?? null },
      }) as unknown as ProjectView,
    task: (id) => {
      const task = readTasks().find((t) => t.id === id)
      return task ? ({ task, attempts: [], questions: [] } as unknown as TaskView) : null
    },
    changesSince: () => null,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    events: () => ({ events: [], firstSeq: null }),
    subscribeEvents: () => () => {},
    followTask: () => () => {},
  }
  const context: ProjectContext = {
    project: {
      id: options.id,
      name: 'sandbox',
      repo: options.repo,
      stateDir: options.stateDir,
      workRoot: null,
      mode: 'observe',
      ratchet: { cli: null, schedule: null },
      scheduleUnit: null,
      addedAt: '2026-11-19T00:00:00.000Z',
    },
    mode: 'observe',
    files: diskFiles([options.stateDir]),
    index,
  }
  return {
    context,
    bump() {
      rev += 1
      const changes: Change[] = readTasks().map((task) => ({
        op: 'upsert',
        entity: 'task',
        id: String(task.id),
        value: task,
      }))
      for (const listener of listeners) listener(rev, changes)
    },
    heartbeat() {
      rev += 1
      const supervisor = { integration: readState().integration ?? null, heartbeatAt: new Date().toISOString() }
      for (const listener of listeners)
        listener(rev, [{ op: 'upsert', entity: 'supervisor', id: '_', value: supervisor }])
    },
  }
}
