<script lang="ts">
  import type { RunOrderEntry, TaskSummary } from '@ratchet-ui/shared'
  import { shortLabel, type WorkLabels } from '../../lib/live/work-labels.svelte.ts'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { pathOf } from '../../router.ts'
  import { progressGroups } from './now-model.ts'

  /**
   * NOW-8: by requirement, finished · being built · next, one row each, naming the task being built and the
   * next one as Ratchet's own report does (`progress.mjs`); work mapped to nothing is a row of its own ("Not
   * mapped"), never hidden.
   */
  let {
    projectId,
    tasks,
    order,
    labels,
  }: { projectId: string; tasks: TaskSummary[]; order: RunOrderEntry[]; labels?: WorkLabels | undefined } = $props()

  const groups = $derived(progressGroups(tasks, order))
</script>

<Panel title="Progress" subtitle="by requirement" testid="progress">
  {#if groups.length === 0}
    <EmptyState title="No tasks yet" compact>
      <p>The planner writes tasks from the goal; they appear here grouped by the requirement they serve.</p>
    </EmptyState>
  {:else}
    <table class="groups">
      <caption class="sr-only">Tasks by requirement</caption>
      <thead class="sr-only">
        <tr><th scope="col">Requirement</th><th scope="col">Share finished</th><th scope="col">Counts</th></tr>
      </thead>
      <tbody>
        {#each groups as group (group.key ?? '')}
          {@const total = group.finished.length + group.building.length + group.next.length + group.waiting}
          {@const words = group.key === null ? null : (labels?.label(group.key) ?? null)}
          <tr data-testid={`progress-${group.key ?? 'not-mapped'}`}>
            <th scope="row" class="name" class:unmapped={group.key === null} title={words ?? undefined}>
              {#if group.key === null}Not mapped{:else if words}<span class="words">{shortLabel(words)}</span><span
                  class="id">{group.key}</span
                >{:else}{group.key}{/if}
              {#snippet what(label: string, list: TaskSummary[], testid: string)}
                {#if list.length > 0}
                  {@const first = list[0] as TaskSummary}
                  <span class="what" data-testid={testid}
                    >{label}: <a href={pathOf('p', projectId, 'tasks', first.id)}>{first.title || first.id}</a
                    >{list.length > 1 ? ` and ${list.length - 1} more` : ''}</span
                  >
                {/if}
              {/snippet}
              {@render what('Being built', group.building, 'progress-building')}
              {@render what('Next', group.next, 'progress-next')}
            </th>
            <td class="bar-cell">
              <div class="bar" aria-hidden="true">
                <span class="done" style:width={`${(group.finished.length / total) * 100}%`}></span>
                <span class="now" style:width={`${(group.building.length / total) * 100}%`}></span>
              </div>
            </td>
            <td class="counts">
              {group.finished.length} finished{#if group.building.length > 0}{`, ${group.building.length} being built`}{/if}{#if group.next.length > 0}{`, ${group.next.length} next`}{/if}{#if group.waiting > 0}{`, ${group.waiting} waiting`}{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</Panel>

<style>
  .groups {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fs-13);
  }
  .groups tr + tr th,
  .groups tr + tr td {
    border-top: 1px solid var(--border);
  }
  th,
  td {
    padding: 6px 0;
  }
  .name {
    width: 45%;
    padding-right: var(--sp-3);
    font-weight: var(--fw-strong);
    text-align: left;
  }
  .words {
    display: block;
    overflow-wrap: anywhere;
  }
  .id {
    display: block;
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-12);
    font-weight: var(--fw);
  }
  .what {
    display: block;
    color: var(--text-dim);
    font-size: var(--fs-12);
    font-weight: var(--fw);
    overflow-wrap: anywhere;
  }
  /* A task often serves several requirements: its name repeats, so it stays quiet (underlined, not coloured). */
  .what a {
    color: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
  }
  .what a:hover {
    color: var(--text);
  }
  .name.unmapped {
    color: var(--text-dim);
    font-style: italic;
  }
  .bar-cell {
    width: 25%;
  }
  .bar {
    display: flex;
    height: 6px;
    border-radius: 3px;
    background: var(--surface-2);
    overflow: hidden;
  }
  .done {
    background: var(--ok);
  }
  .now {
    background: var(--run);
  }
  .counts {
    padding-left: var(--sp-3);
    color: var(--text-dim);
    text-align: right;
    white-space: nowrap;
  }
  /* On a phone each requirement takes two lines: its name, then its bar beside the counts. */
  @media (max-width: 699px) {
    .groups tbody tr {
      display: grid;
      grid-template-columns: minmax(4rem, 1fr) auto;
      align-items: center;
      column-gap: var(--sp-3);
    }
    .groups tbody th {
      grid-column: 1 / -1;
      width: auto;
      padding-bottom: 2px;
    }
    .groups tbody td,
    .groups tr + tr td {
      padding-top: 0;
      border-top: 0;
    }
    .bar-cell {
      width: auto;
    }
    .counts {
      padding-left: 0;
    }
  }
</style>
