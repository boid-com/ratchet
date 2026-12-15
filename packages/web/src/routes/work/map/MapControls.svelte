<script lang="ts">
  import type { WorkNode } from '@ratchet-ui/shared'
  import { appendTo } from '../../../lib/group.ts'
  import { isOpen, stateLook } from '../states.ts'
  import type { Layers } from './layout.ts'
  import type { Tier } from './scale.ts'

  let {
    nodes,
    narrow,
    asList = $bindable(),
    layers = $bindable(),
    tier,
    tidyPending,
    matchesAway,
    tidy,
    show,
    zoomBy,
    fit,
  }: {
    nodes: readonly WorkNode[]
    narrow: boolean
    asList: boolean
    layers: Layers
    tier: Tier
    tidyPending: boolean
    matchesAway: readonly string[]
    tidy: () => void
    show: (ids: readonly string[]) => void
    zoomBy: (factor: number) => void
    fit: () => void
  } = $props()

  /** The open states present, in the order the owner acts on them, with their marks and counts (the key). */
  const KEY_ORDER = ['accepted', 'blocked', 'failed', 'running', 'gated', 'ready', 'proposed', 'unknown']
  const openStates = $derived.by(() => {
    const ids = new Map<string, string[]>()
    for (const n of nodes)
      if (n.kind === 'task' && isOpen(n.status)) {
        const code = KEY_ORDER.includes(n.status) ? n.status : 'unknown'
        appendTo(ids, code, n.taskId)
      }
    return KEY_ORDER.filter((code) => ids.has(code)).map((code) => ({
      code,
      ids: ids.get(code) ?? [],
      count: ids.get(code)?.length ?? 0,
      ...stateLook(code),
    }))
  })
  const doneCount = $derived(
    nodes.filter((n) => n.kind === 'task' && (n.status === 'merged' || n.status === 'satisfied')).length,
  )
</script>

  <div class="bar" role="toolbar" aria-label="Map layers and zoom">
    {#if !(narrow || asList)}
      <label><input type="checkbox" bind:checked={layers.tries} data-testid="layer-tries" /> Tries</label>
      <label><input type="checkbox" bind:checked={layers.commits} data-testid="layer-commits" /> Finished versions</label>
      {#if (layers.tries || layers.commits) && tier === 'far'}
        <span class="hint" data-testid="layer-hint">zoom in to see them</span>
      {/if}
    {/if}
    <label><input type="checkbox" bind:checked={layers.withdrawn} data-testid="layer-withdrawn" /> Withdrawn tasks</label>
    {#if tidyPending}
      <span class="tidy" role="status">
        Layout changed
        <button type="button" onclick={() => tidy()} data-testid="map-tidy">Tidy</button>
      </span>
    {/if}
    {#if matchesAway.length > 0 && !(narrow || asList)}
      <span class="tidy" role="status" data-testid="map-matches-away">
        {matchesAway.length === 1
          ? 'The matching task is outside the view'
          : `The ${matchesAway.length} matching tasks are outside the view`}
        <button type="button" onclick={() => show(matchesAway)} data-testid="map-show-matches">Show</button>
      </span>
    {/if}
    {#if !(narrow || asList)}
      <span class="key" data-testid="map-key">
        {#each openStates as state (state.code)}
          <span class="entry" data-testid="map-key-state" data-state={state.code} title="{state.label}: {state.ids.join(', ')}">
            <span class="mark loud {state.tone}" aria-hidden="true">{state.glyph}</span>{state.count} {state.label.toLowerCase()}
          </span>
        {/each}
        <span class="entry" data-testid="map-key-done">
          <span class="mark quiet" aria-hidden="true">✓</span>{doneCount} done
        </span>
        <span class="entry"><span class="stroke" aria-hidden="true"></span>waits for (left to right)</span>
      </span>
      <span class="zoom">
        <button type="button" onclick={() => zoomBy(1.25)} aria-label="Zoom in">+</button>
        <button type="button" onclick={() => zoomBy(1 / 1.25)} aria-label="Zoom out">−</button>
        <button type="button" onclick={fit} data-testid="map-fit">Fit</button>
      </span>
    {/if}
    {#if !narrow}
      <button type="button" class="switch" onclick={() => (asList = !asList)} data-testid="map-as-list">
        {asList ? 'Show as map' : 'Show as list'}
      </button>
    {/if}
  </div>

<style>
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2) var(--sp-4);
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .bar label {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    cursor: pointer;
  }
  button {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 2px 10px;
    cursor: pointer;
  }
  button:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .key {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    margin-left: auto;
  }
  .entry {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  /* The key's marks are the tiles' own colours and glyphs. */
  .mark {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 14px;
    border-radius: 3px;
    font-size: 10px;
    line-height: 1;
  }
  .mark.loud {
    --tone: var(--mute);
    background: var(--tone);
    color: var(--bg);
  }
  .mark.ok {
    --tone: var(--ok);
  }
  .mark.run {
    --tone: var(--run);
  }
  .mark.wait {
    --tone: var(--wait);
  }
  .mark.warn {
    --tone: var(--warn);
  }
  .mark.bad {
    --tone: var(--bad);
  }
  .mark.quiet {
    box-sizing: border-box;
    background: var(--surface-2);
    border: 1.5px solid var(--done-mark);
    color: var(--done-mark);
  }
  .stroke {
    display: inline-block;
    width: 18px;
    height: 0;
    border-top: 2px solid var(--text-dim);
  }
  .zoom {
    display: inline-flex;
    gap: 4px;
  }
  .hint {
    color: var(--text-dim);
    font-style: italic;
  }
  .tidy {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--warn);
  }
</style>
