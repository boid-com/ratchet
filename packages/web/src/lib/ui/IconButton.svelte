<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons.ts'
  import Tooltip from './Tooltip.svelte'

  let {
    icon,
    label,
    pressed,
    size = 'md',
    tooltip = true,
    ...rest
  }: {
    icon: IconName
    /** What the button does, in words: its accessible name and its tooltip. */
    label: string
    /** For toggles: whether it is on. */
    pressed?: boolean | undefined
    size?: 'sm' | 'md' | undefined
    tooltip?: boolean | undefined
  } & Omit<HTMLButtonAttributes, 'children' | 'aria-label'> = $props()
</script>

{#if tooltip}
  <Tooltip text={label}>
    {#snippet children(tip)}
      <button type="button" class="ib {size}" aria-label={label} aria-pressed={pressed} {...tip} {...rest}>
        <Icon name={icon} size={size === 'sm' ? 14 : 16} />
      </button>
    {/snippet}
  </Tooltip>
{:else}
  <button type="button" class="ib {size}" aria-label={label} aria-pressed={pressed} {...rest}>
    <Icon name={icon} size={size === 'sm' ? 14 : 16} />
  </button>
{/if}

<style>
  .ib {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-h);
    height: var(--control-h);
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition:
      background var(--dur-fast) var(--ease),
      color var(--dur-fast) var(--ease);
  }
  .ib.sm {
    width: 26px;
    height: 26px;
  }
  .ib:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--text);
  }
  .ib[aria-pressed='true'] {
    background: var(--surface-2);
    color: var(--text);
    border-color: var(--border);
  }
  .ib:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
