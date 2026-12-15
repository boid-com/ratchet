<script lang="ts">
  import type { Tone } from './tone.ts'

  let {
    tone,
    label,
    detail,
    pulse = false,
    href,
    size = 'md',
    testid,
  }: {
    tone: Tone
    /** The state in words; always shown, so colour is never the only signal. */
    label: string
    /** A few more words after a separator: "Working · 2 agents". */
    detail?: string | undefined
    /** A quiet pulse on the dot for things happening right now. */
    pulse?: boolean | undefined
    href?: string | undefined
    size?: 'sm' | 'md' | undefined
    testid?: string | undefined
  } = $props()
</script>

<svelte:element
  this={href ? 'a' : 'span'}
  class="pill {tone} {size}"
  {href}
  data-tone={tone}
  data-testid={testid}
>
  <span class="dot" class:pulse aria-hidden="true"></span>
  <span class="words">{label}{#if detail}<span class="sep" aria-hidden="true">{' · '}</span><span class="detail">{detail}</span>{/if}</span>
</svelte:element>

<style>
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    height: 26px;
    padding: 0 10px 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
    white-space: nowrap;
    text-decoration: none;
  }
  .pill.sm {
    height: 22px;
    font-size: var(--fs-12);
    padding: 0 8px 0 6px;
  }
  a.pill:hover {
    text-decoration: none;
    filter: brightness(1.1);
  }
  .words {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .detail {
    font-weight: var(--fw);
  }
  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: currentColor;
  }
  .dot.pulse {
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.35;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot.pulse {
      animation: none;
    }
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
