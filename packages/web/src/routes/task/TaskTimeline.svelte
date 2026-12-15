<script lang="ts">
  import { type JournalEvent, type JournalPage, JournalPageSchema, type TaskView } from '@ratchet-ui/shared'
  import { api } from '../../lib/live/api.ts'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { authorWords } from '../steer/words.ts'
  import { concerns, TIMELINE_EVENT_TYPES, type TimelineKind, taskTimeline } from './timeline.ts'

  /** TSK-7: questions, rulings, operator actions and guidance of this task as one timeline. */
  let { view, projectId }: { view: TaskView; projectId: string } = $props()

  let journal = $state.raw<JournalEvent[]>([])
  let problem = $state<string | null>(null)

  /**
   * This task's events of one type, every page (r-task-page-states-things-that-did-not-happen item 4). The
   * route's `task=` filter matches an event's `taskId`; an operator action can name several tasks in
   * `taskIds` instead, so those are read whole and kept when they name this one.
   */
  async function eventsOf(type: string, taskId: string, signal: AbortSignal): Promise<JournalEvent[]> {
    const kept: JournalEvent[] = []
    const filter = type === 'human.action' ? '' : `&task=${encodeURIComponent(taskId)}`
    let after: number | null = 0
    while (after !== null) {
      const page: JournalPage = await api.get(
        `/api/projects/${encodeURIComponent(projectId)}/journal?after=${after}&limit=1000&type=${encodeURIComponent(type)}${filter}`,
        JournalPageSchema,
        signal,
      )
      for (const event of page.events) if (concerns(event, taskId)) kept.push(event)
      after = page.next
    }
    return kept
  }

  $effect(() => {
    // Read again when the task changes (a new try, a new status).
    view.task.updatedAt
    view.attempts.length
    const taskId = view.task.id
    const controller = new AbortController()
    Promise.all(TIMELINE_EVENT_TYPES.map((type) => eventsOf(type, taskId, controller.signal)))
      .then((pages) => {
        journal = pages.flat()
        problem = null
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        problem = 'The journal could not be read; questions are shown without the other events.'
      })
    return () => controller.abort()
  })

  const items = $derived(taskTimeline(view, journal))
  const MARK: Record<TimelineKind, string> = {
    question: '?',
    ruling: '✓',
    action: '●',
    guidance: '✎',
    status: '→',
    try: '◆',
  }
</script>

<Panel title="What happened to this task" count={items.length} collapsible collapsed={items.length > 8} testid="task-timeline">
  {#if problem}<p class="problem">{problem}</p>{/if}
  {#if items.length === 0}
    <p class="problem">Nothing yet.</p>
  {:else}
    <ol class="timeline">
      {#each items as item (item.key)}
        <li class={item.kind} data-testid="timeline-item" data-kind={item.kind}>
          <span class="mark" aria-hidden="true">{MARK[item.kind]}</span>
          <div class="body">
            <p class="text">{item.text}{#if item.by}{' '}<span class="by">· {authorWords(item.by)}</span>{/if}</p>
            {#if item.detail}<p class="detail">{item.detail}</p>{/if}
          </div>
          <span class="time"><RelativeTime at={item.at} fallback="" /></span>
        </li>
      {/each}
    </ol>
  {/if}
</Panel>

<style>
  .timeline {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  li {
    display: grid;
    grid-template-columns: 1.5em minmax(0, 1fr) auto;
    gap: var(--sp-2);
    align-items: baseline;
  }
  .mark {
    text-align: center;
    color: var(--text-faint);
  }
  .question .mark {
    color: var(--warn);
  }
  .ruling .mark {
    color: var(--ok);
  }
  .guidance .mark {
    color: var(--wait);
  }
  p {
    margin: 0;
  }
  .text {
    overflow-wrap: anywhere;
  }
  .by,
  .detail,
  .time,
  .problem {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .detail {
    overflow-wrap: anywhere;
  }
  .time {
    white-space: nowrap;
  }
</style>
