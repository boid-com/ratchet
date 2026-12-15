<script lang="ts">
  import type { TaskSummary } from '@ratchet-ui/shared'
  import { SvelteSet } from 'svelte/reactivity'
  import { BEFORE_HISTORY, usePastGraph } from '../../lib/live/past.svelte.ts'
  import { useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'
  import type { ViewProps } from '../../router.ts'
  import { projectHref } from '../../router.ts'
  import { detail } from '../../shell/detail.svelte.ts'
  import BoardView from './board/BoardView.svelte'
  import ListView from './board/ListView.svelte'
  import SelectionBar from './board/SelectionBar.svelte'
  import TaskFormDialog from './board/TaskFormDialog.svelte'
  import TaskPanel from './board/TaskPanel.svelte'
  import { boardLanes, byTaskId } from './board.ts'
  import { useCatalogue } from './catalogue.svelte.ts'
  import FilterBar from './FilterBar.svelte'
  import { filterFromQuery, filterToQuery, isFiltering, matches, type TaskFilter } from './filter.ts'
  import { useReview } from './review.svelte.ts'

  /** Work (PRODUCT §6.3, UX §5.3): map, board and list. The map's graph library is its own chunk. */
  let { params }: ViewProps = $props()

  const project = $derived(params.project ?? '')
  const review = useReview(() => project || null)
  const store = $derived(review.current)
  const past = usePastGraph(
    () => project || null,
    () => nav.at,
  )
  /** The graph the header and the map show: the live one, or the one of the moment shown (REV-8, lane F). */
  const shown = $derived(
    nav.at === null
      ? {
          status: store?.status ?? 'loading',
          graph: store?.data?.graph ?? null,
          error: store?.error ?? null,
          code: null,
        }
      : past.current,
  )
  const live = useProject(() => project || null)
  const catalogue = useCatalogue(() => project || null)

  const VIEWS = ['list', 'board', 'map'] as const
  type View = (typeof VIEWS)[number]
  const view = $derived<View>(
    (VIEWS as readonly string[]).includes(nav.query.get('view') ?? '') ? (nav.query.get('view') as View) : 'list',
  )
  function show(next: string): void {
    const query = new URLSearchParams(nav.search)
    if (next === 'list') query.delete('view')
    else query.set('view', next)
    const search = query.toString()
    nav.navigate(`${nav.pathname}${search ? `?${search}` : ''}`, { replace: true })
  }

  const tasks = $derived<TaskSummary[]>(live.current ? [...live.current.tasks.values()] : [])
  /** RS-4: the tasks held while the rest of the run goes on (S5, S6), for the map's marks and panel. */
  const held = $derived(new Map(tasks.flatMap((t) => (t.held ? [[t.id, t.held] as const] : []))))
  // The filter (WRK-3) lives in the address; the map's resolution of requirement links decides "Not mapped".
  const filter = $derived(filterFromQuery(nav.query))
  const graphNodes = $derived(shown.graph?.nodes ?? [])
  const resolved = $derived(
    new Map(graphNodes.flatMap((n) => (n.kind === 'task' ? [[n.taskId, n.requirementIds] as const] : []))),
  )
  const requirementChoices = $derived(
    graphNodes.flatMap((n) => (n.kind === 'requirement' ? [{ id: n.requirementId, label: n.label }] : [])),
  )
  const areas = $derived([...new Set(tasks.flatMap((t) => (t.element ? [t.element] : [])))].sort())
  const filtered = $derived(isFiltering(filter) ? tasks.filter((t) => matches(t, filter, resolved)) : tasks)
  function refilter(next: TaskFilter): void {
    const query = filterToQuery(next, new URLSearchParams(nav.search))
    nav.navigate(`${nav.pathname}${query.size ? `?${query}` : ''}`, { replace: true })
  }
  const lanes = $derived(boardLanes(filtered, live.current?.runOrder ?? null))
  const cards = $derived(lanes.flatMap((lane) => lane.cards))
  const selection = new SvelteSet<string>()
  const selectedTasks = $derived(tasks.filter((t) => selection.has(t.id)).sort((a, b) => byTaskId(a.id, b.id)))
  let open = $state<string | null>(null)
  let editing = $state<string | null>(null)
  let editOpen = $state(false)
  let adding = $state(false)

  const formContext = $derived({
    deps: new Map(tasks.map((t) => [t.id, t.deps])),
    requirements: new Set(graphNodes.flatMap((n) => (n.kind === 'requirement' ? [n.requirementId] : []))),
    elements: new Set(graphNodes.flatMap((n) => (n.kind === 'element' ? [n.elementId] : []))),
    forbidden: [live.current?.project?.repo ?? '', live.current?.project?.stateDir ?? ''].filter(Boolean),
  })

  /** A task's place in Ratchet's run order: first in line, and the ready task that would start after it. */
  function orderOf(taskId: string): { nextInLine: boolean; following: string | null } {
    const line = (live.current?.runOrder?.entries ?? [])
      .filter((e) => e.position !== null)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    const at = line.findIndex((e) => e.taskId === taskId)
    return { nextInLine: at === 0, following: at >= 0 ? (line[at + 1]?.taskId ?? null) : null }
  }

  function select(taskId: string, checked: boolean): void {
    if (checked) selection.add(taskId)
    else selection.delete(taskId)
  }

  // A task's panel belongs to this project's page: it closes when another project is shown or the page goes.
  $effect(() => {
    void project
    return () => {
      if (detail.content?.key.startsWith('work:')) detail.close()
    }
  })

  function openTask(taskId: string): void {
    if (!detail.available) {
      nav.navigate(projectHref(project, `tasks/${encodeURIComponent(taskId)}`))
      return
    }
    open = taskId
    detail.open({
      key: `work:${taskId}`,
      title: `${taskId} · ${tasks.find((t) => t.id === taskId)?.title ?? ''}`,
      href: projectHref(project, `tasks/${encodeURIComponent(taskId)}`),
      body: panel,
      onclose: () => {
        if (open === taskId) open = null
      },
    })
  }

  const loadMap = () => import('./map/MapView.svelte')
</script>

{#snippet panel()}
  {@const task = tasks.find((t) => t.id === open)}
  {#if task}
    <!-- One panel per task: a comment being written stays with the task it is about. -->
    {#key `${project}/${task.id}`}
      <TaskPanel {project} {task} {tasks} catalogue={catalogue.current} order={orderOf(task.id)} onedit={() => {
          editing = task.id
          editOpen = true
        }} />
    {/key}
  {:else}
    <p>This task is no longer listed.</p>
  {/if}
{/snippet}

{#snippet taskViews(which: string)}
  {#if live.current === null || (live.current.status === 'loading' && tasks.length === 0)}
    <div class="pad"><Skeleton lines={8} label="Loading the tasks" /></div>
  {:else if live.current.status === 'error' && tasks.length === 0 && live.current.problemCode === BEFORE_HISTORY}
    <!-- A moment before the server's history of the project (REV-8): nothing will arrive, say what Now says. -->
    <div class="pad">
      <EmptyState title="Nothing was recorded at this moment" icon="clock" testid="tasks-before-history">
        <p>{live.current.problem}</p>
        {#snippet actions()}<Button href={projectHref(project, 'work')}>Return to now</Button>{/snippet}
      </EmptyState>
    </div>
  {:else if live.current.status === 'error' && tasks.length === 0}
    <div class="pad">
      <ErrorState
        title="The task list could not be loaded"
        message={live.current.problem ?? 'Unknown error'}
        hint={nav.at === null
          ? 'The page keeps listening and shows the tasks as soon as the server sends them.'
          : 'Return to now, or choose another moment.'}
      />
    </div>
  {:else}
    {#if tasks.length > 0}
      <FilterBar
        {filter}
        requirements={requirementChoices}
        {areas}
        shown={filtered.length}
        total={tasks.length}
        onchange={refilter}
      />
    {/if}
    {#if tasks.length===0 && which==='list'}
      <div class="pad">
        <EmptyState title="No tasks yet" icon="work">
          <p>Tasks will appear here when the planner proposes work or someone adds a task.</p>
        </EmptyState>
      </div>
    {:else if which === 'board'}
      <BoardView
        {project}
        {lanes}
        catalogue={catalogue.current}
        {selection}
        onselect={select}
        onopen={openTask}
        stuck={live.current?.runState?.state === 'stuck'}
      />
    {:else}
      <ListView
      {project}
      {cards}
      {selection}
      onselect={select}
      onopen={openTask}
      selected={open}
      selectable={catalogue.current?.available('task.withdraw') === true || catalogue.current?.available('task.hold') === true}
    />
    {/if}
  {/if}
{/snippet}

{#snippet mapView()}
  {#if shown.graph === null && shown.status === 'loading'}
    <div class="pad"><Skeleton lines={8} label="Loading the work map" /></div>
  {:else if shown.graph === null && shown.code === BEFORE_HISTORY}
    <div class="pad">
      <EmptyState title="Nothing was recorded at this moment" icon="clock" testid="map-before-history">
        <p>{shown.error}</p>
      </EmptyState>
    </div>
  {:else if shown.graph === null && shown.status === 'error'}
    <div class="pad">
      <ErrorState
        title="The work map could not be loaded"
        message={shown.error ?? 'Unknown error'}
        hint={nav.at === null
          ? 'The page keeps listening and shows the map as soon as the server sends it.'
          : 'Return to now, or choose another moment.'}
      />
    </div>
  {:else if shown.graph && shown.graph.stats.tasks === 0}
    <div class="pad">
      <EmptyState title="No tasks yet" icon="work">
        <p>
          Tasks appear here as soon as Ratchet's planner proposes them or someone adds one. Each will hang under the
          requirement it serves.
        </p>
      </EmptyState>
    </div>
  {:else if shown.graph}
    {@const graph = shown.graph}
    {#await loadMap()}
      <div class="pad"><Skeleton lines={8} label="Loading the map" /></div>
    {:then { default: MapView }}
      {#if tasks.length > 0}
        <FilterBar
          {filter}
          requirements={requirementChoices}
          {areas}
          shown={filtered.length}
          total={tasks.length}
          onchange={refilter}
        />
      {/if}
      <!-- One map per project: the page stays when another project is opened (lane B's router); its layout,
           selection, dragged places and view are the first project's. -->
      {#key project}
        <MapView
          {graph}
          {project}
          catalogue={catalogue.current}
          highlight={isFiltering(filter) ? new Set(filtered.map((t) => t.id)) : null}
          {held}
        />
      {/key}
    {:catch error}
      <div class="pad">
        <ErrorState
          title="The map could not be loaded"
          message={error instanceof Error ? error.message : String(error)}
          hint="The server may have been updated. Reload the page."
        />
      </div>
    {/await}
  {/if}
{/snippet}

<div class="work" class:flow={view === 'list'} data-testid="work-page">
  <header>
    <h1>Work</h1>
    {#if shown.graph}
      {@const stats = shown.graph.stats}
      <p class="sub">
        {stats.tasks}
        {stats.tasks === 1 ? 'task' : 'tasks'}{#if stats.requirements > 0}, {stats.requirements}
          {stats.requirements === 1 ? 'requirement' : 'requirements'}{/if}{#if stats.requirements>0 && stats.notMapped > 0},
          {stats.notMapped} {stats.notMapped === 1 ? 'task names' : 'tasks name'} no requirement{/if}
      </p>
    {/if}
    {#if catalogue.current?.available('task.add')}
      <span class="add"><Button variant="primary" icon="plus" onclick={() => (adding = true)} data-testid="task-add">Add a task</Button></span>
    {/if}
  </header>

  <SelectionBar {project} selected={selectedTasks} {tasks} catalogue={catalogue.current} onclear={() => selection.clear()} />

  <div class="views">
    <Tabs
      tabs={[
        { id: 'list', label: 'List' },
        { id: 'board', label: 'Board' },
        { id: 'map', label: 'Map' },
      ]}
      selected={view}
      onchange={show}
      label="Work views"
      testid="work-views"
    >
      {#snippet panel(which)}
        {#if which === 'map'}{@render mapView()}{:else}{@render taskViews(which)}{/if}
      {/snippet}
    </Tabs>
  </div>
</div>

<TaskFormDialog bind:open={adding} {project} mode="add" context={formContext} />
<TaskFormDialog
  bind:open={editOpen}
  {project}
  mode="edit"
  taskId={editing}
  context={formContext}
/>

<style>
  /* The page is the window's height under the top bar: the map and the board scroll inside themselves. */
  .work {
    display: flex;
    flex-direction: column;
    height: calc(100dvh - var(--topbar-h));
    min-height: 0;
  }
  .work.flow {
    height: auto;
  }
  @media (max-width: 700px) {
    .work { height: auto; }
    .work header { padding: var(--sp-4) var(--sp-3) var(--sp-2); }
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2) var(--sp-4);
    padding: var(--sp-6) var(--sp-6) var(--sp-2);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
    font-weight: var(--fw-strong);
  }
  .sub {
    margin: 0;
    color: var(--text-dim);
  }
  .add {
    margin-left: auto;
  }
  .views {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .views :global(.tabs),
  .views :global(.tabs > .panel) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .pad {
    padding: var(--sp-4);
    max-width: 720px;
  }
</style>
