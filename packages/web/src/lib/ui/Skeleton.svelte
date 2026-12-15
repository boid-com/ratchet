<script lang="ts">
  /** A placeholder shaped like the content that is loading (UX §7: never a page-wide spinner). */
  let {
    lines = 3,
    height = 14,
    label = 'Loading',
  }: {
    lines?: number | undefined
    height?: number | undefined
    label?: string | undefined
  } = $props()

  const widths = ['92%', '78%', '85%', '64%', '88%', '70%']
</script>

<div class="skeleton" role="status" aria-label={label} aria-busy="true" data-testid="skeleton">
  {#each { length: lines }, i (i)}
    <span class="bar" style:width={widths[i % widths.length]} style:height={`${height}px`}></span>
  {/each}
</div>

<style>
  .skeleton {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-1) 0;
  }
  .bar {
    display: block;
    border-radius: 4px;
    background: linear-gradient(90deg, var(--surface-2) 0%, var(--border) 50%, var(--surface-2) 100%);
    background-size: 200% 100%;
    animation: shimmer 1.4s ease-in-out infinite;
  }
  @keyframes shimmer {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: -100% 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .bar {
      animation: none;
    }
  }
</style>
