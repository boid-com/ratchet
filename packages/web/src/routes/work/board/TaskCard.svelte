<script lang="ts">
  import { type RunOrderEntry, type TaskSummary, WAIT_KIND_WORDS, type WaitKind } from '@ratchet-ui/shared'
  import { commands } from '../../../lib/live/commands.svelte.ts'
  import { heldSentence } from '../../../lib/standing/held.ts'
  import { guidedMark, outcomeShort, stateLook } from '../states.ts'

  /** A task on the board (UX §5.3): state, id, title, tries, its place in the run order, what it waits for. */
  let {
    project,
    task,
    position = null,
    waitsFor = null,
    selected = false,
    onselect,
    onopen,
    draggable = false,
    moving = false,
    stuck = false,
    children,
  }: {
    project: string
    task: TaskSummary
    position?: number | null
    waitsFor?: RunOrderEntry['waitsFor']
    selected?: boolean
    onselect?: ((checked: boolean) => void) | undefined
    onopen?: (() => void) | undefined
    draggable?: boolean
    moving?: boolean
    /** The supervisor looks stuck: a try it calls running shows no sign of life. */
    stuck?: boolean
    children?: import('svelte').Snippet
  } = $props()

  const look = $derived(stateLook(task.status))
  const pending = $derived(commands.pendingFor(project, { kind: 'task', id: task.id }))
  const guided = $derived(guidedMark(task.tries, task.guidedTries ?? 0, task.running))
  const held = $derived(task.held ? heldSentence(task.held.reason) : null)
</script>

<article
  class="card {look.tone}"
  class:moving
  class:selected
  draggable={draggable ? 'true' : undefined}
  data-testid="task-card"
  data-task={task.id}
  data-state={task.status}
  data-held={task.held?.reason}
  aria-label="{task.id}, {look.label}: {task.title}{held ? `. ${held}` : ''}"
>
  <div class="top">
    {#if onselect}
      <input
        type="checkbox"
        checked={selected}
        aria-label="Select {task.id}"
        onchange={(event) => onselect?.((event.currentTarget as HTMLInputElement).checked)}
        data-testid="task-select"
      />
    {/if}
    <span class="pill" title={look.words}><span aria-hidden="true">{look.glyph}</span> {look.label}</span>
    <span class="id">{task.id}</span>
    {#if position !== null}<span class="position" title="Starts in this order">#{position}</span>{/if}
  </div>
  <button type="button" class="title" onclick={() => onopen?.()} data-testid="task-open">{task.title}</button>
  <div class="meta">
    {#if task.running && stuck}
      <span class="stuck" data-testid="task-stuck" title="The supervisor keeps its lock but shows no sign of life"
        >try {task.running.n}: no sign of life</span
      >
    {:else if task.running}
      <span>try {task.running.n} running</span>
    {:else if task.tries > 0}
      <span>{task.tries} {task.tries === 1 ? 'try' : 'tries'}{#if task.latestOutcome}, last {outcomeShort(task.latestOutcome, false)}{/if}</span>
    {/if}
    {#if guided}<span class="guided" title={guided.words} data-testid="task-guided">{guided.text}</span>{/if}
    {#if task.reviewerChecks > 0}<span>{task.reviewerChecks} reviewer {task.reviewerChecks === 1 ? 'check' : 'checks'}</span>{/if}
  </div>
  {#if held}<p class="held" data-testid="task-held-line">{held}</p>{/if}
  {#if waitsFor}
    {@const words = WAIT_KIND_WORDS[waitsFor.kind as WaitKind] ?? waitsFor.kind}
    <p class="waits">
      {words.charAt(0).toUpperCase()}{words.slice(1)}{#if waitsFor.taskIds.length}: {waitsFor.taskIds.join(', ')}{/if}
    </p>
  {/if}
  {#if pending.length > 0}
    <p class="pending" data-testid="task-pending">
      {pending.length === 1 ? 'A change is' : `${pending.length} changes are`} on the way
    </p>
  {/if}
  {@render children?.()}
</article>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-left: 4px solid var(--mute);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--fs-13);
    transition:
      transform 200ms ease-out,
      opacity 200ms;
  }
  .card.selected {
    border-color: var(--accent);
  }
  .card.moving {
    border-style: dashed;
    border-left-style: solid;
  }
  .card[draggable='true'] {
    cursor: grab;
  }
  .ok {
    border-left-color: var(--ok);
  }
  .run {
    border-left-color: var(--run);
  }
  .wait {
    border-left-color: var(--wait);
  }
  .warn {
    border-left-color: var(--warn);
  }
  .bad {
    border-left-color: var(--bad);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .pill {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
  }
  .ok .pill {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .run .pill {
    background: var(--run-bg);
    color: var(--run);
  }
  .wait .pill {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .warn .pill {
    background: var(--warn-bg);
    color: var(--warn);
  }
  .bad .pill {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .mute .pill {
    background: var(--mute-bg);
    color: var(--mute);
  }
  .id {
    font-family: var(--mono);
    color: var(--text-dim);
  }
  .position {
    margin-left: auto;
    font-family: var(--mono);
    color: var(--wait);
    font-weight: var(--fw-strong);
  }
  .title {
    all: unset;
    cursor: pointer;
    color: var(--text);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .title:hover {
    text-decoration: underline;
  }
  .title:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 10px;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  /* GDN-5: the mark the Task page's ladder and the Agents page give a guided try. */
  .guided {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    background: var(--wait-bg);
    color: var(--wait);
    font-weight: var(--fw-strong);
  }
  /* RS-4: a held task (S5, S6) waits for a person; the panel and the task page say what ends it. */
  .held {
    margin: 0;
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    color: var(--warn);
  }
  .waits,
  .pending {
    margin: 0;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .pending {
    color: var(--run);
  }
  @media (prefers-reduced-motion: reduce) {
    .card {
      transition: none;
    }
  }
  .stuck {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
</style>
