<script lang="ts">
  import { CommandSchema, ERROR_CODE_WORDS, type ErrorCode } from '@ratchet-ui/shared'
  import * as v from 'valibot'
  import { useActions } from '../../lib/live/actions.svelte.ts'
  import { api, errorWords } from '../../lib/live/api.ts'
  import { live } from '../../lib/live/client.svelte.ts'
  import { commands } from '../../lib/live/commands.svelte.ts'
  import { useJournal, useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'
  import type { ViewProps } from '../../router.ts'
  import HistoryScrubber from '../history/HistoryScrubber.svelte'
  import CommandsLog from './CommandsLog.svelte'
  import EventsFeed from './EventsFeed.svelte'
  import OperatorActions from './OperatorActions.svelte'

  /** Activity (UX §5.8): Events, Operator actions, Commands. The tab is in the URL (`?tab=`). */
  let { params }: ViewProps = $props()

  const projectId = $derived(params.project ?? '')
  const journal = useJournal(() => params.project ?? null)
  const project = useProject(() => params.project ?? null)
  // Asked once the project (and so its mode) is read, not also before.
  const actions = useActions(
    () => (project.current?.project ? (params.project ?? null) : null),
    () => project.current?.project?.mode ?? null,
  )

  const TABS = ['events', 'actions', 'commands'] as const
  type TabId = (typeof TABS)[number]
  const tab = $derived<TabId>(TABS.includes(nav.query.get('tab') as TabId) ? (nav.query.get('tab') as TabId) : 'events')

  // The command log: the server's stored list once, then every change through the commands topic.
  let loadProblem = $state<string | null>(null)
  $effect(() => {
    const id = params.project
    if (!id) return
    loadProblem = null
    const controller = new AbortController()
    api
      .get(
        `/api/projects/${encodeURIComponent(id)}/commands?limit=200`,
        v.object({ commands: v.array(CommandSchema) }),
        controller.signal,
      )
      .then((answer) => {
        for (const command of answer.commands) commands.receive(command)
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        loadProblem = errorWords(error)
      })
    return () => controller.abort()
  })
  const log = $derived(commands.list(projectId))

  function select(id: string): void {
    const query = new URLSearchParams(nav.search)
    if (id === 'events') query.delete('tab')
    else query.set('tab', id)
    const rest = query.toString()
    nav.navigate(`${nav.pathname}${rest ? `?${rest}` : ''}`, { replace: true })
  }
</script>

<div class="page" data-testid="activity-page">
  <h1>Activity</h1>
  <HistoryScrubber {projectId} />
  <Tabs
    tabs={[
      { id: 'events', label: 'Events' },
      { id: 'actions', label: 'Operator actions' },
      { id: 'commands', label: 'Commands', count: log.filter((c) => c.state === 'queued' || c.state === 'waiting-lock' || c.state === 'running').length || undefined },
    ]}
    selected={tab}
    label="Activity"
    onchange={select}
    testid="activity-tabs"
  >
    {#snippet panel(id)}
      {#if journal.current === null || (journal.current.status === 'loading' && live.socket.state !== 'offline')}
        <Skeleton lines={8} label="Loading the journal" />
      {:else if journal.current.status === 'loading'}
        <ErrorState
          title="The journal has not arrived"
          message="The connection to the server is down."
          hint="It reconnects by itself; the events appear as soon as it does."
        />
      {:else if journal.current.status === 'error'}
        {@const code = journal.current.problemCode}
        <ErrorState
          title="The journal could not be read"
          message={code !== null && code in ERROR_CODE_WORDS
            ? ERROR_CODE_WORDS[code as ErrorCode]
            : 'The server sent something this page cannot show.'}
          hint="Reloading the page usually helps; if not, the server needs attention."
          technical={journal.current.problem}
          onretry={() => location.reload()}
        />
      {:else if id === 'events'}
        <EventsFeed {projectId} journal={journal.current} />
      {:else if id === 'actions'}
        <OperatorActions journal={journal.current} commands={log} {actions} />
      {:else}
        {#if loadProblem}<p class="problem">The stored commands could not be loaded: {loadProblem}</p>{/if}
        <CommandsLog {projectId} list={log} {actions} />
      {/if}
    {/snippet}
  </Tabs>
</div>

<style>
  .page {
    max-width: var(--content-max);
    margin-inline: auto;
    padding: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .problem {
    color: var(--warn);
    font-size: var(--fs-13);
    margin-bottom: var(--sp-2);
  }
  @media (max-width: 699px) {
    .page {
      padding: var(--sp-3);
    }
  }
</style>
