<script lang="ts">
  import type { LimitDistribution } from '@ratchet-ui/shared'
  import { formatDuration } from '../../lib/format/time.ts'
  import { distributionWords } from './format.ts'

  /**
   * What was observed against a time limit (F27): a tiny histogram from zero to the larger of the limit
   * and the longest, the limit as a line, the median as a tick, and one sentence that says the numbers,
   * so the picture is never the only way to read it.
   */
  let { distribution, limit, testid }: { distribution: LimitDistribution; limit: number; testid?: string } = $props()

  const W = 168
  const H = 28
  const top = $derived(distribution.edges.at(-1) || 1)
  const tallest = $derived(Math.max(1, ...distribution.counts))
  const step = $derived(W / distribution.counts.length)
  const x = (seconds: number) => Math.min(W, (seconds / top) * W)
</script>

<div class="histogram" data-testid={testid}>
  <svg width={W} height={H + 2} viewBox="0 0 {W} {H + 2}" aria-hidden="true">
    {#each distribution.counts as n, i (i)}
      {#if n > 0}
        <rect
          x={i * step + 1}
          y={H - Math.max(2, (n / tallest) * H)}
          width={Math.max(1, step - 2)}
          height={Math.max(2, (n / tallest) * H)}
          class:over={(distribution.edges[i + 1] ?? 0) > limit}
        />
      {/if}
    {/each}
    <line class="limit" x1={x(limit)} x2={x(limit)} y1="0" y2={H + 2} />
    <line class="median" x1={x(distribution.p50)} x2={x(distribution.p50)} y1={H - 6} y2={H + 2} />
  </svg>
  <p class="words">
    {distributionWords(distribution)}
    <span class="legend">Bars from 0 to {formatDuration(top * 1000, { seconds: true })}; the line is the limit.</span>
  </p>
</div>

<style>
  .histogram {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2) var(--sp-3);
  }
  svg {
    flex: none;
    background: var(--surface-2);
    border-radius: 3px;
  }
  rect {
    fill: var(--run);
  }
  rect.over {
    fill: var(--warn);
  }
  .limit {
    stroke: var(--bad);
    stroke-width: 2;
  }
  .median {
    stroke: var(--text);
    stroke-width: 2;
  }
  .words {
    margin: 0;
    flex: 1 1 260px;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .legend {
    color: var(--text-faint);
  }
</style>
