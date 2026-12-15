<script lang="ts">
  import {
    ERROR_CODE_WORDS,
    type ErrorCode,
    MeSchema,
    PROJECT_MODE_WORDS,
    type ProjectListItem,
    STANDING_ACTOR_WORDS,
    waitingCountWords,
  } from '@ratchet-ui/shared'
  import { MediaQuery } from 'svelte/reactivity'
  import { runPill } from '../../lib/format/run.ts'
  import { waitsForPerson } from '../../lib/format/standing.ts'
  import { api, errorWords } from '../../lib/live/api.ts'
  import { live } from '../../lib/live/client.svelte.ts'
  import { useProjects } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Badge from '../../lib/ui/Badge.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import ConfirmDialog from '../../lib/ui/ConfirmDialog.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Icon from '../../lib/ui/Icon.svelte'
  import Menu from '../../lib/ui/Menu.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import Table from '../../lib/ui/Table.svelte'
  import { toasts } from '../../lib/ui/toast.svelte.ts'
  import type { Column } from '../../lib/ui/types.ts'
  import type { ViewProps } from '../../router.ts'
  import { projectHref } from '../../router.ts'
  import AddProjectDialog from './AddProjectDialog.svelte'

  /** Every project this server knows, live (PRJ-1); add (PRJ-2), mode (PRJ-3), remove (PRJ-5). */
  let _props: ViewProps = $props()

  const projects = useProjects()
  const store = $derived(projects.current)

  /** Below 700 px each project is a card: a table that wide would cut its columns off. */
  const narrow = new MediaQuery('max-width: 699px', false)

  let adding = $state(false)
  let removing = $state<ProjectListItem | null>(null)
  let removeOpen = $state(false)
  let busy = $state(false)
  /**
   * A server started with `--observe-only` operates nothing: no way to operate or set up a project is offered
   * (its API refuses them too, so a `/api/me` that cannot be read only leaves the offers in place).
   */
  let observeOnly = $state(false)

  $effect(() => {
    const controller = new AbortController()
    api
      .get('/api/me', MeSchema, controller.signal)
      .then((me) => {
        observeOnly = me.observeOnly
      })
      .catch(() => {})
    return () => controller.abort()
  })

  const columns: Column<ProjectListItem>[] = [
    { id: 'name', label: 'Project', value: (r) => r.project.name.toLowerCase() },
    { id: 'state', label: 'Run state', width: '13rem' },
    { id: 'you', label: 'For you', value: (r) => forYouOf(r), align: 'end', width: '5.5rem' },
    { id: 'last', label: 'Last finished', value: (r) => r.lastAcceptedAt, width: '9rem', hideBelow: 700 },
    {
      id: 'agents',
      label: 'Agents',
      value: (r) => r.runState?.agents ?? 0,
      align: 'end',
      width: '5rem',
      hideBelow: 1100,
    },
    { id: 'mode', label: 'Mode', width: '8rem', hideBelow: 1100 },
    { id: 'actions', label: '', width: '3rem' },
  ]

  async function setMode(item: ProjectListItem, mode: 'observe' | 'operate'): Promise<void> {
    try {
      await api.patch(`/api/projects/${encodeURIComponent(item.project.id)}`, { mode }, null)
      toasts.show(`${item.project.name} is now ${PROJECT_MODE_WORDS[mode].toLowerCase()}.`)
    } catch (error) {
      toasts.show(`The mode could not be changed: ${errorWords(error)}`, { tone: 'bad' })
    }
  }

  async function remove(): Promise<void> {
    const item = removing
    if (!item) return
    busy = true
    try {
      await api.delete(`/api/projects/${encodeURIComponent(item.project.id)}`)
      toasts.show(`${item.project.name} was removed from the list. Its files were not touched.`)
      removeOpen = false
    } catch (error) {
      toasts.show(`It could not be removed: ${errorWords(error)}`, { tone: 'bad' })
    } finally {
      busy = false
    }
  }

  /**
   * Ruling 40: everything that waits for the owner in a project, the run's state word apart: its questions, its
   * held tasks a person must deal with and its set-aside work still waiting (lane F's counts, the page's rule).
   */
  const waitingOf = (item: ProjectListItem) => ({
    questions: item.questionsForYou,
    heldTasks: item.waitingForYou?.heldTasks ?? 0,
    setAside: item.waitingForYou?.setAside ?? 0,
  })
  function forYouOf(item: ProjectListItem): number {
    const waiting = waitingOf(item)
    return waiting.questions + waiting.heldTasks + waiting.setAside
  }
  const forYouWords = (item: ProjectListItem) => waitingCountWords(waitingOf(item))
</script>

