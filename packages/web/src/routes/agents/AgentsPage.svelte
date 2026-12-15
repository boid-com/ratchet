<script lang="ts">
  import {
    type AgentRun,
    OUTCOME_WORDS,
    type Outcome,
    RUN_OUTCOME_WORDS,
    RUN_ROLE_WORDS,
    RUNTIME_WORDS,
    RUNTIMES,
    type RunList,
    RunListSchema,
  } from '@ratchet-ui/shared'
  import { SvelteSet } from 'svelte/reactivity'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatCost } from '../../lib/format/time.ts'
  import { readForView } from '../../lib/live/api.ts'
  import { runsAsOf } from '../../lib/live/past.svelte.ts'
  import { useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import { capital, count, outcomeWords, runtimeWords, totalTokens } from '../../lib/transcript/format.ts'
  import TranscriptView from '../../lib/transcript/TranscriptView.svelte'
  import Badge from '../../lib/ui/Badge.svelte'
  import Duration from '../../lib/ui/Duration.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import VirtualList from '../../lib/ui/VirtualList.svelte'
  import UsagePanel from '../../lib/usage/UsagePanel.svelte'
  import { pathOf, type ViewProps } from '../../router.ts'
  import {
    filtersFromQuery,
    filtersToQuery,
    ROLE_ORDER,
    type RunFilters,
    TIME_WINDOWS,
    type TreeRow,
    treeRows,
  } from './tree.ts'

  /** Agents (PRODUCT §6.5, UX §5.5): every agent run of the project as a tree, and the selected run's transcript. */
  let { params }: ViewProps = $props()

  const projectId = $derived(params.project ?? '')
  const project = useProject(() => projectId || null)
  let list = $state.raw<RunList | null>(null)
  let problem = $state<string | null>(null)

  /** Runs start and end with the project's activities and tries: read the list again when those change. */
  const version = $derived.by(() => {
    const store = project.current
    if (store === null) return ''
    const activities = [...store.activities.values()].map(
      (activity) => `${activity.id}:${activity.kind}:${activity.taskId}`,
    )
    const tries = [...store.tasks.values()].map((task) => `${task.id}:${task.tries}:${task.status}`)
    return `${activities.join(',')}|${tries.join(',')}`
  })

  $effect(() => {
    version
    // In history mode the runs as they were then (lane F).
    const moment = nav.at
    if (projectId === '') return
    return readForView(
      `/api/projects/${encodeURIComponent(projectId)}/runs`,
      RunListSchema,
      (answer) => {
        list = { ...answer, runs: runsAsOf(answer.runs, moment) }
        problem = null
      },
      (message) => {
        problem = message
      },
    )
  })

  const filters = $derived(filtersFromQuery(nav.query))
  const selected = $derived(nav.query.get('run'))
  const titles = $derived(new Map([...(project.current?.tasks.values() ?? [])].map((task) => [task.id, task.title])))
  const closed = new SvelteSet<string>()
  const rows = $derived(list === null ? [] : treeRows(list.runs, filters, titles, closed, clock.now))
  const outcomes = $derived([...new Set((list?.runs ?? []).map((run) => run.outcome).filter((o) => o !== null))].sort())
  const shownCount = $derived(
    rows.filter((row) => row.kind === 'role').reduce((sum, row) => sum + (row.kind === 'role' ? row.count : 0), 0),
  )
  let width = $state(1440)
  /** On narrow screens a run opens on its own page instead of beside the tree. */
  const narrow = $derived(width < 900)

  function setFilters(next: RunFilters): void {
    nav.navigate(`${nav.pathname}?${filtersToQuery(next, nav.query)}`, { replace: true })
  }

  function select(run: AgentRun): void {
    if (narrow) {
      nav.navigate(pathOf('p', projectId, 'runs', run.id))
      return
    }
    const query = new URLSearchParams(nav.search)
    query.set('run', run.id)
    nav.navigate(`${nav.pathname}?${query}`, { replace: true })
  }

  function toggle(key: string): void {
    if (closed.has(key)) closed.delete(key)
    else closed.add(key)
  }

  function toggleRole(role: (typeof ROLE_ORDER)[number]): void {
    const roles = filters.roles.includes(role) ? filters.roles.filter((r) => r !== role) : [...filters.roles, role]
    setFilters({ ...filters, roles })
  }

  const presentRoles = $derived(ROLE_ORDER.filter((role) => list?.runs.some((run) => run.role === role)))
  /** An outcome in the filter, in words: a reviewer's, auditor's or planner's first, else a try's. */
  const outcomeOption = (outcome: string) =>
    capital(RUN_OUTCOME_WORDS[outcome] ?? OUTCOME_WORDS[outcome as Outcome] ?? outcome)
</script>

<svelte:window bind:innerWidth={width} />

<div class="page" data-testid="agents-page">
  <header>
    <h1>Agents</h1>
    {#if list !== null}
      <p class="sub" data-testid="agents-count">
        {count(shownCount)} of {count(list.runs.length)} runs{list.runs.some((run) => run.status === 'running')
          ? ` · ${list.runs.filter((run) => run.status === 'running').length} running now`
          : ''}
      </p>
    {/if}
  </header>

  {#if problem !== null && list === null}
    <ErrorState title="The agent runs cannot be listed" message={problem} />
  {:else if list === null}
    <Skeleton lines={10} label="Listing the agent runs" />
  {:else}
    <UsagePanel {projectId} runs={list.runs} {titles} collapsed />
    <div class="panes">
      <section class="tree" aria-label="Agent runs">
        <div class="filters" role="search" data-testid="agents-filters">
          <input
            type="search"
            placeholder="Search runs"
            aria-label="Search runs by task, title, runner, model or outcome"
            value={filters.text}
            oninput={(event) => setFilters({ ...filters, text: event.currentTarget.value })}
            data-testid="agents-search"
          />
          <div class="chips" role="group" aria-label="Roles">
            {#each presentRoles as role (role)}
              <label class="chip" class:on={filters.roles.includes(role)}>
                <input type="checkbox" checked={filters.roles.includes(role)} onchange={() => toggleRole(role)} data-testid="agents-role" data-role={role} />
                {capital(RUN_ROLE_WORDS[role])}
              </label>
            {/each}
          </div>
          <div class="selects">
            <select aria-label="Runtime" value={filters.runtime ?? ''} onchange={(event) => setFilters({ ...filters, runtime: (event.currentTarget.value || null) as RunFilters['runtime'] })} data-testid="agents-runtime">
              <option value="">Any runtime</option>
              {#each RUNTIMES as runtime (runtime)}<option value={runtime}>{RUNTIME_WORDS[runtime]}</option>{/each}
            </select>
            <select aria-label="Outcome" value={filters.outcome ?? ''} onchange={(event) => setFilters({ ...filters, outcome: event.currentTarget.value || null })} data-testid="agents-outcome">
              <option value="">Any outcome</option>
              {#each outcomes as outcome (outcome)}<option value={outcome}>{outcomeOption(outcome)}</option>{/each}
            </select>
            <select aria-label="Time" value={filters.time} onchange={(event) => setFilters({ ...filters, time: event.currentTarget.value as RunFilters['time'] })} data-testid="agents-time">
              {#each Object.keys(TIME_WINDOWS) as window (window)}
                <option value={window}>{{ any: 'Any time', hour: 'Last hour', day: 'Last 24 hours', week: 'Last 7 days' }[window]}</option>
              {/each}
            </select>
            <input
              type="search"
              placeholder="Task"
              aria-label="Task id"
              value={filters.task}
              oninput={(event) => setFilters({ ...filters, task: event.currentTarget.value })}
              data-testid="agents-task"
            />
          </div>
        </div>
        {#if rows.length === 0 && (list?.runs.length ?? 0) === 0}
          <!-- UX-6: an empty list is said for what it is; "no run matches" only when filters hide runs. -->
          <EmptyState title="No agent has run yet" compact testid="agents-none">
            <p>Each worker, reviewer, planner and coach run appears here, with its whole conversation, from its first step.</p>
          </EmptyState>
        {:else if rows.length === 0}
          <EmptyState title="No run matches these filters" compact />
        {:else}
          <div class="list">
            <VirtualList items={rows} getKey={(row) => row.key} label="Agent runs" testid="agents-tree">
              {#snippet children(row: TreeRow)}
                {#if row.kind === 'role'}
                  <button type="button" class="group role" aria-expanded={row.open} onclick={() => toggle(row.key)} data-testid="agents-group" data-role={row.role}>
                    <span class="chev" class:open={row.open} aria-hidden="true">›</span>
                    {capital(RUN_ROLE_WORDS[row.role])}
                    <span class="n" data-testid="agents-group-count">{row.count}</span>
                    {#if row.running > 0}<span class="live">{row.running} running</span>{/if}
                  </button>
                {:else if row.kind === 'task'}
                  <button type="button" class="group task" aria-expanded={row.open} onclick={() => toggle(row.key)}>
                    <span class="chev" class:open={row.open} aria-hidden="true">›</span>
                    <span class="tid">{row.taskId}</span>
                    {#if row.title}<span class="title">{row.title}</span>{/if}
                    <span class="n">{row.count}</span>
                    {#if row.running > 0}<span class="live">running</span>{/if}
                  </button>
                {:else}
                  {@const run = row.run}
                  {@const outcome = outcomeWords(run)}
                  {@const out = run.usage.outputTokens}
                  {@const total = out === null ? totalTokens(run.usage) : null}
                  <button
                    type="button"
                    class="run depth{row.depth}"
                    class:selected={run.id === selected}
                    aria-current={run.id === selected ? 'true' : undefined}
                    onclick={() => select(run)}
                    data-testid="agents-run"
                    data-run={run.id}
                  >
                    <span class="label">{row.label}</span>
                    <StatePill tone={outcome.tone} label={outcome.label} pulse={run.status === 'running'} size="sm" />
                    {#if run.steered}<Badge tone="wait" label="The operator guided this run">guided</Badge>{/if}
                    <span class="facts">
                      {runtimeWords(run) || 'runtime unknown'} ·
                      <RelativeTime at={run.startedAt} fallback="start unknown" /> ·
                      <Duration from={run.startedAt} to={run.status === 'running' ? null : run.endedAt} seconds />
                      {#if run.usage.toolCalls !== null}· {count(run.usage.toolCalls)} tool calls{/if}
                      {#if out !== null}· {count(out)} tokens out{:else if total !== null}· {count(total)} tokens{/if}
                      {#if run.usage.usd !== null}· {formatCost(run.usage.usd)}{/if}
                    </span>
                  </button>
                {/if}
              {/snippet}
            </VirtualList>
          </div>
        {/if}
      </section>
      {#if !narrow}
        <section class="transcript" aria-label="Transcript">
          {#if selected !== null}
            {#key selected}
              <TranscriptView project={projectId} runId={selected} />
            {/key}
          {:else}
            <EmptyState title="Choose a run to read its conversation" compact>
              Running runs are at the top of each group.
            </EmptyState>
          {/if}
        </section>
      {/if}
    </div>
  {/if}
</div>

<style>
  .page {
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-4) var(--sp-6);
  }
  header {
    display: flex;
    align-items: baseline;
    gap: var(--sp-3);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
  }
  .sub {
    margin: 0;
    color: var(--text-dim);
  }
  .panes {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(320px, 420px) minmax(0, 1fr);
    gap: var(--sp-4);
  }
  .tree,
  .transcript {
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .filters {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-bottom: var(--sp-2);
  }
  input[type='search'],
  select {
    height: 30px;
    min-width: 0;
    padding: 0 var(--sp-2);
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    font: inherit;
    font-size: var(--fs-13);
  }
  input:focus-visible,
  select:focus-visible,
  button:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    padding: 2px var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    cursor: pointer;
  }
  .chip.on {
    border-color: var(--accent);
    color: var(--accent);
  }
  .chip input {
    margin: 0;
  }
  .selects {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-1);
  }
  .list {
    flex: 1;
    min-height: 320px;
  }
  .group,
  .run {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    cursor: pointer;
    border-radius: var(--radius);
  }
  .group {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-2);
  }
  .group:hover,
  .run:hover {
    background: var(--surface-2);
  }
  .role {
    font-weight: var(--fw-strong);
    margin-top: var(--sp-2);
  }
  .task {
    padding-left: var(--sp-4);
    font-size: var(--fs-13);
  }
  .chev {
    display: inline-block;
    transition: transform var(--dur-fast) var(--ease);
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .tid {
    font-family: var(--mono);
  }
  .title {
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    flex: 1;
  }
  .n {
    color: var(--text-faint);
    font-size: var(--fs-12);
    font-weight: var(--fw);
  }
  .live {
    color: var(--run);
    font-size: var(--fs-12);
    font-weight: var(--fw);
  }
  .run {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: 2px var(--sp-2);
    padding: var(--sp-1) var(--sp-2);
  }
  .run.depth1 {
    padding-left: var(--sp-6);
  }
  .run.depth2 {
    padding-left: var(--sp-8);
  }
  .run.selected {
    background: var(--surface-2);
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  .facts {
    grid-column: 1 / -1;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  @media (max-width: 900px) {
    .page {
      padding: var(--sp-3);
    }
    .panes {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
