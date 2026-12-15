<script lang="ts">
  import { tick } from 'svelte'
  import { clock as now } from '../../lib/format/clock.svelte.ts'
  import { EVENT_GROUP_WORDS, type EventGroup, feedRows, idleWords } from '../../lib/format/journal.ts'
  import { formatAbsolute, formatWhen, timeOf } from '../../lib/format/time.ts'
  import { JOURNAL_KEEP, type JournalStore } from '../../lib/live/journal.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import VirtualList from '../../lib/ui/VirtualList.svelte'
  import { pathOf } from '../../router.ts'

  /** ACT-1: the journal in words, newest first, idle cycles collapsed, filtered by task, kind and actor. */
  let { projectId, journal }: { projectId: string; journal: JournalStore } = $props()

  let task = $state('')
  let group = $state<EventGroup | ''>('')
  let actor = $state('')

  const rows = $derived(feedRows(journal.events))

  /** Enter on an event opens its task (UX §8); an event without a task stays where it is. */
  function open(row: (typeof rows)[number]): void {
    if (row.kind === 'event' && row.line.taskId) nav.navigate(pathOf('p', projectId, 'tasks', row.line.taskId))
  }
  const tasks = $derived(
    [
      ...new Set(
        journal.events
          .map((e) => (typeof e.taskId === 'string' ? e.taskId : null))
          .filter((x): x is string => x !== null),
      ),
    ].sort(),
  )
  const actors = $derived.by(() => {
    const found = new Set<string>()
    for (const row of rows) if (row.kind === 'event' && row.line.group === 'operator') found.add(row.line.actor ?? '')
    return [...found].sort()
  })
  const filtering = $derived(task !== '' || group !== '' || actor !== '')
  const shown = $derived(
    rows
      .filter((row) => {
        if (!filtering) return true
        if (row.kind === 'idle') return group === 'supervisor' && task === '' && actor === ''
        const line = row.line
        if (task !== '' && line.taskId !== task) return false
        if (group !== '' && line.group !== group) return false
        if (
          actor !== '' &&
          (line.group !== 'operator' || (line.actor ?? '') !== (actor === '(not recorded)' ? '' : actor))
        )
          return false
        return true
      })
      .reverse(),
  )

  /**
   * RS-2: `?seq=N` opens the feed at event N (a record behind the run's standing, one tap away): earlier pages
   * are read until it is among the events, then it is scrolled to and marked. It may be older than the feed
   * keeps, or rotated away: then the feed says so.
   */
  const focusSeq = $derived.by(() => {
    const raw = nav.query.get('seq')
    return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null
  })
  const holds = (row: (typeof rows)[number], seq: number) =>
    row.kind === 'event' ? row.line.seq === seq : row.firstSeq <= seq && seq <= row.lastSeq
  let list: ReturnType<typeof VirtualList<(typeof rows)[number]>> | undefined = $state()
  let reached = $state<number | null>(null)
  const unreachable = $derived.by(() => {
    const oldest = journal.events[0]?.seq
    if (focusSeq === null || journal.status !== 'ready' || oldest === undefined) return false
    if (oldest <= focusSeq) return !rows.some((row) => holds(row, focusSeq))
    return !journal.hasEarlier || journal.events.length >= JOURNAL_KEEP
  })
  $effect(() => {
    const seq = focusSeq
    const oldest = journal.events[0]?.seq
    if (seq === null || journal.status !== 'ready' || journal.loadingEarlier || oldest === undefined) return
    if (oldest > seq) {
      if (journal.hasEarlier && journal.events.length < JOURNAL_KEEP)
        void journal.loadEarlier(Math.min(1000, oldest - seq + 50))
      return
    }
    const index = shown.findIndex((row) => holds(row, seq))
    if (index < 0 || reached === seq) return
    reached = seq
    void tick().then(() => list?.scrollToIndex(index))
  })

  function clock(ts: string): string {
    const ms = timeOf(ts)
    return ms === null ? '' : formatWhen(ms, now.present)
  }
  function full(ts: string): string {
    const ms = timeOf(ts)
    return ms === null ? ts : formatAbsolute(ms)
  }
</script>

