<script lang="ts">
  import type { Feedback } from '@ratchet-ui/shared'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import { anchorLabel, hopWords, routeWords, stateWords } from './feedback-words.ts'

  /**
   * Feedback items with their life hop by hop (REV-6): received → sent → in a brief or a plan → accepted,
   * each with its time, and the tasks it reached.
   */
  let {
    items,
    previewLabels = new Map(),
  }: { items: readonly Feedback[]; previewLabels?: ReadonlyMap<string, string> } = $props()
</script>

{#if items.length > 0}
  <ul class="items" data-testid="feedback-items">
    {#each items as item (item.id)}
      {@const state = stateWords(item)}
      <li data-testid="feedback-item" data-id={item.id} data-state={item.state}>
        <p class="head">
          <StatePill tone={state.tone} label={state.label} size="sm" />
          <span class="about"
            >On {anchorLabel(item.anchor, item.anchor.kind === 'preview' ? previewLabels.get(item.anchor.previewId) : undefined)}{#if item.route}, as {routeWords(item.route).label.toLowerCase()}{/if}</span
          >
        </p>
        <p class="text">{item.text}</p>
        <ol class="hops" aria-label="What happened to it">
          {#each item.hops as hop (hop.hop)}
            <li data-testid="feedback-hop" data-hop={hop.hop}>{hopWords(hop)} <RelativeTime at={hop.at} /></li>
          {/each}
        </ol>
        {#if item.tasks.length > 0 && item.route?.kind === 'planner-guidance'}
          <p class="dim">The plan made {item.tasks.join(', ')}.</p>
        {/if}
        {#if item.problem}<p class="problem" role="alert">{item.problem}</p>{/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .items {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--sp-3);
  }
  .items > li {
    border-left: 3px solid var(--border-strong);
    padding-left: var(--sp-3);
    min-width: 0;
  }
  .head {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
    margin: 0;
    font-size: var(--fs-13);
  }
  .text {
    margin: var(--sp-1) 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .hops {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-3);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .hops li + li::before {
    content: '→ ';
  }
  .dim {
    color: var(--text-dim);
    font-size: var(--fs-13);
    margin: var(--sp-1) 0 0;
  }
  .problem {
    color: var(--bad);
    margin: var(--sp-1) 0 0;
  }
</style>