<div class="page" data-testid="projects-page">
  <header class="head">
    <div class="title">
      <h1>Projects</h1>
      {#if store?.status==='ready'&&store.items.size>0}
        <p>Open a project to check progress or guide a worker.</p>
      {/if}
    </div>
    {#if store?.status === 'ready' && store.items.size > 0}
      <div class="head-actions">
        {#if !observeOnly}<Button href="/projects/new" data-testid="new-project-open">New project</Button>{/if}
        <Button variant="primary" icon="plus" onclick={() => (adding = true)} data-testid="add-project-open"
          >Add project</Button
        >
      </div>
    {/if}
  </header>
  {#if observeOnly}
    <p class="watch-only" data-testid="projects-observe-only">
      This server only watches: it was started with <code>--observe-only</code>, so it runs no Ratchet command on any
      project, and none can be switched to operate here.
    </p>
  {/if}

  {#if store === null || (store.status === 'loading' && live.socket.state !== 'offline')}
    <div class="card"><Skeleton lines={4} label="Loading the projects" /></div>
  {:else if store.status === 'loading'}
    <ErrorState
      title="The project list has not arrived"
      message="The connection to the server is down."
      hint="It reconnects by itself; the list appears as soon as it does."
    />
  {:else if store.status === 'error'}
    <ErrorState
      title="The project list could not be read"
      message={store.problemCode && store.problemCode in ERROR_CODE_WORDS
        ? ERROR_CODE_WORDS[store.problemCode as ErrorCode]
        : 'The server sent something this page cannot show.'}
      hint="Reloading the page usually helps; if not, the server needs attention."
      technical={store.problem}
      onretry={() => location.reload()}
    />
  {:else if store.items.size === 0}
    <div class="card">
      <EmptyState title="No projects yet" icon="projects" testid="projects-empty">
        <p>
          A Ratchet project is a git repository where agents work toward a goal. Add one from this machine{#if !observeOnly}
            or choose New project to set up a goal and checks{/if}.
        </p>
        {#snippet actions()}
          <Button variant="primary" icon="plus" onclick={() => (adding = true)} data-testid="add-project-open"
            >Add project</Button
          >
          {#if !observeOnly}<Button href="/projects/new" data-testid="new-project-open">New project</Button>{/if}
        {/snippet}
      </EmptyState>
    </div>
  {:else if narrow.current}
    <ul class="cards" aria-label="Projects" data-testid="projects-cards">
      {#each store.sorted as item (item.project.id)}
        <li class="card project-card">
          <div class="card-head">
            <a class="name" href={projectHref(item.project.id, 'now')} data-testid={`project-card-${item.project.id}`}
              >{item.project.name}</a
            >
            {@render actionsMenu(item, `project-card-menu-${item.project.id}`)}
          </div>
          <span class="path" title={item.project.repo}>{item.project.repo}</span>
          {#if item.problem}<span class="problem">Cannot be read: {item.problem}</span>{/if}
          <div class="facts">
            {#if item.runState}
              {@const pill = runPill(item.runState)}
              <StatePill size="sm" tone={pill.tone} label={pill.label} detail={pill.detail} pulse={pill.pulse} />
              {@render waits(item)}
            {:else}
              <span class="dim">Not read yet</span>
            {/if}
            {#if forYouOf(item) > 0}
              <span class="for-you" title={forYouWords(item)} data-testid={`for-you-${item.project.id}`}
                ><Badge tone="warn" label={forYouWords(item)}>{forYouOf(item)}</Badge> for you</span
              >
            {/if}
            {#if item.project.mode === 'observe'}<span class="observe">{PROJECT_MODE_WORDS.observe}</span>{/if}
          </div>
          <span class="last"
            >{#if item.lastAcceptedAt}Last finished <RelativeTime at={item.lastAcceptedAt} />{:else}Nothing finished
              yet{/if}</span
          >
        </li>
      {/each}
    </ul>
  {:else}
    <div class="card table">
      <Table
        {columns}
        rows={store.sorted}
        key={(r) => r.project.id}
        caption="Projects"
        onactivate={(r) => nav.navigate(projectHref(r.project.id, 'now'))}
        testid="projects-table"
      >
        {#snippet cell(item, column)}
          {#if column.id === 'name'}
            <a class="name" href={projectHref(item.project.id, 'now')} data-testid={`project-${item.project.id}`}
              >{item.project.name}</a
            >
            <span class="path" title={item.project.repo}>{item.project.repo}</span>
            {#if item.problem}<span class="problem">Cannot be read: {item.problem}</span>{/if}
            <!-- Below 1,100 px the Mode column is hidden: an observe-only project still says so here (PRJ-3). -->
            {#if item.project.mode === 'observe'}<span class="mode-inline observe" data-testid="mode-inline"
                >{PROJECT_MODE_WORDS.observe}</span
              >{/if}
          {:else if column.id === 'state'}
            {#if item.runState}
              {@const pill = runPill(item.runState)}
              <StatePill size="sm" tone={pill.tone} label={pill.label} detail={pill.detail} pulse={pill.pulse} />
              {@render waits(item)}
            {:else}
              <span class="dim">Not read yet</span>
            {/if}
          {:else if column.id === 'you'}
            {#if forYouOf(item) > 0}
              <span title={forYouWords(item)} data-testid={`for-you-${item.project.id}`}
                ><Badge tone="warn" label={forYouWords(item)}>{forYouOf(item)}</Badge></span
              >
            {:else}
              <span class="dim" aria-label="none">–</span>
            {/if}
          {:else if column.id === 'last'}
            {#if item.lastAcceptedAt}<RelativeTime at={item.lastAcceptedAt} />{:else}<span class="dim">nothing yet</span
              >{/if}
          {:else if column.id === 'agents'}
            {item.runState?.agents ?? 0}
          {:else if column.id === 'mode'}
            <span class:observe={item.project.mode === 'observe'}>{PROJECT_MODE_WORDS[item.project.mode]}</span>
          {:else if column.id === 'actions'}
            {@render actionsMenu(item, `project-menu-${item.project.id}`)}
          {/if}
        {/snippet}
      </Table>
    </div>
  {/if}
</div>

<!-- RS-2: the owner's fourth question on the list: something in this run's way waits for a person. -->
{#snippet waits(item: ProjectListItem)}
  {#if waitsForPerson(item.runState)}
    <span class="waits" data-testid={`waits-${item.project.id}`}
      ><Icon name="alert" size={12} />{STANDING_ACTOR_WORDS.person}</span
    >
  {/if}
{/snippet}

{#snippet actionsMenu(item: ProjectListItem, testid: string)}
  <Menu
    label={`Actions for ${item.project.name}`}
    icon="more"
    showLabel={false}
    align="end"
    {testid}
    items={[
      ...(item.project.mode === 'operate'
        ? [{ id: 'observe', label: 'Only observe it', hint: 'observe-only', onselect: () => setMode(item, 'observe') }]
        : observeOnly
          ? []
          : [
              {
                id: 'operate',
                label: 'Allow it to run commands',
                hint: 'operate',
                onselect: () => setMode(item, 'operate'),
              },
            ]),
      {
        id: 'remove',
        label: 'Remove from this list…',
        danger: true,
        onselect: () => {
          removing = item
          removeOpen = true
        },
      },
    ]}
  />
{/snippet}

<AddProjectDialog bind:open={adding} {observeOnly} onadded={(id) => nav.navigate(projectHref(id, 'now'))} />
<ConfirmDialog
  bind:open={removeOpen}
  title={`Remove ${removing?.project.name ?? 'the project'} from the list?`}
  consequence="Ratchet UI stops watching it and forgets its history here. Nothing in the repository, its Ratchet records or its schedule is changed; a run in progress goes on."
  confirmLabel="Remove from the list"
  {busy}
  onconfirm={remove}
/>

<style>
  .page {
    max-width: 1140px;
    margin-inline: auto;
    padding: 56px var(--sp-8);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .title h1 { font-size: var(--fs-28); }
  .title p { color: var(--text-dim); margin-top: var(--sp-1); }
  .table :global(tbody tr td) { padding-block: var(--sp-4); }
  .head {
    margin-bottom: var(--sp-2);
    flex-wrap: wrap;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .head-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .watch-only {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .watch-only code {
    font-family: var(--mono);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--panel-radius);
  }
  .card.table {
    overflow: hidden;
  }
  .name {
    font-size: var(--fs-16);
    display: block;
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .path {
    display: block;
    max-width: 48ch;
    overflow: hidden;
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-12);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .problem {
    display: block;
    color: var(--warn);
    font-size: var(--fs-12);
  }
  .dim {
    color: var(--text-faint);
  }
  .observe {
    color: var(--text-dim);
  }
  .mode-inline {
    display: none;
    font-size: var(--fs-12);
  }
  @media (max-width: 1099px) {
    .mode-inline {
      display: block;
    }
  }
  .cards {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--sp-3);
  }
  .project-card {
    display: grid;
    gap: var(--sp-2);
    padding: var(--sp-4);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .card-head .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2) var(--sp-3);
  }
  .waits {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: var(--sp-2);
    color: var(--warn);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
  }
  .for-you {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-13);
  }
  .last {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  @media (max-width: 699px) {
    .page {
      padding: var(--sp-4);
    }
    .project-card .path {
      max-width: 100%;
    }
    .path {
      max-width: 22ch;
    }
  }
</style>
