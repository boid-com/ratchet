<script lang="ts">
  import type { Preview } from '@ratchet-ui/shared'
  import { previewWords } from './evidence.ts'
  import type { PreviewsStore } from './previews.svelte.ts'
  import { previewReach } from './reach.svelte.ts'

  /**
   * One preview in the gallery (UX §5.6): a thumbnail, or the first lines of a text file, or what it is; and
   * a label that is true of it (F-FU1: "Rendered here" only for a picture, a clip or a page).
   */
  let {
    preview,
    store,
    selected = false,
    onopen,
  }: { preview: Preview; store: PreviewsStore; selected?: boolean; onopen: () => void } = $props()

  const words = $derived(previewWords(preview))
  // An image that fails to load asks once for a new address (it may have expired) before it says so.
  let renewed = $state(false)
  let broken = $state(false)
  const thumb = $derived(preview.kind === 'image' ? store.access(preview.id, Date.now(), renewed) : null)
  const excerpt = $derived(preview.kind === 'text' ? store.excerpt(preview.id) : null)
  const unreachable = $derived(previewReach.state === 'unreachable')
  // When the preview origin answers again, what failed to load is loaded again.
  $effect(() => {
    void previewReach.generation
    broken = false
  })
  function failed(): void {
    previewReach.failed()
    if (!renewed && previewReach.state !== 'unreachable') renewed = true
    else broken = true
  }
  const WHAT: Record<string, string> = {
    video: '▶ Video',
    site: '⌂ Open the website',
    build: '⇩ Build to download',
    audio: '♪ Sound',
    document: '▤ Document',
    text: '▤ Text',
    other: '⇩ File',
  }
</script>

<button type="button" class="tile" class:selected onclick={onopen} data-testid="preview-tile" data-kind={preview.kind} aria-pressed={selected}>
  <span class="thumb" class:lines={excerpt !== null}>
    {#if thumb}
      {#if unreachable || broken}
        <span class="what" data-testid="tile-unavailable">{unreachable ? '▣ Image, not reachable now' : '▣ This image cannot be loaded'}</span>
      {:else}
        {#await thumb then access}
          {#key previewReach.generation}<img src={access.url} alt="" loading="lazy" onerror={failed} />{/key}
        {:catch}
          <span class="what" data-testid="tile-unavailable">▣ This image cannot be opened</span>
        {/await}
      {/if}
    {:else if excerpt}
      {#await excerpt}
        <span class="what">▤ {words.label}</span>
      {:then read}
        <!-- Inert text (SEC-4), masked by the server (SEC-5); the label below names the tile. -->
        <span class="excerpt" class:more={read.more} aria-hidden="true" data-testid="tile-excerpt"
          >{read.lines.length > 0 ? read.lines.join('\n') : '(empty)'}</span
        >
      {:catch}
        <span class="what">▤ {words.label}</span>
      {/await}
    {:else}
      <span class="what">{WHAT[preview.kind] ?? WHAT.other}</span>
    {/if}
  </span>
  <span class="label">{preview.label}</span>
  <span class="evidence {words.tone}" title={words.words} data-testid="tile-label">{words.label}</span>
</button>

<style>
  .tile {
    all: unset;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    cursor: pointer;
    font-size: var(--fs-13);
  }
  .tile:hover {
    background: var(--surface-2);
  }
  .tile:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .tile.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .thumb {
    display: grid;
    place-items: center;
    height: 110px;
    border-radius: var(--radius);
    background: var(--surface-2);
    overflow: hidden;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  .what {
    color: var(--text-dim);
    padding: 0 var(--sp-2);
    text-align: center;
  }
  /* The first lines of a text file, as a small page of it. */
  .thumb.lines {
    place-items: stretch;
  }
  .excerpt {
    display: block;
    padding: 6px 8px;
    overflow: hidden;
    white-space: pre;
    font-family: var(--mono);
    font-size: 10.5px;
    line-height: 1.4;
    color: var(--text-dim);
    text-align: left;
  }
  .excerpt.more {
    mask-image: linear-gradient(to bottom, #000 70%, transparent);
  }
  .label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .evidence {
    align-self: start;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
  }
</style>
