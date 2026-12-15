<script lang="ts">
  import {
    type AgentRun,
    RUN_ROLE_WORDS,
    type RunRole,
    rollUpUsage,
    type Series,
    SeriesSchema,
  } from '@ratchet-ui/shared'
  import { capital } from '../../lib/transcript/format.ts'
  import { projectHref } from '../../router.ts'
  import { formatCost } from '../format/time.ts'
  import { api } from '../live/api.ts'
  import Panel from '../ui/Panel.svelte'
  import Tabs from '../ui/Tabs.svelte'
  import UsageTable from './UsageTable.svelte'
  import { dayWords, figureWords, localDay } from './words.ts'

  /**
   * Usage and cost of agent runs (lane F, C8): per role, per day and per task, summed from what each run
   * reported; Ratchet's own count of cloud calls and dollars per day beside it (the server's samples).
   * `views` picks the tabs: the Agents page shows all three, a task page only its roles.
   */
  let {
    projectId,
    runs,
    titles = new Map(),
    views = ['role', 'day', 'task'],
    collapsed = $bindable(false),
    testid = 'usage-panel',
  }: {
    projectId: string
    runs: readonly AgentRun[]
    titles?: ReadonlyMap<string, string>
    views?: readonly ('role' | 'day' | 'task')[]
    collapsed?: boolean
    testid?: string
  } = $props()

  const rollup = $derived(rollUpUsage(runs, localDay))
  /** The totals in one line, for the title of a collapsed panel. */
  const summary = $derived.by(() => {
    const cost = figureWords(rollup.total, 'usd')
    const tokens = figureWords(rollup.total, 'totalTokens')
    // A partial figure says how many runs it covers: "16,252,410 tokens (345 of 505 runs)".
    const of = (words: { coverage: string | null }) => (words.coverage ? ` (${words.coverage})` : '')
    return `${rollup.total.runs} ${rollup.total.runs === 1 ? 'run' : 'runs'} · ${tokens.reported ? `${tokens.text} tokens${of(tokens)}` : 'tokens not reported'} · ${cost.reported ? `${cost.text}${of(cost)}` : 'cost not reported'}`
  })
  let view = $state<string>('role')
  const TAB_WORDS = { role: 'By role', day: 'By day', task: 'By task' } as const

  // Ratchet's own budget counter per UTC day, as the server sampled it (F3); only for the Agents page.
  let budgetDays = $state.raw<Series['days']>([])
  $effect(() => {
    if (!views.includes('day')) return
    const controller = new AbortController()
    api
      .get(`/api/projects/${encodeURIComponent(projectId)}/series`, SeriesSchema, controller.signal)
      .then((series) => {
        budgetDays = series.days.filter((day) => day.calls !== null)
      })
      .catch(() => {
        budgetDays = []
      })
    return () => controller.abort()
  })
</script>

  {#snippet table(which: string)}
    {#if which === 'role'}
      <UsageTable
        caption="Usage and cost by role"
        groupHeading="Role"
        rows={rollup.byRole.map((group) => ({
          key: group.key,
          label: capital(RUN_ROLE_WORDS[group.key as RunRole] ?? group.key),
          totals: group.totals,
        }))}
        total={rollup.total}
        testid="usage-by-role"
      />
    {:else if which === 'day'}
      <UsageTable
        caption="Usage and cost by day"
        groupHeading="Day"
        rows={rollup.byDay.map((group) => ({ key: group.key, label: dayWords(group.key), totals: group.totals }))}
        total={rollup.total}
        testid="usage-by-day"
      />
      {#if budgetDays.length > 0}
        <p class="budget" data-testid="usage-budget">
          Ratchet's own count of cloud use (per UTC day, from when this server watched):
          {#each budgetDays as day, i (day.day)}{i > 0 ? ' · ' : ' '}{dayWords(day.day)}: {day.calls} calls, {formatCost(day.usd ?? 0)}{/each}.
        </p>
      {/if}
    {:else}
      <UsageTable
        caption="Usage and cost by task"
        groupHeading="Task"
        rows={rollup.byTask.map((group) => ({
          key: group.key,
          label: titles.get(group.key) ? `${group.key} · ${titles.get(group.key)}` : group.key,
          href: projectHref(projectId, `tasks/${encodeURIComponent(group.key)}`),
          totals: group.totals,
        }))}
        testid="usage-by-task"
      />
    {/if}
  {/snippet}

{#if runs.length > 0}
  <Panel title="Usage and cost" subtitle={summary} collapsible bind:collapsed {testid}>
    {#if views.length > 1}
      <Tabs
        tabs={views.map((id) => ({ id, label: TAB_WORDS[id] }))}
        bind:selected={view}
        label="Group usage"
        testid="usage-tabs"
        panel={table}
      />
    {:else}
      {@render table(views[0] ?? 'role')}
    {/if}
    <p class="note">Figures as each agent run reported them; a figure a runtime does not count says so.</p>
    {#if rollup.total.unreported > 0}
      <p class="note">
        {rollup.total.unreported} of {rollup.total.runs} runs reported no figures at all (their runtime does not count
        them).
      </p>
    {/if}
  </Panel>
{/if}

<style>
  .budget,
  .note {
    margin: var(--sp-2) 0 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
</style>
