<script lang="ts">
  import type { TaskSummary } from '@ratchet-ui/shared'
  import { heldSentence } from '../../../lib/standing/held.ts'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import Table from '../../../lib/ui/Table.svelte'
  import type { Column, Sort } from '../../../lib/ui/types.ts'
  import type { BoardCard } from '../board.ts'
  import { keepPlace, keptScroll, placeOf } from '../places.ts'
  import { guidedMark, outcomeShort, stateLook } from '../states.ts'

  /**
   * The list (WRK-3, UX §5.3): every task with id, title, state, priority, run position, tries, last
   * outcome, requirements and last change; sortable by any column; rows selectable.
   */
  let {
    project = '',
    cards,
    selection,
    onselect,
    onopen,
    selected = null,
    selectable = false,
  }: {
    /** Whose list: its order and scroll are kept per history entry (ruling 33). */
    project?: string
    cards: BoardCard[]
    selection: ReadonlySet<string>
    onselect: (taskId: string, checked: boolean) => void
    onopen: (taskId: string) => void
    selected?: string | null
    /** Show row checkboxes (only where something can be done with several tasks). */
    selectable?: boolean
  } = $props()

  // Where the owner left the list's order on this history entry, else the run order.
  const leftOrder = () => placeOf<Sort | null>(project, 'list-order')
  let sort = $state<Sort | null>(leftOrder() ?? { id: 'position', dir: 'asc' })
  $effect(() => keepPlace(project, 'list-order', $state.snapshot(sort)))

  const all: Column<BoardCard>[] = [
    { id: 'pick', label: '', width: '2.5rem' },
    { id: 'id', label: 'Task', value: (c) => c.task.id, width: '7rem', hideBelow: 700 },
    { id: 'title', label: 'Title', value: (c) => c.task.title },
    { id: 'state', label: 'State', value: (c) => stateLook(c.task.status).label, width: '9rem' },
    { id: 'priority', label: 'Priority', value: (c) => c.task.priority, align: 'end', width: '5rem', hideBelow: 1100 },
    { id: 'position', label: 'Runs', value: (c) => c.position, align: 'end', width: '4.5rem', hideBelow: 700 },
    { id: 'tries', label: 'Tries', value: (c) => c.task.tries, align: 'end', width: '7.5rem', hideBelow: 700 },
    { id: 'outcome', label: 'Last try', value: (c) => c.task.latestOutcome, width: '10rem', hideBelow: 1100 },
    {
      id: 'requirements',
      label: 'Serves',
      value: (c) => c.task.requirements.join(' ') || null,
      width: '8rem',
      hideBelow: 1100,
    },
    { id: 'updated', label: 'Changed', value: (c) => c.task.updatedAt, width: '8rem', hideBelow: 700 },
  ]
  const columns = $derived(selectable ? all : all.filter((c) => c.id !== 'pick'))
</script>

<div class="list" data-testid="work-list" {@attach keptScroll(project, 'list')}>
  <Table
    {columns}
    rows={cards}
    key={(c) => c.task.id}
    bind:sort
    caption="Tasks of this project"
    animated
    {selected}
    onactivate={(c) => onopen(c.task.id)}
    testid="work-table"
  >
    {#snippet cell(card: BoardCard, column: Column<BoardCard>)}
      {@const task: TaskSummary = card.task}
      {#if column.id === 'pick'}
        <input
          type="checkbox"
          checked={selection.has(task.id)}
          aria-label="Select {task.id}"
          onclick={(event) => event.stopPropagation()}
          onchange={(event) => onselect(task.id, (event.currentTarget as HTMLInputElement).checked)}
          data-testid="row-select"
        />
      {:else if column.id === 'id'}
        <span class="mono">{task.id}</span>
      {:else if column.id === 'title'}
        <span class="title">{task.title || task.id}</span>
        <span class="mobile-id mono">{task.id}</span>
      {:else if column.id === 'state'}
        {@const look = stateLook(task.status)}
        <span class="pill {look.tone}" title={look.words}><span aria-hidden="true">{look.glyph}</span> {look.label}</span>
        {#if task.held}<span class="held" title={heldSentence(task.held.reason)} data-testid="row-held">held</span>{/if}
      {:else if column.id === 'priority'}
        {task.priority}
      {:else if column.id === 'position'}
        {card.position === null ? '' : `#${card.position}`}
      {:else if column.id === 'tries'}
        {@const guided = guidedMark(task.tries, task.guidedTries ?? 0, task.running)}
        {task.tries}{#if guided}{' '}<span class="guided" title={guided.words} data-testid="row-guided">{guided.text}</span>{/if}
      {:else if column.id === 'outcome'}
        {task.running ? `try ${task.running.n} running` : outcomeShort(task.latestOutcome, false)}
      {:else if column.id === 'requirements'}
        <span class="mono">{task.requirements.join(', ') || '—'}</span>
      {:else if column.id === 'updated'}
        <RelativeTime at={task.updatedAt} fallback="" />
      {/if}
    {/snippet}
  </Table>
</div>

<style>
  .list {
    padding: var(--sp-3) var(--sp-4) var(--sp-4);
    min-height: 0;
    overflow: auto;
  }
  .mono {
    font-family: var(--mono);
    color: var(--text-dim);
  }
  /* GDN-5: the mark the board, the Task page's ladder and the Agents page give a guided try. */
  /* RS-4: a held task (S5, S6); its sentence is the tooltip, the panel says what ends it. */
  .held {
    padding: 0 6px;
    border: 1px solid var(--warn);
    border-radius: var(--radius-pill);
    background: var(--warn-bg);
    color: var(--warn);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
  }
  .guided {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    background: var(--wait-bg);
    color: var(--wait);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
  }
  .title {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .mobile-id { display: none; }
  .list :global(tbody tr td) { padding-block: var(--sp-3); }
  @media (max-width: 699px) {
    .title {
      display: block;
      font-size: var(--fs-14);
      font-weight: var(--fw-strong);
      overflow-wrap: anywhere;
    }
    .mobile-id {
      display: block;
      overflow-wrap: anywhere;
      font-size: var(--fs-12);
      margin-top: var(--sp-1);
    }
    .list { padding-inline: var(--sp-2); }
    .list :global(td), .list :global(th) { padding-inline: var(--sp-2); }
  }
  .pill {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .run {
    background: var(--run-bg);
    color: var(--run);
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .warn {
    background: var(--warn-bg);
    color: var(--warn);
  }
  .bad {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
  }
</style>
