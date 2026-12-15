<script lang="ts">
  import { BOARD_COLUMN_WORDS, type Command, type TaskSummary } from '@ratchet-ui/shared'
  import { flip } from 'svelte/animate'
  import { cubicOut } from 'svelte/easing'
  import { MediaQuery } from 'svelte/reactivity'
  import { crossfade } from 'svelte/transition'
  import { formatClock } from '../../../lib/format/time.ts'
  import CommandButton from '../../../lib/live/CommandButton.svelte'
  import Button from '../../../lib/ui/Button.svelte'
  import type { BoardLane } from '../board.ts'
  import { effectBefore, nearestPlace, orderAfterMove } from '../board.ts'
  import type { Catalogue } from '../catalogue.svelte.ts'
  import { keptScroll } from '../places.ts'
  import TaskCard from './TaskCard.svelte'

  /**
   * The board (WRK-3, WRK-4, UX §5.3): columns by state, the ready column in run order with positions.
   * Dragging a ready task (or Move up / Move down) shows the new order and asks for one confirmation; the
   * confirmation issues one `task.priority` command. Without that capability the drag is off, with why.
   */
  let {
    project,
    lanes,
    catalogue,
    selection,
    onselect,
    onopen,
    stuck = false,
  }: {
    project: string
    lanes: BoardLane[]
    /** The supervisor looks stuck (its run state): running tries are not said to be running. */
    stuck?: boolean
    catalogue: Catalogue | null
    selection: ReadonlySet<string>
    onselect: (taskId: string, checked: boolean) => void
    onopen: (taskId: string) => void
  } = $props()

  interface Move {
    taskId: string
    priority: number
    order: string[]
    before: string | null
    after: string | null
    /** Why it goes somewhere else than where it was dropped, when it does. */
    note: string | null
  }

  // A task that changes state moves to its new column, and a reordered card to its new place, instead of
  // vanishing and reappearing (WRK-9); with reduced motion it simply is there.
  const reduced = new MediaQuery('prefers-reduced-motion: reduce', false)
  const [send, receive] = crossfade({
    duration: (distance) => (reduced.current ? 0 : Math.min(400, 160 + distance / 4)),
    easing: cubicOut,
    fallback: () => ({ duration: 0 }),
  })

  let move = $state.raw<Move | null>(null)
  let refused = $state<string | null>(null)
  let done = $state<string | null>(null)
  let dragging = $state<string | null>(null)
  let showWithdrawn = $state(false)

  const ready = $derived(lanes.find((lane) => lane.column === 'ready')?.cards ?? [])
  const prioritySpec = $derived(catalogue?.spec('task.priority'))
  /** Selection is offered only where something can be done with several tasks. */
  const selectable = $derived(
    catalogue?.available('task.withdraw') === true || catalogue?.available('task.hold') === true,
  )
  const canMove = $derived(prioritySpec?.available === true)
  const readyOrder = $derived.by(() => {
    if (!move) return ready
    // The ready queue may have changed since the move was proposed.
    const byId = new Map(ready.map((card) => [card.task.id, card]))
    return move.order.map((id) => byId.get(id)).filter((card) => card !== undefined)
  })

  function propose(taskId: string, index: number): void {
    refused = null
    done = null
    const tasks: TaskSummary[] = ready.map((c) => c.task)
    const place = nearestPlace(tasks, taskId, index)
    if (place === null) {
      refused = `${taskId} can only stay where it is: the tasks around it have the same priority, and Ratchet runs those in the order they were made.`
      return
    }
    if (tasks[place.index]?.id === taskId) return // dropped where it was
    const order = orderAfterMove(
      tasks.map((t) => t.id),
      taskId,
      place.index,
    )
    const at = order.indexOf(taskId)
    move = {
      taskId,
      priority: place.priority,
      order,
      before: order[at + 1] ?? null,
      after: order[at - 1] ?? null,
      note:
        place.index === index
          ? null
          : `${taskId} cannot go exactly there: the tasks around that place have the same priority, and Ratchet runs those in the order they were made. This is the nearest place it can go.`,
    }
  }

  function dropIndex(event: DragEvent, list: HTMLElement): number {
    const cards = [...list.querySelectorAll<HTMLElement>('[data-testid="task-card"]')]
    const y = event.clientY
    let index = cards.length
    for (const [i, card] of cards.entries()) {
      const box = card.getBoundingClientRect()
      if (y < box.top + box.height / 2) {
        index = i
        break
      }
    }
    // Indices count the other tasks: dropping below its own place moves the task one fewer.
    const from = ready.findIndex((c) => c.task.id === dragging)
    return from !== -1 && index > from ? index - 1 : index
  }

  function finished(command: Command): void {
    const at = command.finishedAt ? formatClock(Date.parse(command.finishedAt)) : 'now'
    if (command.state === 'done' && command.result?.outcome === 'ok' && move) {
      done = `Done at ${at}: ${move.taskId} now runs ${move.before ? `before ${move.before}` : `after ${move.after}`}.`
      move = null
    } else {
      refused = command.result?.message ?? 'Ratchet did not change the order.'
    }
  }
</script>

