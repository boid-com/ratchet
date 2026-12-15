<script lang="ts">
  import { type Command, PENDING_COMMAND_STATES, parse, TaskResponseSchema, type TaskSummary } from '@ratchet-ui/shared'
  import { formatClock } from '../../../lib/format/time.ts'
  import { commandStatus, commands } from '../../../lib/live/commands.svelte.ts'
  import HeldNote from '../../../lib/standing/HeldNote.svelte'
  import StatePill from '../../../lib/ui/StatePill.svelte'
  import { projectHref } from '../../../router.ts'
  import FeedbackPanel from '../../review/FeedbackPanel.svelte'
  import { dependentsOf, TASK_ACTION_LABELS, taskActions } from '../board.ts'
  import type { Catalogue } from '../catalogue.svelte.ts'
  import { outcomeShort, stateLook } from '../states.ts'
  import TaskControls from './TaskControls.svelte'

  /**
   * A task's summary and what can be done to it (WRK-6, WRK-7): each action says beforehand what it will do
   * and to whom, and afterwards when it happened.
   */
  let {
    project,
    task,
    tasks,
    catalogue,
    onedit,
    order = { nextInLine: false, following: null },
  }: {
    project: string
    task: TaskSummary
    tasks: readonly TaskSummary[]
    catalogue: Catalogue | null
    onedit: () => void
    /** Where the task stands in the run order: first, and which ready task would start after it (WRK-7). */
    order?: { nextInLine: boolean; following: string | null }
  } = $props()

  const look = $derived(stateLook(task.status))
  const dependents = $derived(dependentsOf(task.id, tasks))
  const offered = $derived(taskActions(task, catalogue?.specs))

  /**
   * The last change made to this task from this page (its own actions and the edit form alike), from the
   * command store: an action's row disappears as soon as the task's new state arrives, but what happened
   * stays said, with when (WRK-7).
   */
  const last = $derived<Command | undefined>(
    commands
      .list(project)
      .find((c) => c.action in TASK_ACTION_LABELS && c.targets.some((t) => t.kind === 'task' && t.id === task.id)),
  )
  const happened = $derived.by(() => {
    if (last === undefined) return null
    const label = TASK_ACTION_LABELS[last.action] ?? last.action
    if (PENDING_COMMAND_STATES.includes(last.state)) return `${label}: ${commandStatus(last).text}`
    const at = last.finishedAt ? formatClock(Date.parse(last.finishedAt)) : ''
    return last.state === 'done' && last.result?.outcome === 'ok'
      ? `${label}: done at ${at}. The task now shows its new state.`
      : `${label} did not happen: ${last.result?.message ?? last.state}.`
  })

  /** When an agent first worked with the change: the first try that started after it was made. */
  let tookUp = $state<{ n: number; at: string } | null>(null)
  // Followed as plain values: a live update gives the task a new object, not necessarily a new try.
  const taskId = $derived(task.id)
  const tries = $derived(task.tries)
  const runningTry = $derived(task.running?.n ?? null)
  $effect(() => {
    const done = last?.state === 'done' && last.result?.outcome === 'ok' ? last.finishedAt : null
    const after = done ? Date.parse(done) : Number.NaN
    void tries // ask again when a try starts
    void runningTry
    tookUp = null
    if (
      Number.isNaN(after) ||
      !['task.edit', 'task.retry', 'task.release', 'task.approve'].includes(last?.action ?? '')
    )
      return
    const controller = new AbortController()
    void fetch(`/api/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(taskId)}`, {
      signal: controller.signal,
    })
      .then(async (response) => (response.ok ? parse(TaskResponseSchema, await response.json()) : null))
      .then((answer) => {
        const first = answer?.view.attempts
          .filter((a) => a.startedAt !== null && Date.parse(a.startedAt) > after)
          .sort((a, b) => a.n - b.n)[0]
        tookUp = first?.startedAt ? { n: first.n, at: first.startedAt } : null
      })
      .catch(() => {})
    return () => controller.abort()
  })
</script>

<div class="panel" data-testid="task-panel" data-task={task.id}>
  <p><StatePill tone={look.tone} label={look.label} /> <span class="dim">{look.words}</span></p>
  {#if task.held}<HeldNote held={task.held} {project} />{/if}
  <dl>
    <dt>Tries</dt>
    <dd>
      {task.tries}{#if task.running} (try {task.running.n} is running now){/if}{#if task.latestOutcome}; last {outcomeShort(task.latestOutcome, false)}{/if}
    </dd>
    <dt>Priority</dt>
    <dd>{task.priority} <span class="dim">(lower runs first)</span></dd>
    {#if task.deps.length}<dt>Runs after</dt><dd class="mono">{task.deps.join(', ')}</dd>{/if}
    {#if dependents.length}<dt>Needed by</dt><dd class="mono">{dependents.join(', ')}</dd>{/if}
    {#if task.requirements.length}<dt>Serves</dt><dd class="mono">{task.requirements.join(', ')}</dd>{/if}
  </dl>
  <p><a href={projectHref(project, `tasks/${encodeURIComponent(task.id)}`)}>Open the task page</a></p>

  {#if task.running}
    <p class="effect" data-testid="task-running-note">
      Try {task.running.n} is running now. Ratchet edits, holds or withdraws a task only between tries; the worker on
      try {task.running.n} can be told something now through guidance on
      <a href={projectHref(project, `tasks/${encodeURIComponent(task.id)}`)}>the task page</a>: a worker that reads
      messages is told at its next step, otherwise the next try's brief has it.
    </p>
  {/if}
  {#if offered.length > 0}
    <h3>Change this task</h3>
    <TaskControls projectId={project} {task} {tasks} {offered} {order} {onedit} />
  {:else if catalogue?.status === 'ready' && catalogue.spec('task.withdraw')?.unavailableReason === 'observe-only'}
    <p class="dim">This project is observed only: nothing can be changed from here.</p>
  {/if}
  {#if happened}<p class="happened" role="status" data-testid="task-happened">{happened}</p>{/if}
  {#if tookUp}
    <p class="happened" data-testid="task-took-up">
      Then try {tookUp.n} started at {formatClock(Date.parse(tookUp.at))}, with it in its brief.
    </p>
  {/if}
  <FeedbackPanel {project} anchor={{ kind: 'task', taskId: task.id }} {catalogue} />
</div>

<style>
  .panel {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    font-size: var(--fs-14);
  }
  p {
    margin: 0;
  }
  h3 {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--text-dim);
  }
  dd {
    margin: 0;
  }
  .dim {
    color: var(--text-dim);
  }
  .mono {
    font-family: var(--mono);
  }
  .effect {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .happened {
    color: var(--ok);
    font-size: var(--fs-13);
  }
</style>
