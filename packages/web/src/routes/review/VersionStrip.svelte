<script lang="ts">
  import type { IntegrationEntry, TaskNode } from '@ratchet-ui/shared'
  import { showTaskId } from '../../lib/format/task-id.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Icon from '../../lib/ui/Icon.svelte'
  import { entryWords, suiteWords } from './entries.ts'
  import { countWithSomething, hasSomething, ONLY_PREVIEWS } from './opening.ts'

  /**
   * The versions of the finished work (REV-1), newest on the right, with a scrubber and the version to
   * compare with. A version with something to look at stands out from one without by a frame, bold words
   * and an eye with a count, not by colour alone (F-FU1); the line above says how many have something and offers to show
   * only those, a choice kept in the address (`?only=previews`) so a link opens the same view.
   */
  let {
    entries,
    tasks,
    selected,
    compared,
    href,
    go,
  }: {
    entries: readonly IntegrationEntry[]
    tasks: ReadonlyMap<string, TaskNode>
    selected: number
    compared: number
    /** The address of a version, keeping the moment, the comparison and this choice. */
    href: (index: number, compare?: number | null) => string
    /** Show a version (from the scrubber or the comparison). */
    go: (index: number, compare?: number | null) => void
  } = $props()

  const only = $derived(nav.query.get('only') === ONLY_PREVIEWS)
  const withSomething = $derived(countWithSomething(entries))
  // Showing only those: the version being looked at, or compared with, stays on the strip all the same.
  const visible = $derived(
    entries.flatMap((entry, index) =>
      !only || hasSomething(entry) || index === selected || index === compared ? [index] : [],
    ),
  )
  const position = $derived(Math.max(0, visible.indexOf(selected)))

  function toggle(on: boolean): void {
    const query = new URLSearchParams(nav.search)
    if (on) query.set('only', ONLY_PREVIEWS)
    else query.delete('only')
    nav.navigate(`${nav.pathname}${query.size ? `?${query}` : ''}`, { replace: true })
  }

  /** A chip's words (REV-1): what the move added, cut to a few words; the full title is on hover. */
  function chipWords(entry: IntegrationEntry, title: string): string {
    if (entry.kind === 'sync') return 'Your main branch'
    if (entry.kind === 'revert') return 'Taken back out'
    // Work no task made says so on its chip (RS38-M2).
    const words = entry.kind === 'outside' ? `No task: ${title}` : title
    if (words.length <= 28) return words
    const space = words.lastIndexOf(' ', 27)
    return `${words.slice(0, space > 12 ? space : 27)}…`
  }
  const lookWords = (count: number) => (count === 1 ? '1 thing to look at' : `${count} things to look at`)

  let strip = $state<HTMLOListElement | null>(null)
  // Keep the selected version in view on the strip. Only the strip scrolls, sideways: `scrollIntoView` would
  // also scroll the window up to the strip (ruling 33: choosing a version leaves the window where it is).
  $effect(() => {
    const at = selected
    void visible
    const entry = strip?.querySelector<HTMLElement>(`[data-index="${at}"]`)
    if (!strip || !entry) return
    const box = entry.getBoundingClientRect()
    const frame = strip.getBoundingClientRect()
    if (box.left < frame.left) strip.scrollLeft -= frame.left - box.left
    else if (box.right > frame.right) strip.scrollLeft += box.right - frame.right
  })
</script>

