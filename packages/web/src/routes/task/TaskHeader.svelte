<script lang="ts">
  import {
    ordinal,
    statusReasonWords,
    TASK_FLAG_WORDS,
    TASK_STATUS_WORDS,
    type TaskStatus,
    type TaskView,
    WAIT_KIND_WORDS,
  } from '@ratchet-ui/shared'
  import { showTaskId } from '../../lib/format/task-id.ts'
  import type { ProjectStore } from '../../lib/live/project.svelte.ts'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import type { Tone } from '../../lib/ui/tone.ts'
  import { pathOf, projectHref } from '../../router.ts'

  /** TSK-1: title, state and its reason, priority and place in line, dependencies both ways, requirements, flags. */
  let { view, project, projectId }: { view: TaskView; project: ProjectStore | null; projectId: string } = $props()

  const task = $derived(view.task)
  /** The task is running by Ratchet's record, but the project's supervisor stopped answering. */
  const stuck = $derived(task.status === 'running' && project?.runState?.state === 'stuck')
  const order = $derived(project?.runOrder?.entries.find((entry) => entry.taskId === task.id) ?? null)
  const dependents = $derived(
    project === null
      ? []
      : [...project.tasks.values()].filter((other) => other.deps.includes(task.id)).map((other) => other.id),
  )
  const TONES: Partial<Record<string, Tone>> = {
    running: 'run',
    ready: 'wait',
    accepted: 'ok',
    merged: 'ok',
    blocked: 'warn',
    failed: 'bad',
    rejected: 'bad',
    superseded: 'mute',
  }
  const statusWords = $derived(TASK_STATUS_WORDS[task.status as TaskStatus] ?? task.status)
  const taskHref = (id: string) => pathOf('p', projectId, 'tasks', id)
</script>

<header class="header" data-testid="task-header">
  <div class="heading">
    <h1>{task.title || task.id}</h1>
    {#if task.title && showTaskId(task.id,task.title)}<span class="id">{task.id}</span>{/if}
  </div>
  <div class="state">
    <StatePill tone={TONES[task.status] ?? 'mute'} label={statusWords} pulse={task.status === 'running' && !stuck} testid="task-status" />
    {#if stuck}
      <!-- Ratchet's record says running; the fact beside it says nobody runs it (r-lane-c-pass-4 item 1). -->
      <span class="reason stuck" data-testid="task-stuck">
        Ratchet still records it as being worked on; the supervisor stopped answering
        <RelativeTime at={project?.runState?.since ?? null} fallback="some time ago" />
      </span>
    {:else if statusReasonWords(task.statusReason)}
      <span class="reason" title={task.statusReason}>{statusReasonWords(task.statusReason)}</span>
    {/if}
  </div>
  <dl class="facts">
    <div><dt>Priority</dt><dd>{task.priority}</dd></div>
    {#if order !== null}
      <div>
        <dt>In line</dt>
        <dd data-testid="task-position">
          {#if order.position !== null}
            {order.position === 1 ? 'starts next' : `${ordinal(order.position)} to start`}
          {:else if order.waitsFor !== null}
            waits for {WAIT_KIND_WORDS[order.waitsFor.kind]}{order.waitsFor.taskIds.length > 0 ? `: ${order.waitsFor.taskIds.join(', ')}` : ''}
          {:else}
            cannot start now
          {/if}
        </dd>
      </div>
    {/if}
    {#if task.deps.length>0}
    <div>
      <dt>Depends on</dt>
      <dd>
        {#each task.deps as dep, index (dep)}{index > 0 ? ', ' : ''}<a href={taskHref(dep)}>{dep}</a>{/each}
      </dd>
    </div>
    {/if}
    {#if dependents.length>0}
    <div>
      <dt>Needed by</dt>
      <dd>
        {#each dependents as dep, index (dep)}{index > 0 ? ', ' : ''}<a href={taskHref(dep)}>{dep}</a>{/each}
      </dd>
    </div>
    {/if}
    {#if task.requirements.length > 0 || task.element !== null}
      <div>
        <dt>Serves</dt>
        <dd>{[...task.requirements, ...(task.element === null ? [] : [task.element])].join(', ')}</dd>
      </div>
    {/if}
    <div>
      <!-- TSK-1 "the guidance in force": Ratchet puts both in every worker's brief; this task's own messages
           are in the guidance panel below. -->
      <dt>Project rules</dt>
      <dd data-testid="task-guidance-in-force">
        <a href={projectHref(projectId, 'steer')}>standing decisions and lessons</a>
      </dd>
    </div>
    {#if task.flags.length > 0}
      <div>
        <dt>Flags</dt>
        <dd>{task.flags.map((flag) => TASK_FLAG_WORDS[flag as keyof typeof TASK_FLAG_WORDS] ?? flag).join(', ')}</dd>
      </div>
    {/if}
  </dl>
  {#if task.goal}
    <details class="goal">
      <summary>Goal and acceptance</summary>
      <p class="text">{task.goal}</p>
      {#if task.acceptance.length > 0}
        <ol class="acceptance">
          {#each task.acceptance as statement, index (index)}<li>{statement}</li>{/each}
        </ol>
      {/if}
    </details>
  {/if}
</header>

<style>
  .reason.stuck {
    color: var(--warn);
  }
  .header {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .heading {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2) var(--sp-3);
    align-items: baseline;
    overflow-wrap: anywhere;
  }
  .id {
    margin: 0;
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-13);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
  }
  .state {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .reason {
    color: var(--text-dim);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-6);
    margin: 0;
    font-size: var(--fs-13);
  }
  .facts div {
    display: flex;
    gap: var(--sp-2);
    min-width: 0;
  }
  dd { overflow-wrap: anywhere; }
  dt {
    color: var(--text-faint);
  }
  dd {
    margin: 0;
  }
  a {
    color: var(--accent);
  }
  .goal summary {
    cursor: pointer;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .acceptance {
    margin: 0;
    padding-left: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
</style>
