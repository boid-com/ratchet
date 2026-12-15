<script lang="ts" module>
  import type { ActionName, ActionSpec } from '@ratchet-ui/shared'

  /**
   * The last catalogue read for each project, shown at once when a Task page of it is opened again (Back,
   * Forward, another task) while the fresh one is read: the panel then comes with the page's first paint
   * and moves nothing under the owner (ruling 33).
   */
  const lastSpecs = new Map<string, ReadonlyMap<ActionName, ActionSpec>>()
</script>

<script lang="ts">
  import {
    ACTIVITY_WORDS,
    type ActivityKind,
    type Attempt,
    type ProjectMode,
    type RunOrderEntry,
    type TaskSummary,
  } from '@ratchet-ui/shared'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { taskActions } from '../work/board.ts'
  import TaskControls from '../work/board/TaskControls.svelte'
  import { useCatalogue } from '../work/catalogue.svelte.ts'
  import TaskEdit from './TaskEdit.svelte'

  /**
   * What can be done to the task from its own page (FU2 item 4, UX §5.4): the actions the board offers for
   * it, each saying beforehand what it will do, and "Cancel this try" while a try's worker works (CORE-6).
   * Only what the project's Ratchet can do now is offered (the action catalogue), and nothing on a project
   * only observed: that is known from the project's mode at once, so its line is there from the first paint.
   */
  let {
    projectId,
    mode,
    task,
    tasks,
    running,
    runOrder,
    forbidden,
  }: {
    projectId: string
    /** How this interface holds the project: an observed one offers nothing and reads no catalogue. */
    mode: ProjectMode
    /** The task as the project's live view has it (status, dependencies). */
    task: TaskSummary
    tasks: readonly TaskSummary[]
    /** The try running now, with its current step; null when none runs. */
    running: Attempt | null
    /** Ratchet's run order, for what a hold or a withdrawal does to the line. */
    runOrder: readonly RunOrderEntry[]
    /** Paths an agent must never see (the repository, the state directory), for the edit form. */
    forbidden: readonly string[]
  } = $props()

  const observed = $derived(mode === 'observe')
  const catalogue = useCatalogue(() => (observed ? null : projectId || null))
  /** The catalogue once read; until then the last one read for this project, if any. */
  const specs = $derived(
    catalogue.current?.status === 'ready' ? catalogue.current.specs : (lastSpecs.get(projectId) ?? null),
  )
  $effect(() => {
    if (catalogue.current?.status === 'ready' && specs !== null) lastSpecs.set(projectId, specs)
  })
  const offered=$derived(taskActions(task,specs))
  /** The task's place in Ratchet's run order: first in line, and the ready task that would start after it. */
  const order = $derived.by(() => {
    const line = runOrder
      .filter((entry) => entry.position !== null)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    const at = line.findIndex((entry) => entry.taskId === task.id)
    return { nextInLine: at === 0, following: at >= 0 ? (line[at + 1]?.taskId ?? null) : null }
  })
  const seen = $derived({ [`task:${task.id}`]: task.updatedAt ?? '' })

  // Ratchet cancels a try only while its worker works (`cancel.mjs`): in its other steps it refuses.
  const cancel = $derived(
    running !== null && specs?.get('task.cancel')?.available ? specs.get('task.cancel') : undefined,
  )
  const working = $derived(running?.step === 'worker')
  const notNow = $derived.by(() => {
    if (running === null || cancel === undefined || working) return null
    const step = running.step === null ? 'between two steps' : ACTIVITY_WORDS[running.step as ActivityKind]
    return `Try ${running.n} is ${step} now, not writing code: a try can be cancelled only while its worker works.`
  })

  let editing = $state(false)

</script>

{#if observed}
  <p class="observed" data-testid="task-actions-observed">This project is observed only: nothing can be changed from here.</p>
{:else if cancel !== undefined || offered.length > 0}
  <Panel title="Change this task" testid="task-actions">
    {#if cancel !== undefined && running !== null && working}
      <div class="action" data-testid="task-action" data-action="task.cancel">
        <p class="effect">
          Stops try {running.n} now. Ratchet records a manual stop and returns this task to the queue. Other workers continue.
        </p>
        <CommandButton
          {projectId}
          action="task.cancel"
          params={{ taskId: task.id, attempt: running.n }}
          spec={cancel}
          label="Cancel this try"
          consequence={`Stops try ${running.n} of ${task.id} now: its worker is killed within seconds and the try is recorded as stopped by hand, not as a failure. Other running work continues. If this try has already ended, nothing is stopped.`}
          reasonParam="reason"
          variant="danger"
          size="sm"
          {seen}
          testid="task-cancel"
        />
      </div>
    {:else if notNow !== null}
      <p class="effect" data-testid="task-cancel-not-now">{notNow}</p>
    {/if}
    <TaskControls {projectId} {task} {tasks} {order} {offered} onedit={()=> (editing=true)} />
  </Panel>
{/if}
{#if editing}
  <!-- Outside the panel: the form stays open if the task changes while it is being edited. -->
  <TaskEdit bind:open={editing} {projectId} taskId={task.id} {tasks} {forbidden} />
{/if}

<style>
  .observed {
    margin: 0;
    padding: 0 var(--sp-4);
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .action {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: var(--sp-2) 0;
  }
  .effect {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .action :global(.danger) {
    color: var(--bad);
    border-color: var(--border-strong);
    background: transparent;
  }
  .action :global(.danger:hover){ background: var(--bad-bg); }
</style>
