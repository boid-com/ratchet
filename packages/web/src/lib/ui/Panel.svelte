<script lang="ts">
  import type { Snippet } from 'svelte'
  import Badge from './Badge.svelte'
  import Icon from './Icon.svelte'

  let {
    title,
    subtitle,
    count,
    collapsible = false,
    collapsed = $bindable(false),
    level = 2,
    id,
    testid,
    actions,
    children,
  }: {
    title: string
    subtitle?: string | undefined
    /** A number shown beside the title (for example how many items a collapsed panel holds). */
    count?: number | undefined
    collapsible?: boolean | undefined
    collapsed?: boolean | undefined
    level?: 2 | 3 | undefined
    id?: string | undefined
    testid?: string | undefined
    actions?: Snippet | undefined
    children: Snippet
  } = $props()

  const bodyId = $props.id()
</script>

<section class="panel" {id} data-testid={testid} aria-labelledby={`${bodyId}-h`}>
  <header>
    <svelte:element this={`h${level}`} id={`${bodyId}-h`} class="title">
      {#if collapsible}
        <button
          type="button"
          class="toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onclick={() => (collapsed = !collapsed)}
        >
          <span class="chev" class:open={!collapsed}><Icon name="chevronRight" size={14} /></span>
          {title}
          {#if count !== undefined}<Badge>{count}</Badge>{/if}
        </button>
      {:else}
        {title}
        {#if count !== undefined}<Badge>{count}</Badge>{/if}
      {/if}
    </svelte:element>
    {#if subtitle}<p class="subtitle">{subtitle}</p>{/if}
    {#if actions}<div class="actions">{@render actions()}</div>{/if}
  </header>
  {#if !collapsible || !collapsed}
    <div class="body" id={bodyId}>{@render children()}</div>
  {/if}
</section>

<style>
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--panel-radius);
    min-width: 0;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-1) var(--sp-3);
    padding: var(--sp-4);
  }
  .title {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
    margin: 0;
  }
  .subtitle {
    color: var(--text-faint);
    font-size: var(--fs-13);
  }
  .actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .chev {
    display: inline-flex;
    color: var(--text-faint);
    transition: transform var(--dur-fast) var(--ease);
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .body {
    padding: 0 var(--sp-4) var(--sp-4);
  }
</style>
