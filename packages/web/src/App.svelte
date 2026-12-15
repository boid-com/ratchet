<script lang="ts">
  import { onMount } from 'svelte'
  import { clock } from './lib/format/clock.svelte.ts'
  import { live } from './lib/live/client.svelte.ts'
  import { notifier } from './lib/live/notifications.svelte.ts'
  import { useCommandsFeed, useProject } from './lib/live/use.svelte.ts'
  import { nav } from './lib/nav/location.svelte.ts'
  import { compileRoutes, projectHref, projectOf, samePage } from './router.ts'
  import { useHistoryGap } from './routes/history/gap.svelte.ts'
  import { routes } from './routes.ts'
  import type { ShellLink, ShellProject } from './shell/model.ts'
  import ProjectMissing from './shell/ProjectMissing.svelte'
  import { documentTitle, shellProject } from './shell/project-model.ts'
  import RouteView from './shell/RouteView.svelte'
  import Shell from './shell/Shell.svelte'

  const match = compileRoutes(routes)
  nav.samePage = (from, to) => samePage(match(from), match(to))

  const current = $derived(match(nav.pathname))
  const projectId = $derived(projectOf(nav.pathname))

  // The shell holds the open project's topic, so moving between its pages never drops the subscription.
  const projectStore = useProject(() => projectId)
  useCommandsFeed(() => projectId)
  const project = $derived<ShellProject | null>(
    projectId === null ? null : shellProject(projectId, projectStore.current),
  )
  // A past page measures every duration from the moment it shows (lane F; the clock stands still).
  $effect(() => {
    clock.freezeAt(nav.at === null ? null : Date.parse(nav.at))
  })
  // Alerts notify from any page of the open project (NOW-11), not only while Now is open; never from the past.
  $effect(() => {
    const store = projectStore.current
    if (nav.at !== null || store?.status !== 'ready' || !store.project) return
    notifier.observe(
      {
        projectId: store.project.id,
        projectName: store.project.name,
        href: `${projectHref(store.project.id, 'now')}#needs-you`,
      },
      [...store.alerts.values()],
    )
  })

  /** A project this server does not have (or no longer has): every section says so the same way (UX-6). */
  const missing = $derived.by<'unknown' | 'gone' | null>(() => {
    const store = projectStore.current
    if (store?.status === 'gone') return 'gone'
    if (store?.status === 'error' && store.problemCode === 'not_found') return 'unknown'
    return null
  })

  // A moment where this server was not running is said in the history banner (lane F).
  const gap = useHistoryGap(
    () => projectId,
    () => nav.at,
  )
  const link = $derived<ShellLink>({ state: live.socket.state, staleSince: live.socket.staleSince })
  const returnHref = $derived.by(() => {
    const query = new URLSearchParams(nav.search)
    query.delete('at')
    const rest = query.toString()
    return `${nav.pathname}${rest ? `?${rest}` : ''}`
  })

  onMount(() => {
    const stopNav = nav.start()
    live.start()
    return () => {
      stopNav()
      live.stop()
    }
  })

  // `/p/:project` alone opens the project's Now page.
  $effect(() => {
    const parts = nav.pathname.split('/').filter(Boolean)
    if (parts.length === 2 && parts[0] === 'p' && projectId !== null) {
      nav.navigate(projectHref(projectId, 'now', nav.at), { replace: true })
    }
  })

  $effect(() => {
    document.title = documentTitle(current?.route.title ?? 'Not found', project)
  })
</script>

<Shell {project} {link} section={current?.route.section} at={nav.at} gap={gap.current} {returnHref}>
  {#if missing !== null && projectId !== null}
    <ProjectMissing {projectId} why={missing} />
  {:else}
    <RouteView match={current} pathname={nav.pathname} />
  {/if}
</Shell>
