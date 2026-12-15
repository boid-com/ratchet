/**
 * Change detection for one project (ARCHITECTURE §4.2): `fs.watch` on directories (a rename-replace gives a
 * path a new inode, so files are never watched one by one), debounced at 50 ms, plus a reconcile pass every
 * 1.5 s so a missed event costs at most 2 s: the wait for the next pass and the pass itself (§17). Watching
 * opens no file and writes nothing.
 *
 * The watcher only says *where* something changed; the index decides what to re-read.
 */
import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { join } from 'node:path'
import { isTransientName } from '../ratchet/paths.ts'

export type WatchFn = (dir: string, listener: (event: string, name: string | null) => void) => FSWatcher

export interface WatcherOptions {
  /** Directories to watch, absolute. Those that do not exist yet are retried at every reconcile pass. */
  dirs: readonly string[]
  /** Called with the changed paths (a directory itself when the name is unknown), or `'reconcile'`. */
  onChange(change: Set<string> | 'reconcile'): void
  debounceMs?: number
  reconcileMs?: number
  watch?: WatchFn
}

export interface Watcher {
  close(): void
}

const defaultWatch: WatchFn = (dir, listener) =>
  fsWatch(dir, { persistent: false }, (event, name) => listener(event, name))

export function startWatcher(options: WatcherOptions): Watcher {
  const debounceMs = options.debounceMs ?? 50
  const reconcileMs = options.reconcileMs ?? 1500
  const watch = options.watch ?? defaultWatch
  const watchers = new Map<string, FSWatcher>()
  let pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const flush = () => {
    timer = null
    if (closed || pending.size === 0) return
    const changed = pending
    pending = new Set()
    options.onChange(changed)
  }

  const attach = (dir: string) => {
    if (watchers.has(dir)) return
    try {
      const watcher = watch(dir, (_event, name) => {
        if (name !== null && isTransientName(name)) return
        pending.add(name === null ? dir : join(dir, name))
        timer ??= setTimeout(flush, debounceMs)
      })
      watcher.on('error', () => {
        watcher.close()
        watchers.delete(dir)
      })
      watchers.set(dir, watcher)
    } catch {
      // The directory does not exist (yet): the reconcile pass tries again.
    }
  }

  for (const dir of options.dirs) attach(dir)
  const reconcile = setInterval(() => {
    if (closed) return
    for (const dir of options.dirs) attach(dir)
    options.onChange('reconcile')
  }, reconcileMs)
  reconcile.unref()

  return {
    close() {
      closed = true
      clearInterval(reconcile)
      if (timer !== null) clearTimeout(timer)
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
    },
  }
}
