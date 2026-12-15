<script lang="ts">
  import type { Snippet } from 'svelte'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons.ts'

  /** An empty view: says why it is empty and what would fill it (UX §7). */
  let {
    title,
    icon,
    compact = false,
    testid,
    children,
    actions,
  }: {
    title: string
    icon?: IconName | undefined
    compact?: boolean | undefined
    testid?: string | undefined
    children?: Snippet | undefined
    actions?: Snippet | undefined
  } = $props()
</script>

<div class="empty" class:compact data-testid={testid}>
  {#if icon}<span class="icon"><Icon name={icon} size={compact ? 16 : 24} /></span>{/if}
  <div class="text">
    <p class="title">{title}</p>
    {#if children}<div class="why">{@render children()}</div>{/if}
    {#if actions}<div class="actions">{@render actions()}</div>{/if}
  </div>
</div>

<style>
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-8) var(--sp-4);
    text-align: center;
    color: var(--text-dim);
  }
  .text {
    display: flex;
    flex-direction: column;
    align-items: inherit;
    gap: var(--sp-2);
  }
  .empty.compact {
    flex-direction: row;
    align-items: flex-start;
    text-align: left;
    padding: var(--sp-2) 0;
    gap: var(--sp-2);
  }
  .compact .text {
    gap: 2px;
  }
  .compact .icon {
    padding-top: 2px;
  }
  .icon {
    color: var(--text-faint);
  }
  .title {
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .compact .title {
    font-weight: var(--fw);
  }
  .why {
    max-width: 52ch;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
</style>