<div class="feed" data-testid="events-feed">
  <div class="filters" role="search" aria-label="Filter events">
    <label>
      <span>Task</span>
      <select bind:value={task} data-testid="filter-task">
        <option value="">All tasks</option>
        {#each tasks as id (id)}<option value={id}>{id}</option>{/each}
      </select>
    </label>
    <label>
      <span>Kind</span>
      <select bind:value={group} data-testid="filter-kind">
        <option value="">Everything</option>
        {#each Object.entries(EVENT_GROUP_WORDS) as [id, words] (id)}<option value={id}>{words}</option>{/each}
      </select>
    </label>
    <label>
      <span>Who</span>
      <select bind:value={actor} data-testid="filter-actor">
        <option value="">Anyone</option>
        {#each actors as name (name)}<option value={name === '' ? '(not recorded)' : name}
            >{name === '' ? 'not recorded by Ratchet' : name}</option
          >{/each}
      </select>
    </label>
    <span class="count" aria-live="polite">{shown.length.toLocaleString('en-US')} {shown.length === 1 ? 'line' : 'lines'}</span>
  </div>

  {#if shown.length === 0}
    <EmptyState title={filtering ? 'Nothing matches these filters' : 'No events yet'} compact>
      <p>{filtering ? 'Clear a filter to see more.' : 'Events appear as Ratchet records them.'}</p>
    </EmptyState>
  {:else}
    <VirtualList
      bind:this={list}
      items={shown}
      getKey={(row) => row.key}
      height="min(70vh, 900px)"
      label="Events, newest first; j and k move, Enter opens the task"
      onopen={open}
      testid="events-list"
    >
      {#snippet children(row)}
        {#if row.kind === 'idle'}
          <div class="row idle" data-testid="idle-row" data-focused={focusSeq !== null && holds(row, focusSeq)}>
            <time class="when" datetime={row.to} title={full(row.to)}>{clock(row.from)}–{clock(row.to)}</time>
            <span class="text">{idleWords(row)}</span>
            <span class="type">seq {row.firstSeq}–{row.lastSeq}</span>
          </div>
        {:else}
          {@const line = row.line}
          <div
            class="row"
            data-tone={line.tone}
            data-group={line.group}
            data-testid="event-row"
            data-seq={line.seq}
            data-focused={line.seq === focusSeq}
          >
            <time class="when" datetime={line.ts} title={full(line.ts)}>{clock(line.ts)}</time>
            <span class="text">
              {#if line.group === 'operator'}<strong class="actor">{line.actor ?? 'An operator'}</strong>{' '}{/if}{line.text}
              {#if line.detail}{' '}<code class="detail">{line.detail}</code>{/if}
              {#if line.taskId && !line.text.includes(line.taskId)}{' '}<a class="task" href={pathOf('p', projectId, 'tasks', line.taskId)}>{line.taskId}</a>{/if}
            </span>
            <span class="type" title="Ratchet's event type and number">{line.type} · {line.seq}</span>
          </div>
        {/if}
      {/snippet}
    </VirtualList>
  {/if}
  {#if unreachable}
    <p class="dim" role="status" data-testid="seq-unreachable">
      Event number {focusSeq} is not among the events this page can show: it is older than the
      {JOURNAL_KEEP.toLocaleString('en-US')} it keeps, or was rotated away.
    </p>
  {/if}
  {#if journal.hasEarlier}
    <div class="earlier">
      <Button size="sm" busy={journal.loadingEarlier} onclick={() => journal.loadEarlier()} data-testid="load-earlier"
        >Load earlier events</Button
      >
    </div>
  {:else if journal.firstSeq !== null && journal.firstSeq > 1}
    <p class="dim">Events before number {journal.firstSeq} were rotated away before this server saw them.</p>
  {/if}
  {#if journal.problem}<p class="problem">{journal.problem}</p>{/if}
</div>

<style>
  .feed {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--sp-3);
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  select {
    height: var(--control-h);
    padding: 0 var(--sp-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
  }
  .count {
    margin-left: auto;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .row {
    display: grid;
    grid-template-columns: 6.5rem 1fr auto;
    gap: var(--sp-3);
    align-items: baseline;
    padding: 6px var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  .row[data-focused='true'] {
    background: var(--surface-2);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .row.idle {
    color: var(--text-dim);
    font-style: italic;
  }
  .when {
    color: var(--text-faint);
    white-space: nowrap;
  }
  .text {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .row[data-tone='ok'] .text {
    color: var(--ok);
  }
  .row[data-tone='bad'] .text {
    color: var(--bad);
  }
  .row[data-tone='warn'] .text {
    color: var(--warn);
  }
  .actor {
    color: var(--text);
  }
  .detail {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .task {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .type {
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .earlier {
    display: flex;
    justify-content: center;
  }
  .dim {
    color: var(--text-faint);
    font-size: var(--fs-12);
    text-align: center;
  }
  .problem {
    color: var(--warn);
    font-size: var(--fs-13);
  }
  @media (max-width: 699px) {
    .row {
      grid-template-columns: 1fr;
      gap: 0;
    }
  }
</style>
