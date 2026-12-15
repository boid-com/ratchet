<script lang="ts">
  import { FAILURE_CLASS_WORDS, type TaskSummary, tryWords } from '@ratchet-ui/shared'
  import Badge from '../../lib/ui/Badge.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { pathOf } from '../../router.ts'
  import { notGoingWell } from './now-model.ts'

  /** NOW-9: tasks on their third try or later, or with three or more reviewer-added checks. */
  let { projectId, tasks }: { projectId: string; tasks: Iterable<TaskSummary> } = $props()

  const rows = $derived(notGoingWell(tasks))
</script>

{#if rows.length > 0}
  <Panel title="Not going well" count={rows.length} testid="not-going-well">
    <ul class="rows">
      {#each rows as row (row.task.id)}
        <li data-testid={`struggling-${row.task.id}`}>
          <a class="task" href={pathOf('p', projectId, 'tasks', row.task.id)}
            ><code>{row.task.id}</code> {row.task.title}</a
          >
          <p class="facts">
            <span>{row.tries} {row.tries === 1 ? 'try' : 'tries'}</span>
            {#if (row.task.guidedTries ?? 0) > 0}<span data-testid="struggling-guided"
                >· {row.task.guidedTries} guided by the operator</span
              >{/if}
            {#if row.checks > 0}<span>· {row.checks} {row.checks === 1 ? 'check' : 'checks'} added by the reviewer</span>{/if}
          </p>
          {#if row.task.latestOutcome}
            <p class="last">
              Last time: {tryWords({ outcome: row.task.latestOutcome, killReason: null })}.
              {#if row.task.latestFailureClass}<Badge tone="warn">{FAILURE_CLASS_WORDS[row.task.latestFailureClass]}</Badge
                >{/if}
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  </Panel>
{/if}

<style>
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .task {
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .task code {
    color: var(--text-dim);
    font-weight: var(--fw);
    font-size: var(--fs-12);
  }
  .facts,
  .last {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .last {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
</style>
