<script lang="ts">
  import AgentBlocks from './AgentBlocks.svelte'
  import { parseAgentMarkdown } from './agent-markdown.ts'

  /**
   * The only renderer of agent-written text (ARCHITECTURE §12, SEC-4). Plain text by default; with
   * `markdown`, an inert subset of Markdown (agent-markdown.ts). Long text is cut at `maxChars` with a
   * control to show the rest. `author` attributes it ("The reviewer wrote:"), because agent text is never
   * presented as fact (PRODUCT P1).
   */
  let {
    text,
    markdown = false,
    maxChars = 2000,
    author,
    clamp,
    testid,
  }: {
    text: string
    markdown?: boolean | undefined
    /** Characters shown before "Show all"; 0 shows everything. */
    maxChars?: number | undefined
    author?: string | undefined
    /** Show at most this many lines (CSS clamp), for one-line summaries in lists. */
    clamp?: number | undefined
    testid?: string | undefined
  } = $props()

  let expanded = $state(false)
  const long = $derived(maxChars > 0 && text.length > maxChars)
  const shown = $derived(long && !expanded ? `${cut(text, maxChars)}…` : text)
  const tree = $derived(markdown ? parseAgentMarkdown(shown) : null)

  /** Cut at a word boundary near `limit` so the text does not end mid-word. */
  function cut(value: string, limit: number): string {
    const slice = value.slice(0, limit)
    const space = slice.lastIndexOf(' ')
    return space > limit * 0.8 ? slice.slice(0, space) : slice
  }
</script>

<div class="agent-text" class:clamped={clamp !== undefined} style:--clamp={clamp} data-testid={testid}>
  {#if author}<p class="author">{author}</p>{/if}
  {#if tree}
    <div class="md"><AgentBlocks blocks={tree} /></div>
  {:else}
    <div class="plain">{shown}</div>
  {/if}
  {#if long}
    <button type="button" class="more" onclick={() => (expanded = !expanded)}>
      {expanded ? 'Show less' : `Show all (${text.length.toLocaleString('en-US')} characters)`}
    </button>
  {/if}
</div>

<style>
  .agent-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .author {
    color: var(--text-faint);
    font-size: var(--fs-12);
    margin-bottom: 2px;
  }
  .plain {
    white-space: pre-wrap;
  }
  .clamped .plain,
  .clamped .md {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--clamp);
    line-clamp: var(--clamp);
    overflow: hidden;
  }
  .md :global(:last-child) {
    margin-bottom: 0;
  }
  .more {
    margin-top: var(--sp-1);
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    font-size: var(--fs-13);
    cursor: pointer;
  }
  .more:hover {
    text-decoration: underline;
  }
</style>
