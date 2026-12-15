<script lang="ts">
  import type { Snippet } from 'svelte'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons.ts'
  import type { Tone } from './tone.ts'

  /** A full-width strip for page-wide conditions: connection lost, viewing the past, observe-only. */
  let {
    tone = 'warn',
    icon,
    testid,
    children,
    actions,
  }: {
    tone?: Tone | undefined
    icon?: IconName | undefined
    testid?: string | undefined
    children: Snippet
    actions?: Snippet | undefined
  } = $props()

  const defaultIcon: Record<Tone, IconName> = {
    ok: 'check',
    run: 'info',
    wait: 'clock',
    warn: 'alert',
    bad: 'alert',
    mute: 'info',
  }
</script>

<div class="banner {tone}" role="status" data-testid={testid}>
  <Icon name={icon ?? defaultIcon[tone]} />
  <div class="text">{@render children()}</div>
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    min-height: 36px;
    padding: 6px var(--sp-4);
    font-size: var(--fs-13);
  }
  /* The text keeps a readable width; on a phone the buttons go to their own line instead of squeezing it. */
  .text {
    flex: 1 1 16rem;
    min-width: 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-left: auto;
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .run {
    background: var(--run-bg);
    color: var(--run);
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .warn {
    background: var(--warn-bg);
    color: var(--warn);
  }
  .bad {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
  }
</style>
