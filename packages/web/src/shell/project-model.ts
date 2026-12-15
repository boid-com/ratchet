/** What the shell shows about a project, from its live store (or only its id while the store loads). */
import { runPill } from '../lib/format/run.ts'
import type { ProjectStore } from '../lib/live/project.svelte.ts'
import type { ShellProject } from './model.ts'

export function shellProject(id: string, store: ProjectStore | null): ShellProject {
  return {
    id,
    name: store?.project?.name ?? id,
    mode: store?.project?.mode ?? null,
    run:
      store?.status === 'error' || store?.status === 'gone'
        ? { tone: 'mute', label: 'Not available' }
        : store?.runState
          ? runPill(store.runState)
          : null,
    questionsForYou: store?.questionsForYou.length ?? 0,
    commandsWaiting: store?.waiting.size ?? 0,
  }
}

/**
 * The browser tab's title: the run's state word first (RS-2: a tab left open says "Stopped" without being
 * looked at), then the page and the project.
 */
export function documentTitle(page: string, project: ShellProject | null): string {
  if (project === null) return `${page} · Ratchet`
  return project.run
    ? `${project.run.label} · ${page} · ${project.name} · Ratchet`
    : `${page} · ${project.name} · Ratchet`
}
