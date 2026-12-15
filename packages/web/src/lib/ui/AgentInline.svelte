<script lang="ts">
  import AgentInline from './AgentInline.svelte'
  import type { Inline } from './agent-markdown.ts'

  let { nodes }: { nodes: Inline[] } = $props()
</script>

{#each nodes as node, i (i)}
  {#if node.k === 'text'}{node.text}{:else if node.k === 'strong'}<strong
      ><AgentInline nodes={node.children} /></strong
    >{:else if node.k === 'em'}<em><AgentInline nodes={node.children} /></em>{:else if node.k === 'del'}<del
      ><AgentInline nodes={node.children} /></del
    >{:else if node.k === 'code'}<code>{node.text}</code>{:else if node.k === 'link'}{#if node.href}<a
        href={node.href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        data-native=""><AgentInline nodes={node.children} /></a
      >{:else}<AgentInline nodes={node.children} />{/if}{:else if node.k === 'image'}<span class="image"
      >[image: {node.alt}]</span
    >{:else if node.k === 'br'}<br />{/if}
{/each}

<style>
  code {
    padding: 0 4px;
    border-radius: 4px;
    background: var(--surface-2);
    font-size: 0.92em;
    overflow-wrap: anywhere;
  }
  .image {
    color: var(--text-faint);
  }
  a {
    overflow-wrap: anywhere;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
</style>
