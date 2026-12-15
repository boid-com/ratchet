<script lang="ts" module>
  import { type AgentRun, type ProjectResponse, ProjectResponseSchema, RunListSchema } from '@ratchet-ui/shared'
  import { api } from '../lib/live/api.ts'
  import { KeptReads } from './kept-read.ts'

  /** What the palette reads over HTTP, kept for a short while (`kept-read.ts`). */
  const kept = new KeptReads()

  const runsOf = (projectId: string): Promise<AgentRun[]> => {
    const path = `/api/projects/${encodeURIComponent(projectId)}/runs`
    return kept.read(path, () => api.get(path, RunListSchema)).then((list) => list.runs)
  }
  const viewOf = (projectId: string): Promise<ProjectResponse> => {
    const path = `/api/projects/${encodeURIComponent(projectId)}`
    return kept.read(path, () => api.get(path, ProjectResponseSchema))
  }
</script>

<script lang="ts">
  import { useProject, useProjects } from '../lib/live/use.svelte.ts'
  import { nav } from '../lib/nav/location.svelte.ts'
  import CommandPalette from '../lib/ui/CommandPalette.svelte'
  import type { PaletteItem } from '../lib/ui/palette.ts'
  import { type PaletteInput, paletteItems } from './palette-items.ts'
  import { theme } from './theme.svelte.ts'

  /**
   * The shell's palette (UX §8, UX-3), mounted only while it is open: it holds the projects list and the
   * open project's topic for that time, and reads the project's recent runs. The other projects' tasks and
   * runs are read too, so any task or run can be reached from anywhere (each read kept for a short while).
   */
  let { open = $bindable(false), projectId }: { open: boolean; projectId: string | null } = $props()

  /** Runs per project the palette lists; the newest come first. */
  const RUNS_PER_PROJECT = 100
  const projects = useProjects()
  const project = useProject(() => projectId)
  let runs = $state.raw<AgentRun[]>([])

  $effect(() => {
    if (projectId === null) return
    let closed = false
    runsOf(projectId)
      .then((list) => {
        if (!closed) runs = list.slice(0, RUNS_PER_PROJECT)
      })
      // Runs are a convenience here: without them the palette still has everything else.
      .catch(() => {})
    return () => {
      closed = true
    }
  })

  type Elsewhere = NonNullable<PaletteInput['elsewhere']>[number]
  let elsewhere = $state.raw<Elsewhere[]>([])
  // A string, so the reads happen again only when the set of other projects changes.
  const otherIds = $derived(
    (projects.current?.sorted ?? [])
      .map((item) => item.project.id)
      .filter((id) => id !== projectId)
      .join('\n'),
  )

  $effect(() => {
    const ids = otherIds === '' ? [] : otherIds.split('\n')
    let closed = false
    void Promise.all(ids.map(workOf)).then((found) => {
      if (!closed) elsewhere = found.filter((work) => work !== null)
    })
    return () => {
      closed = true
    }
  })

  /** Another project's tasks and recent runs; null when neither can be read (it is still listed by name). */
  async function workOf(id: string): Promise<Elsewhere | null> {
    const [view, list] = await Promise.all([viewOf(id).catch(() => null), runsOf(id).catch(() => null)])
    if (view === null && list === null) return null
    return {
      project: { id, name: view?.view.project.name ?? id },
      tasks: view?.view.tasks ?? [],
      runs: list?.slice(0, RUNS_PER_PROJECT) ?? [],
    }
  }

  const items = $derived.by(() => {
    const store = project.current
    const ready = store?.status === 'ready' ? store : null
    return paletteItems({
      projects: [...(projects.current?.sorted ?? [])].map((item) => ({
        id: item.project.id,
        name: item.project.name,
        repo: item.project.repo,
      })),
      current: projectId === null ? null : { id: projectId, name: ready?.project?.name ?? projectId },
      tasks: ready === null ? [] : [...ready.tasks.values()],
      runs,
      elsewhere,
      theme: theme.value,
      toggleTheme: () => theme.toggle(),
    })
  })

  function choose(item: PaletteItem): void {
    if (item.href !== undefined) nav.navigate(item.href)
    else item.run?.()
  }
</script>

<CommandPalette bind:open {items} onchoose={choose} />