<div class="board" data-testid="work-board" {@attach keptScroll(project, 'board')}>
  {#each lanes as lane (lane.column)}
    {@const collapsed = lane.column === 'withdrawn' && !showWithdrawn}
    <section
      class="lane"
      class:narrow={lane.cards.length === 0}
      data-testid="board-lane"
      data-column={lane.column}
      aria-labelledby="lane-{lane.column}"
    >
      <h2 id="lane-{lane.column}">
        {BOARD_COLUMN_WORDS[lane.column]}
        <span class="count">{lane.cards.length}</span>
        {#if lane.column === 'withdrawn' && lane.cards.length > 0}
          <button type="button" class="link" onclick={() => (showWithdrawn = !showWithdrawn)}>
            {showWithdrawn ? 'Hide' : 'Show'}
          </button>
        {/if}
      </h2>

      {#if lane.column === 'ready'}
        {#if lane.cards.length > 1 && prioritySpec && !canMove}
          <p class="note" data-testid="reorder-unavailable">
            {prioritySpec.unavailableReason === 'observe-only'
              ? 'This project is observed only: the order cannot be changed here.'
              : 'Changing the order needs Ratchet’s “task priority” command, which this project’s Ratchet does not have yet.'}
          </p>
        {/if}
        {#if move}
          <div class="strip" role="status" data-testid="reorder-strip">
            {#if move.note}<p class="dim" data-testid="reorder-note">{move.note}</p>{/if}
            <p>
              {effectBefore('task.priority', { id: move.taskId, status: 'ready', running: null }, {
                before: move.before,
                after: move.after,
              })}
            </p>
            <div class="actions">
              {#if prioritySpec}
                <CommandButton
                  projectId={project}
                  action="task.priority"
                  params={{ taskId: move.taskId, priority: move.priority }}
                  spec={prioritySpec}
                  label="Confirm"
                  variant="primary"
                  size="sm"
                  onresult={finished}
                  testid="reorder-confirm"
                />
              {/if}
              <Button size="sm" onclick={() => (move = null)} data-testid="reorder-undo">Undo</Button>
            </div>
          </div>
        {/if}
        {#if refused}<p class="note warn" role="alert" data-testid="reorder-refused">{refused}</p>{/if}
        {#if done}<p class="note ok" role="status" data-testid="reorder-done">{done}</p>{/if}
      {/if}

      {#if !collapsed && lane.cards.length === 0}
        <p class="empty">None</p>
      {:else if !collapsed}
        <div
          class="cards"
          role="list"
          {@attach keptScroll(project, `board:${lane.column}`)}
          ondragover={(event) => {
            if (lane.column === 'ready' && dragging) event.preventDefault()
          }}
          ondrop={(event) => {
            if (lane.column !== 'ready' || !dragging) return
            event.preventDefault()
            propose(dragging, dropIndex(event, event.currentTarget as HTMLElement))
            dragging = null
          }}
        >
          {#each lane.column === 'ready' ? readyOrder : lane.cards as card, index (card.task.id)}
            <div
              class="slot"
              in:receive={{ key: card.task.id }}
              out:send={{ key: card.task.id }}
              animate:flip={{ duration: reduced.current ? 0 : 200, easing: cubicOut }}
              ondragstart={(event) => {
                dragging = card.task.id
                event.dataTransfer?.setData('text/plain', card.task.id)
              }}
              ondragend={() => (dragging = null)}
              role="listitem"
            >
              <TaskCard
                {project}
                task={card.task}
                position={lane.column === 'ready' && !move ? card.position : null}
                waitsFor={card.waitsFor}
                selected={selection.has(card.task.id)}
                onselect={selectable ? (checked) => onselect(card.task.id, checked) : undefined}
                onopen={() => onopen(card.task.id)}
                draggable={lane.column === 'ready' && canMove && lane.cards.length > 1}
                moving={move?.taskId === card.task.id}
                {stuck}
              >
                {#if lane.column === 'ready' && canMove && lane.cards.length > 1}
                  <div class="move">
                    <button
                      type="button"
                      disabled={index === 0}
                      aria-label="Move {card.task.id} up"
                      onclick={() => propose(card.task.id, index - 1)}
                      data-testid="move-up">↑</button
                    >
                    <button
                      type="button"
                      disabled={index === readyOrder.length - 1}
                      aria-label="Move {card.task.id} down"
                      onclick={() => propose(card.task.id, index + 1)}
                      data-testid="move-down">↓</button
                    >
                  </div>
                {/if}
              </TaskCard>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/each}
</div>

<style>
  /* Columns take the page's height and scroll inside themselves; the page never grows with them. */
  .board {
    flex: 1;
    display: flex;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4) var(--sp-4);
    overflow-x: auto;
    overflow-y: hidden;
    align-items: stretch;
    min-height: 0;
  }
  .lane {
    flex: 0 0 264px;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
    min-height: 0;
  }
  /* An empty state takes little room, so the columns with work stay in view. */
  .lane.narrow {
    flex-basis: 132px;
  }
  h2 {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 0;
    padding: 0 2px;
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
    color: var(--text-dim);
  }
  .count {
    color: var(--text-faint);
    font-weight: var(--fw);
  }
  .cards {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-height: 40px;
    overflow-y: auto;
    padding-right: 2px;
  }
  .empty {
    margin: 0;
    padding: var(--sp-2);
    color: var(--text-faint);
    font-size: var(--fs-12);
    border: 1px dashed var(--border);
    border-radius: var(--radius);
  }
  .note {
    margin: 0;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .note.warn {
    color: var(--warn);
  }
  .note.ok {
    color: var(--ok);
  }
  .strip {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--surface-2);
    font-size: var(--fs-13);
  }
  .strip p {
    margin: 0;
  }
  .actions {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
  }
  .move {
    display: flex;
    gap: 4px;
    justify-content: flex-end;
  }
  .move button,
  .link {
    font: inherit;
    font-size: var(--fs-12);
    color: var(--text-dim);
    background: transparent;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0 8px;
    cursor: pointer;
  }
  .link {
    border: 0;
    color: var(--accent);
  }
  .move button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  @media (max-width: 700px) {
    .board {
      flex-direction: column;
      overflow: visible;
    }
    .lane,
    .lane.narrow {
      flex-basis: auto;
    }
    .cards {
      overflow-y: visible;
    }
  }
</style>
