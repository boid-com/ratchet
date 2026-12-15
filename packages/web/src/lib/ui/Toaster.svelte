<script lang="ts">
  import Icon from './Icon.svelte'
  import IconButton from './IconButton.svelte'
  import type { IconName } from './icons.ts'
  import { toasts } from './toast.svelte.ts'
  import type { Tone } from './tone.ts'

  const icons: Record<Tone, IconName> = {
    ok: 'check',
    run: 'info',
    wait: 'clock',
    warn: 'alert',
    bad: 'alert',
    mute: 'info',
  }
</script>

<div class="toaster" role="region" aria-label="Notifications" aria-live="polite" data-testid="toaster">
  {#each toasts.items as item (item.id)}
    <div class="toast {item.tone}" role={item.tone === 'bad' ? 'alert' : 'status'} data-testid="toast">
      <span class="icon"><Icon name={icons[item.tone]} /></span>
      <p>{item.message}</p>
      {#if item.action}
        {@const action = item.action}
        <button
          type="button"
          class="action"
          onclick={() => {
            action.onclick()
            toasts.dismiss(item.id)
          }}>{action.label}</button
        >
      {/if}
      <IconButton icon="close" size="sm" label="Dismiss" tooltip={false} onclick={() => toasts.dismiss(item.id)} />
    </div>
  {/each}
</div>

<style>
  .toaster {
    position: fixed;
    right: var(--sp-4);
    bottom: var(--sp-4);
    z-index: 60;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    width: min(380px, calc(100vw - 2 * var(--sp-4)));
    pointer-events: none;
  }
  .toast {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-3);
    border: 1px solid var(--border-strong);
    border-left-width: 3px;
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: var(--shadow);
    pointer-events: auto;
    animation: enter var(--dur) var(--ease);
  }
  p {
    flex: 1;
    padding-top: 4px;
    overflow-wrap: anywhere;
  }
  .icon {
    padding-top: 5px;
  }
  .ok {
    border-left-color: var(--ok);
  }
  .ok .icon {
    color: var(--ok);
  }
  .bad {
    border-left-color: var(--bad);
  }
  .bad .icon {
    color: var(--bad);
  }
  .warn {
    border-left-color: var(--warn);
  }
  .warn .icon {
    color: var(--warn);
  }
  .run .icon,
  .wait .icon,
  .mute .icon {
    color: var(--text-dim);
  }
  .action {
    margin-top: 2px;
    padding: 2px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-weight: var(--fw-strong);
    cursor: pointer;
  }
  @keyframes enter {
    from {
      opacity: 0;
      transform: translateY(8px);
    }
  }
  @media (max-width: 699px) {
    .toaster {
      bottom: calc(var(--bottombar-h) + var(--sp-2));
    }
  }
</style>
