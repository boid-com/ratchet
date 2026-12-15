<script lang="ts">
  import type { ActionName, ActionSpec, TaskSummary } from '@ratchet-ui/shared'
  import CommandButton from '../../../lib/live/CommandButton.svelte'
  import Button from '../../../lib/ui/Button.svelte'
  import { dependentsOf, effectBefore, TASK_ACTION_LABELS, withdrawFallout } from '../board.ts'

  /** The board and task page share exactly the same actions and command payloads. */
  let {
    projectId,
    task,
    tasks,
    offered,
    order,
    onedit,
  }: {
    projectId: string
    task: TaskSummary
    tasks: readonly TaskSummary[]
    offered: readonly ActionSpec[]
    order: { nextInLine: boolean; following: string | null }
    onedit: () => void
  } = $props()

  const dependents = $derived(dependentsOf(task.id, tasks))
  const fallout = $derived(withdrawFallout([task.id], tasks))
  const finished = $derived(tasks.filter((t) => t.id !== task.id && (t.status === 'accepted' || t.status === 'merged')))
  let replacement = $state('')
  const picked = $derived(finished.some((other) => other.id === replacement) ? replacement : '')
  function params(name: ActionName): Record<string, unknown> {
    if (name === 'task.approve') return { taskIds: [task.id] }
    if (name === 'task.replace') return { taskId: task.id, replacementId: picked }
    return { taskId: task.id }
  }
</script>

{#each offered as spec (spec.name)}
  {@const name=spec.name}
  <div class="action" data-testid="task-action" data-action={name}>
    <p class="effect">{effectBefore(name,task,{
      dependents,fallout,...order,
      ...(name==='task.replace'&&picked?{replacement:picked}:{})
    })}</p>
    {#if name==='task.edit'}
      <Button size="sm" icon="edit" onclick={onedit} data-testid="task-edit">Edit</Button>
    {:else}
      {#if name==='task.replace'}
        <label class="pick">Replaced by
          <select value={picked} onchange={(event) => (replacement = event.currentTarget.value)} data-testid="replace-with">
            <option value="">Choose finished work…</option>
            {#each finished as other (other.id)}
              <option value={other.id}>{other.id} · {other.title}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if name!=='task.replace'||picked}
        <CommandButton {projectId} action={name} params={params(name)} {spec} label={TASK_ACTION_LABELS[name]}
          size="sm" seen={{[`task:${task.id}`]:task.updatedAt ?? ''}}
          {...name==='task.hold'?{reasonParam:'reason'}:{}} testid="task-command" />
      {/if}
    {/if}
  </div>
{/each}

<style>
  .action {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2) var(--sp-4);
    padding-block: var(--sp-3);
    min-width: 0;
  }
  .action:first-child { padding-top: 0; }
  .action:last-child { padding-bottom: 0; }
  .action + .action { border-top: 1px solid var(--border); }
  .effect, .pick {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .effect { flex: 1 1 16em; }
  .pick {
    min-width: 0;
    display: grid;
    gap: var(--sp-1);
  }
  select {
    min-width: 0;
    width: 100%;
    font: inherit;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-2);
  }
  .action :global(.danger) {
    background: transparent;
    border-color: var(--border-strong);
    color: var(--bad);
  }
  .action :global(.danger:hover) { background: var(--bad-bg); }
</style>