<nav class="timeline" aria-label="Versions">
  <p class="looks" data-testid="review-looks">
    {#if withSomething === 0}
      None of the {entries.length} {entries.length === 1 ? 'version has' : 'versions have'} anything to look at yet.
    {:else if withSomething === entries.length}
      {entries.length === 1 ? 'The version has' : `All ${entries.length} versions have`} something to look at.
    {:else}
      <span data-testid="review-looks-count"
        >{withSomething} of {entries.length} versions {withSomething === 1 ? 'has' : 'have'} something to look at</span
      >
      <label class="only">
        <input type="checkbox" checked={only} onchange={(event) => toggle(event.currentTarget.checked)} data-testid="review-only" />
        Show only those
      </label>
    {/if}
  </p>
  <ol bind:this={strip} data-testid="timeline">
    {#each visible as index (entries[index]?.seq)}
      {@const entry = entries[index] as IntegrationEntry}
      {@const words = entryWords(entry, tasks)}
      {@const suite = suiteWords(entry)}
      {@const has = hasSomething(entry)}
      <li>
        <a
          href={href(index)}
          class="mark {entry.kind} {suite.tone}"
          class:has
          class:on={index === selected}
          class:vs={index === compared}
          class:out={entry.takenOut !== null}
          aria-current={index === selected ? 'page' : undefined}
          title="{words.title} — {suite.label}, {has ? lookWords(entry.previews) : 'nothing to look at'}, {new Date(entry.at).toLocaleString()}"
          data-testid="timeline-entry"
          data-index={index}
          data-commit={entry.to}
          data-has={has ? 'yes' : 'no'}
          data-task={entry.taskId ?? undefined}
        >
          <span class="glyph" aria-hidden="true">{words.glyph}</span>
          <span class="text">{chipWords(entry, words.title)}</span>
          {#if entry.taskId && showTaskId(entry.taskId, words.title)}<span class="id">{entry.taskId}</span>{/if}
          {#if has}
            <span class="looks-at" data-testid="timeline-looks"><Icon name="eye" size={13} /><span aria-hidden="true">{entry.previews}</span></span>
            <span class="visually-hidden">, {lookWords(entry.previews)}</span>
          {:else}
            <span class="visually-hidden">, nothing to look at</span>
          {/if}
        </a>
      </li>
    {/each}
  </ol>
  {#if entries.length > 3}
  <label class="scrub">
    <span class="visually-hidden">Version</span>
    <input
      type="range"
      min="0"
      max={visible.length - 1}
      value={position}
      oninput={(event) => go(visible[Number(event.currentTarget.value)] ?? selected)}
      aria-valuetext={entryWords(entries[selected] ?? (entries[0] as IntegrationEntry), tasks).title}
      data-testid="timeline-scrubber"
    />
  </label>
  {/if}
  {#if entries.length > 1}
  <label class="compare-pick">
    Compare with
    <select
      value={compared >= 0 ? entries[compared]?.to : ''}
      onchange={(event) => {
        const value = event.currentTarget.value
        go(selected, value ? entries.findIndex((entry) => entry.to === value) : null)
      }}
      data-testid="compare-pick"
    >
      <option value="">Select another version</option>
      {#each entries as entry, index (entry.seq)}
        {#if index !== selected}<option value={entry.to}>{entry.to.slice(0, 8)} · {entryWords(entry, tasks).title}</option>{/if}
      {/each}
    </select>
  </label>
  {/if}
</nav>

<style>
  .timeline {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
  }
  .looks {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-3);
    align-items: center;
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .only {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    color: var(--text);
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0 0 var(--sp-2);
    display: flex;
    gap: 4px;
    overflow-x: auto;
  }
  li {
    flex: none;
  }
  .mark {
    /* Holds its words for screen readers inside the strip's scroll box, not at the page's far right. */
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: var(--control-h);
    padding: 4px 10px;
    /* Nothing to look at: no frame and quieter words, only the suite's line under it. */
    border: 1px solid transparent;
    border-bottom: 1px solid var(--mute);
    border-radius: var(--radius);
    background: transparent;
    color: var(--text-dim);
    font-size: var(--fs-12);
    white-space: nowrap;
    text-decoration: none;
  }
  .mark:hover {
    background: var(--surface-2);
  }
  /* Something to look at: a frame, a filled chip, full-strength words and the eye with its count. */
  .mark.has {
    border-color: var(--border-strong);
    background: var(--surface);
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .mark.ok {
    border-bottom-color: var(--ok);
  }
  .mark.bad {
    border-bottom-color: var(--bad);
  }
  .mark.wait {
    border-bottom-color: var(--wait);
  }
  .mark.warn {
    border-bottom-color: var(--warn);
  }
  .mark.out .text {
    text-decoration: line-through;
  }
  .mark.on {
    border-color: var(--accent);
    background: var(--run-bg);
    color: var(--run);
    font-weight: var(--fw-strong);
  }
  .mark.vs {
    outline: 2px dashed var(--accent);
    outline-offset: 1px;
  }
  .looks-at {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 0 4px;
    border-radius: var(--radius-pill);
    background: var(--run-bg);
    color: var(--text);
  }
  .mark .id {
    font-family: var(--mono);
    font-weight: normal;
    color: var(--text-dim);
  }
  .scrub input {
    width: 100%;
  }
  .compare-pick {
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    gap: var(--sp-2);
    align-items: center;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  select {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 2px 6px;
    max-width: min(60ch, 100%);
    min-width: 0;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
