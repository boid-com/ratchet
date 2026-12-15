<script lang="ts">
  import type { AgentEvent } from '@ratchet-ui/shared'
  import { tick } from 'svelte'
  import { SvelteSet } from 'svelte/reactivity'
  import { type LiveClient, live } from '../live/client.svelte.ts'
  import { eventsUntil, runsAsOf } from '../live/past.svelte.ts'
  import { nav } from '../nav/location.svelte.ts'
  import Button from '../ui/Button.svelte'
  import Duration from '../ui/Duration.svelte'
  import EmptyState from '../ui/EmptyState.svelte'
  import ErrorState from '../ui/ErrorState.svelte'
  import Skeleton from '../ui/Skeleton.svelte'
  import VirtualList from '../ui/VirtualList.svelte'
  import EventRow from './EventRow.svelte'
  import { eventTime } from './format.ts'
  import { isErrorRow, isOperatorRow, nextIndex, type Row, search, toRows } from './rows.ts'
  import { useRun } from './run-store.svelte.ts'
  import TranscriptHeader from './TranscriptHeader.svelte'

  /**
   * The transcript viewer (UX §5.5, AGT-2…7), used by Task, Agents and Now: a run's events as a virtual
   * list that follows the run live; scrolling up stops following, the control and `f` resume it. Search
   * covers collapsed blocks too; jumps go to the next error and the next operator message.
   */
  let {
    project,
    runId,
    height = '100%',
    compact = false,
    client = live,
    expected = false,
  }: {
    project: string
    runId: string
    /** CSS height of the whole viewer. */
    height?: string | undefined
    /** A smaller header, for embedding in another page. */
    compact?: boolean | undefined
    /** The live client (tests pass their own). */
    client?: LiveClient | undefined
    /** The run is about to start (its try is running): until the server knows it, wait and ask again. */
    expected?: boolean | undefined
  } = $props()

  const run = useRun(
    () => project,
    () => runId,
    () => client,
    () => expected,
  )
  const store = $derived(run.current)
  // In the past (`?at=`, lane F): the run as it was then, and its conversation up to that moment.
  const at = $derived(nav.at)
  const shownRun = $derived(store?.run ? (runsAsOf([store.run], at)[0] ?? null) : null)
  const rows = $derived(store === null ? [] : toRows(eventsUntil(store.events, at)))
  /** The newest time among the events held: a stalled run's last sign of life. */
  const lastSeen = $derived.by(() => {
    const events = store?.events ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i] as AgentEvent
      if (event.kind === 'run.end') continue
      const time = event.ts ?? event.tsObserved
      if (time !== null) return time
    }
    return null
  })
  const running = $derived(at === null && store?.run?.status === 'running' && store.ended === null)

  /** Command outputs the log does not pair with their command (Codex names none when one ends). */
  const unpaired = $derived.by(() => {
    let count = 0
    let of = 0
    for (const row of rows) {
      if (row.kind !== 'tool' || row.result === null) continue
      of++
      if (row.call === null && row.candidates.length > 0) count++
    }
    return count === 0 ? null : { count, of }
  })

  /** Rows the user opened, by key, so they stay open when scrolled out of view and back. */
  const opened = new SvelteSet<string>()
  let following = $state(true)
  let list: ReturnType<typeof VirtualList<Row>> | undefined = $state()
  let searchInput: HTMLInputElement | undefined = $state()
  let query = $state('')
  let matchAt = $state(-1)

  const matches = $derived(search(rows, query))
  const errors = $derived(rows.flatMap((row, index) => (isErrorRow(row) ? [index] : [])))
  const operatorMessages = $derived(rows.flatMap((row, index) => (isOperatorRow(row) ? [index] : [])))
  /**
   * `?event=<id>`: a link to one event (the Task page quotes a worker's words with one). The viewer loads
   * earlier pages until it holds that event, goes there once, and marks it until a search marks another row.
   */
  const linked = $derived(nav.query.get('event'))
  const linkedIndex = $derived(linked === null ? -1 : rows.findIndex((row) => row.key === linked))
  let reachedLink: string | null = null
  $effect(() => {
    if (linked === null || linkedIndex !== -1 || store === null) return
    if (store.hasEarlier && !store.loadingEarlier) void store.loadEarlier()
  })
  $effect(() => {
    const key = linked
    const index = linkedIndex
    if (key === null || index === -1 || key === reachedLink) return
    reachedLink = key
    void tick().then(() => jump(index))
  })
  const activeKey = $derived(matchAt >= 0 ? (rows[matchAt]?.key ?? null) : linkedIndex >= 0 ? linked : null)

  /** While the model generates there is nothing new in the stream: say so (RULINGS 16). */
  const waitingSince = $derived.by(() => {
    if (!running || rows.length === 0) return null
    const last = rows.at(-1) as Row
    if (last.kind === 'tool' && last.result === null) return null
    const lastEvent = store?.events.at(-1)
    return lastEvent === undefined ? null : eventTime(lastEvent)
  })

  /**
   * Until this time a scroll is the viewer's own (following, a jump), not the reader's. The list may take
   * a few frames to settle on a target while it measures rows.
   */
  let ownScrollUntil = 0
  const OWN_SCROLL_MS = 300

  function scrollToEnd(): void {
    ownScrollUntil = performance.now() + OWN_SCROLL_MS
    list?.scrollToEnd()
  }

  $effect(() => {
    // Keep the newest row in view while following.
    rows.length
    if (!following) return
    void tick().then(() => {
      if (following) scrollToEnd()
    })
  })

  function toggle(key: string): void {
    if (opened.has(key)) opened.delete(key)
    else opened.add(key)
  }

  /** Only the reader stops following, by scrolling away from the end; only the control and `f` resume it. */
  function scrolled(_offset: number, atEnd: boolean): void {
    if (!atEnd && performance.now() > ownScrollUntil) following = false
  }

  /** The reader moves up with the wheel, a touch or the keyboard: that is a wish to stop following. */
  function readerMoves(event: WheelEvent | TouchEvent | KeyboardEvent): void {
    if (event instanceof WheelEvent && event.deltaY >= 0) return
    if (event instanceof KeyboardEvent && !['ArrowUp', 'PageUp', 'Home'].includes(event.key)) return
    following = false
    ownScrollUntil = 0
  }

  function follow(): void {
    following = true
    scrollToEnd()
  }

  /** The row the last jump went to; the next jump of any kind starts after it. */
  let jumpedTo = $state(-1)

  function jump(index: number | null): void {
    if (index === null) return
    following = false
    jumpedTo = index
    ownScrollUntil = performance.now() + OWN_SCROLL_MS
    list?.scrollToIndex(index)
  }

  function nextMatch(step: 1 | -1): void {
    const indices = matches.indices
    if (indices.length === 0) return
    const target =
      step === 1
        ? nextIndex(indices, matchAt)
        : ([...indices].reverse().find((index) => index < matchAt) ?? (indices.at(-1) as number))
    matchAt = target ?? -1
    jump(target)
  }

  function searchKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      nextMatch(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      query = ''
      matchAt = -1
    }
  }

  function keydown(event: KeyboardEvent): void {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'f') {
      if (!running) return
      event.preventDefault()
      if (following) following = false
      else follow()
    } else if (event.key === '/') {
      event.preventDefault()
      searchInput?.focus()
    }
  }

  $effect(() => {
    // A new query starts again from the top.
    query
    matchAt = -1
  })
