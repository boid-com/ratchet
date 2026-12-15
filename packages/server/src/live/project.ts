/**
 * One open project: its read-only file layer, its live index and the watcher that keeps the index current.
 * The registry (WP A4) opens one per registered project; tests open them directly.
 */
import type { Project } from '@ratchet-ui/shared'
import { createProjectFiles, type ReadFs } from '../fs/readonly.ts'
import type { ProjectContext } from '../module.ts'
import { RECORD_DIRS, stateLayout } from '../ratchet/paths.ts'
import type { AlertPrefs } from './derive/alerts.ts'
import { ProjectIndex, type Schedule } from './index.ts'
import type { ProcReader } from './proc.ts'
import { startWatcher, type WatchFn } from './watcher.ts'

export interface LiveProject {
  readonly context: ProjectContext
  readonly index: ProjectIndex
  close(): void
}

export interface OpenProjectOptions {
  /** Further directories the project's readers may read (work root, agent session stores). */
  extraRoots?: readonly string[]
  now?: () => Date
  proc?: ProcReader
  fs?: ReadFs
  watch?: WatchFn
  debounceMs?: number
  reconcileMs?: number
  /** How many revisions of changes the index keeps for resuming clients. */
  keepRevisions?: number
  schedule?: Schedule
  alertPrefs?: () => AlertPrefs
  idleAfterMs?: number
}

export async function openLiveProject(project: Project, options: OpenProjectOptions = {}): Promise<LiveProject> {
  const files = await createProjectFiles([project.stateDir, ...(options.extraRoots ?? [])], options.fs)
  const layout = stateLayout(project.stateDir)
  const index = await ProjectIndex.open({
    project,
    files,
    layout,
    ...(options.now ? { now: options.now } : {}),
    ...(options.proc ? { proc: options.proc } : {}),
    ...(options.keepRevisions !== undefined ? { keepRevisions: options.keepRevisions } : {}),
    ...(options.schedule ? { schedule: options.schedule } : {}),
    ...(options.alertPrefs ? { alertPrefs: options.alertPrefs } : {}),
    ...(options.idleAfterMs !== undefined ? { idleAfterMs: options.idleAfterMs } : {}),
  })
  // A pass that could not read the project (permissions, a link out of the roots): say so once per cause.
  // The index keeps what it had and tries again at the next change or reconcile pass.
  const reported = new Set<string>()
  const unreadable = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (reported.has(message)) return
    reported.add(message)
    console.error(`ratchet-ui: warn: project ${project.id} could not be read and is not updating: ${message}`)
  }
  const watcher = startWatcher({
    dirs: [
      layout.stateDir,
      layout.tasksDir,
      layout.escalationsDir,
      layout.journalDir,
      layout.waitingDir,
      ...Object.keys(RECORD_DIRS).map((kind) => layout.recordsDir(kind as keyof typeof RECORD_DIRS)),
    ],
    onChange: (change) => void index.refresh(change).catch(unreadable),
    ...(options.watch ? { watch: options.watch } : {}),
    ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
    ...(options.reconcileMs !== undefined ? { reconcileMs: options.reconcileMs } : {}),
  })
  return {
    context: { project, mode: project.mode, files, index },
    index,
    close() {
      watcher.close()
      index.close()
    },
  }
}
