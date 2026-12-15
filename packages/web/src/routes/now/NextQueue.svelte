<script lang="ts">
  import type { RunOrder, TaskSummary } from '@ratchet-ui/shared'
  import { showTaskId } from '../../lib/format/task-id.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Icon from '../../lib/ui/Icon.svelte'
  import { projectHref } from '../../router.ts'
  import TaskEdit from '../task/TaskEdit.svelte'
  import { nextTasks } from './now-model.ts'

  let {
    projectId,
    tasks,
    order,
    editable,
    forbidden,
  }: {
    projectId: string
    tasks: ReadonlyMap<string, TaskSummary>
    order: RunOrder | null
    editable: boolean
    forbidden: string[]
  } = $props()

  const queue = $derived(nextTasks(order?.entries ?? [], tasks))
  const work = $derived(projectHref(projectId, 'work', nav.at))
  let editing = $state<string | null>(null)
  let open = $state(false)
</script>

<section class="work-list" data-testid="up-next" aria-labelledby="queue-heading">
  <header>
    <h2 id="queue-heading">Up next</h2>
    <a class="more" href={work}>All work <Icon name="forward" size={14} /></a>
  </header>
  {#if !order}
    <p class="empty">The run order is unavailable.</p>
  {:else if queue.length === 0}
    <p class="empty">No task is ready to start.</p>
  {:else}
    <ol>
      {#each queue.slice(0,3) as task,i (task.id)}
        <li data-testid={`next-${task.id}`}>
          <span class="order">{i+1}</span>
          <div>
            <a class="title" href={projectHref(projectId,`tasks/${encodeURIComponent(task.id)}`,nav.at)}>{task.title || task.id}</a>
            {#if task.title && showTaskId(task.id,task.title)}<p class="meta">{task.id}</p>{/if}
          </div>
          {#if editable}
            <Button size="sm" variant="quiet" icon="edit" aria-label={`Edit ${task.title || task.id}`} onclick={() => {editing=task.id;open=true}}>Edit</Button>
          {/if}
        </li>
      {/each}
    </ol>
    {#if queue.length>3}<a class="more" href={work}>{queue.length - 3} more in the queue</a>{/if}
  {/if}
</section>

{#if open && editing && editable}
  <TaskEdit bind:open {projectId} taskId={editing} tasks={[...tasks.values()]} {forbidden} />
{/if}

<style>
  .order {
    color: var(--text-faint);
    text-align: center;
    width: 16px;
  }
</style>
