<script lang="ts">
  import AgentBlocks from './AgentBlocks.svelte'
  import AgentInline from './AgentInline.svelte'
  import type { Block } from './agent-markdown.ts'

  let { blocks }: { blocks: Block[] } = $props()
</script>

{#each blocks as block, i (i)}
  {#if block.k === 'heading'}
    <p class="heading h{block.level}"><AgentInline nodes={block.children} /></p>
  {:else if block.k === 'paragraph'}
    <p><AgentInline nodes={block.children} /></p>
  {:else if block.k === 'code'}
    <pre><code>{block.text}</code></pre>
  {:else if block.k === 'list'}
    {#if block.ordered}
      <ol start={block.start}>
        {#each block.items as item, j (j)}<li><AgentBlocks blocks={item} /></li>{/each}
      </ol>
    {:else}
      <ul>
        {#each block.items as item, j (j)}<li><AgentBlocks blocks={item} /></li>{/each}
      </ul>
    {/if}
  {:else if block.k === 'quote'}
    <blockquote><AgentBlocks blocks={block.children} /></blockquote>
  {:else if block.k === 'rule'}
    <hr />
  {:else if block.k === 'table'}
    <div class="table">
      <table>
        <thead>
          <tr>{#each block.header as cell, j (j)}<th><AgentInline nodes={cell} /></th>{/each}</tr>
        </thead>
        <tbody>
          {#each block.rows as row, r (r)}
            <tr>{#each row as cell, j (j)}<td><AgentInline nodes={cell} /></td>{/each}</tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
{/each}

<style>
  p,
  pre,
  ol,
  ul,
  blockquote,
  hr,
  .table {
    margin: 0 0 var(--sp-2);
  }
  .heading {
    font-weight: var(--fw-strong);
  }
  .h1,
  .h2 {
    font-size: var(--fs-16);
  }
  pre {
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--surface-2);
    overflow-x: auto;
    white-space: pre;
  }
  ol,
  ul {
    padding-left: var(--sp-6);
  }
  li > :global(p) {
    margin-bottom: var(--sp-1);
  }
  blockquote {
    padding-left: var(--sp-3);
    border-left: 3px solid var(--border-strong);
    color: var(--text-dim);
  }
  hr {
    border: 0;
    border-top: 1px solid var(--border);
  }
  .table {
    overflow-x: auto;
  }
  table {
    border-collapse: collapse;
    font-size: var(--fs-13);
  }
  th,
  td {
    padding: 4px var(--sp-2);
    border: 1px solid var(--border);
    text-align: left;
  }
</style>
