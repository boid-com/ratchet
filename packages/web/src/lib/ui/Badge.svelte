<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { Tone } from './tone.ts'

  let {
    tone = 'neutral',
    children,
    label,
  }: {
    tone?: Tone | 'neutral' | 'accent' | undefined
    children: Snippet
    /** Words for assistive technology when the visible content is only a number. */
    label?: string | undefined
  } = $props()
</script>

<span class="badge {tone}" aria-label={label} title={label}>{@render children()}</span>

<style>
  .badge {
    display: inline-flex;
    align-items: center;
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    justify-content: center;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    line-height: 1;
    white-space: nowrap;
    background: var(--surface-2);
    color: var(--text-dim);
    border: 1px solid var(--border);
  }
  .accent {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
    border-color: transparent;
  }
  .run {
    background: var(--run-bg);
    color: var(--run);
    border-color: transparent;
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
    border-color: transparent;
  }
  .warn {
    background: var(--warn-bg);
    color: var(--warn);
    border-color: transparent;
  }
  .bad {
    background: var(--bad-bg);
    color: var(--bad);
    border-color: transparent;
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
    border-color: transparent;
  }
</style>
