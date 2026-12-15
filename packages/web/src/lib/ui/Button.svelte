<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { HTMLButtonAttributes } from 'svelte/elements'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons.ts'

  type Variant = 'primary' | 'default' | 'quiet' | 'danger'

  let {
    variant = 'default',
    size = 'md',
    busy = false,
    disabled = false,
    type = 'button',
    href,
    icon,
    children,
    ...rest
  }: {
    variant?: Variant | undefined
    size?: 'sm' | 'md' | undefined
    /** Work started by this button is under way: shows progress and refuses further clicks. */
    busy?: boolean | undefined
    disabled?: boolean | undefined
    type?: 'button' | 'submit' | 'reset' | undefined
    /** Renders a link styled as a button. */
    href?: string | undefined
    icon?: IconName | undefined
    children?: Snippet | undefined
  } & Omit<HTMLButtonAttributes, 'type' | 'disabled' | 'children'> = $props()
</script>

{#if href !== undefined && !disabled}
  <a class="btn {variant} {size}" {href} {...rest as Record<string, unknown>}>
    {#if icon}<Icon name={icon} />{/if}
    {#if children}<span>{@render children()}</span>{/if}
  </a>
{:else}
  <button
    class="btn {variant} {size}"
    {type}
    disabled={disabled || busy}
    aria-busy={busy || undefined}
    {...rest}
  >
    {#if busy}
      <span class="spinner" aria-hidden="true"></span>
    {:else if icon}
      <Icon name={icon} />
    {/if}
    {#if children}<span>{@render children()}</span>{/if}
  </button>
{/if}

<style>
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    height: var(--control-h);
    padding: 0 var(--sp-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
    white-space: nowrap;
    cursor: pointer;
    text-decoration: none;
    transition:
      background var(--dur-fast) var(--ease),
      border-color var(--dur-fast) var(--ease),
      transform var(--dur-fast) var(--ease);
  }
  .btn.sm {
    height: 30px;
    padding: 0 var(--sp-2);
    font-size: var(--fs-12);
  }
  .btn:hover:not(:disabled) {
    border-color: var(--text-faint);
    text-decoration: none;
  }
  .btn:active:not(:disabled) {
    transform: translateY(1px);
  }
  .btn:disabled {
    cursor: default;
    opacity: 0.55;
  }
  .btn[aria-busy='true'] {
    opacity: 0.8;
    cursor: progress;
  }
  .primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }
  .primary:hover:not(:disabled) {
    border-color: var(--text);
  }
  .quiet {
    background: transparent;
    border-color: transparent;
    color: var(--text-dim);
  }
  .quiet:hover:not(:disabled) {
    background: var(--surface-2);
    border-color: transparent;
    color: var(--text);
  }
  .danger {
    background: var(--bad);
    border-color: var(--bad);
    color: var(--on-bad);
  }
  .danger:hover:not(:disabled) {
    border-color: var(--text);
  }
  @media (pointer: coarse) {
    .btn.sm { min-height: 36px; }
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
      border-right-color: currentColor;
      opacity: 0.6;
    }
  }
</style>