</script>

<svelte:window onkeydown={keydown} />

<section class="viewer" style:height data-testid="transcript" aria-label="Transcript">
  {#if store === null || (!store.loaded && store.error === null && store.ended === null)}
    <div class="pad"><Skeleton lines={6} label="Reading the transcript" /></div>
  {:else if store.run === null && store.ended === 'no such run' && expected}
    <div class="pad" data-testid="transcript-waiting">
      <EmptyState title="The worker has not started yet" compact>
        Its conversation appears here as soon as it writes its first line.
      </EmptyState>
    </div>
  {:else if store.run === null}
    <div class="pad">
      <ErrorState
        title="This transcript cannot be shown"
        message={store.error ?? (store.ended === 'no such run' ? 'There is no such agent run in this project.' : (store.ended ?? undefined))}
      />
    </div>
  {:else if shownRun === null}
    <div class="pad" data-testid="transcript-not-yet">
      <EmptyState title="This run had not started at the moment shown" compact>
        Return to now to read its conversation.
      </EmptyState>
    </div>
  {:else}
    <TranscriptHeader run={shownRun} {compact} {lastSeen} {unpaired} />
    <div class="controls" role="toolbar" aria-label="Transcript controls">
      {#if running}
        <Button size="sm" variant={following ? 'primary' : 'default'} aria-pressed={following} onclick={() => (following ? (following = false) : follow())} data-testid="transcript-follow">
          {following ? 'Following' : 'Follow'}
        </Button>
      {/if}
      <Button size="sm" variant="quiet" onclick={() => jump(0)}>Start</Button>
      <Button size="sm" variant="quiet" onclick={follow}>End</Button>
      <Button size="sm" variant="quiet" disabled={errors.length === 0} onclick={() => jump(nextIndex(errors, jumpedTo))} data-testid="transcript-next-error">
        Next error{errors.length > 0 ? ` (${errors.length})` : ''}
      </Button>
      <Button size="sm" variant="quiet" disabled={operatorMessages.length === 0} onclick={() => jump(nextIndex(operatorMessages, jumpedTo))} data-testid="transcript-next-operator">
        Next operator message{operatorMessages.length > 0 ? ` (${operatorMessages.length})` : ''}
      </Button>
      <div class="search">
        <input
          bind:this={searchInput}
          bind:value={query}
          type="search"
          placeholder="Search"
          aria-label="Search the transcript"
          onkeydown={searchKey}
          data-testid="transcript-search"
        />
        {#if query.trim() !== ''}
          <span class="count" data-testid="transcript-match-count" aria-live="polite">
            {matches.count === 0 ? 'No match' : `${matches.count} ${matches.count === 1 ? 'match' : 'matches'}`}{store.hasEarlier
              ? ' in the loaded part'
              : ''}
          </span>
          <Button size="sm" variant="quiet" disabled={matches.count === 0} onclick={() => nextMatch(-1)} aria-label="Previous match">↑</Button>
          <Button size="sm" variant="quiet" disabled={matches.count === 0} onclick={() => nextMatch(1)} aria-label="Next match" data-testid="transcript-next-match">↓</Button>
        {/if}
      </div>
    </div>
    {#if store.hasEarlier}
      <div class="earlier">
        <Button size="sm" busy={store.loadingEarlier} onclick={() => store?.loadEarlier()} data-testid="transcript-earlier">Load earlier events</Button>
      </div>
    {/if}
    {#if rows.length === 0}
      <div class="pad">
        <EmptyState title={store.run.sources.length === 0 ? 'No transcript was kept for this run' : 'Nothing in the transcript yet'} compact />
      </div>
    {:else}
      <div class="list" onwheel={readerMoves} ontouchmove={readerMoves} onkeydown={readerMoves} role="presentation">
        <VirtualList bind:this={list} items={rows} getKey={(row) => row.key} label="Transcript events" onscroll={scrolled} testid="transcript-list">
          {#snippet children(row)}
            <EventRow
              {row}
              open={opened.has(row.key) || row.key === activeKey}
              ontoggle={() => toggle(row.key)}
              active={row.key === activeKey}
              {running}
            />
          {/snippet}
        </VirtualList>
      </div>
    {/if}
    {#if waitingSince !== null}
      <p class="thinking" data-testid="transcript-thinking" aria-live="off">thinking… <Duration from={waitingSince} seconds /></p>
    {:else if store.ended === 'finished' && shownRun.status !== 'running'}
      <p class="ended">The run has ended.</p>
    {/if}
  {/if}
</section>

<style>
  .viewer {
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .pad {
    padding: var(--sp-4);
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-1) var(--sp-2);
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: auto;
  }
  .search input {
    height: 28px;
    min-width: 0;
    width: 180px;
    padding: 0 var(--sp-2);
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    font: inherit;
    font-size: var(--fs-13);
  }
  .search input:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .count {
    color: var(--text-dim);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .earlier {
    display: flex;
    justify-content: center;
    padding: var(--sp-2);
    border-bottom: 1px solid var(--border);
  }
  .list {
    flex: 1;
    min-height: 0;
    padding: var(--sp-1) 0;
  }
  .thinking,
  .ended {
    margin: 0;
    padding: var(--sp-2) var(--sp-4);
    border-top: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .thinking {
    color: var(--run);
  }
  @media (max-width: 700px) {
    .search {
      margin-left: 0;
      width: 100%;
    }
    .search input {
      flex: 1;
      width: auto;
    }
  }
</style>
