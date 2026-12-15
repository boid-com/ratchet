/**
 * Component-side access to live stores: call during component initialisation; the topic is held while the
 * component lives and follows a changing id.
 *
 * ```ts
 * const project = useProject(() => params.project)
 * // project.current is the ProjectStore (null while the id is null)
 * ```
 */
import { nav } from '../nav/location.svelte.ts'
import { type LiveClient, live } from './client.svelte.ts'
import type { JournalStore } from './journal.svelte.ts'
import { pastJournal, pastProject } from './past.svelte.ts'
import type { ProjectStore } from './project.svelte.ts'
import type { ProjectsStore } from './projects.svelte.ts'

export interface Current<T> {
  readonly current: T
}

/**
 * The project's store: live, or in history mode (`?at=`, read from `at`) the project as it was then
 * (`past.svelte.ts`).
 */
export function useProject(
  id: () => string | null,
  client: LiveClient = live,
  at: () => string | null = () => nav.at,
): Current<ProjectStore | null> {
  let store = $state.raw<ProjectStore | null>(null)
  $effect.pre(() => {
    const projectId = id()
    const moment = at()
    if (projectId === null) {
      store = null
      return
    }
    if (moment !== null) {
      const controller = new AbortController()
      store = pastProject(projectId, moment, controller.signal)
      return () => controller.abort()
    }
    const handle = client.project(projectId)
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
  }
}

/** The project's journal: live, or in history mode (`?at=`) as it stood then. */
export function useJournal(
  id: () => string | null,
  client: LiveClient = live,
  at: () => string | null = () => nav.at,
): Current<JournalStore | null> {
  let store = $state.raw<JournalStore | null>(null)
  $effect.pre(() => {
    const projectId = id()
    const moment = at()
    if (projectId === null) {
      store = null
      return
    }
    if (moment !== null) {
      const controller = new AbortController()
      store = pastJournal(projectId, moment, controller.signal)
      return () => controller.abort()
    }
    const handle = client.journal(projectId)
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
  }
}

/** Hold the project's `commands` topic so command buttons follow their commands live. */
export function useCommandsFeed(id: () => string | null, client: LiveClient = live): void {
  $effect.pre(() => {
    const projectId = id()
    if (projectId === null) return
    const handle = client.commands(projectId)
    return () => handle.release()
  })
}

export function useProjects(client: LiveClient = live): Current<ProjectsStore | null> {
  let store = $state.raw<ProjectsStore | null>(null)
  $effect.pre(() => {
    const handle = client.projects()
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
  }
}
