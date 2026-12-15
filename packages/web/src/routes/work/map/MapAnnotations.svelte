<script lang="ts">
  import type { IdLabel } from './labels.ts'

  /** Non-interactive overlays share the canvas coordinate system and never intercept pointer events. */
  let {
    labels,
    tip,
  }: {
    labels: readonly IdLabel[]
    tip: { tone: string; x: number; y: number; below: boolean; id: string; state: string; title: string } | null
  } = $props()
</script>

        {#if labels.some((label) => label.leader)}
          <svg class="leaders" aria-hidden="true">
            {#each labels as label (label.id)}
              {#if label.leader}
                <line
                  class={label.tone}
                  x1={label.leader.from.x}
                  y1={label.leader.from.y}
                  x2={label.leader.to.x}
                  y2={label.leader.to.y}
                  data-testid="map-leader"
                  data-task={label.id}
                />
              {/if}
            {/each}
          </svg>
        {/if}
        {#each labels as label (label.id)}
          <span
            class="label-id {label.tone}"
            style:left="{label.x}px"
            style:top="{label.y}px"
            style:width="{label.w}px"
            aria-hidden="true"
            data-testid="map-label"
            data-task={label.id}>{label.text}</span
          >
        {/each}
        {#if tip}
          <div
            class="tip {tip.tone}"
            class:below={tip.below}
            style:left="{tip.x}px"
            style:top="{tip.y}px"
            aria-hidden="true"
            data-testid="map-tip"
          >
            <span class="tip-id">{tip.id}</span>{#if tip.state}<span class="tip-state">{tip.state}</span>{/if}
            {#if tip.title}<span class="tip-title">{tip.title}</span>{/if}
          </div>
        {/if}

<style>
  .label-id {
    position: absolute;
    z-index: 5;
    box-sizing: border-box;
    height: 17px;
    padding: 0 4px;
    border: 1px solid var(--tone, var(--border-strong));
    border-radius: 4px;
    background: var(--surface);
    color: var(--text);
    font-family: var(--mono);
    font-size: 11px;
    line-height: 15px;
    white-space: nowrap;
    pointer-events: none;
  }
  .label-id.ok {
    --tone: var(--ok);
  }
  .leaders {
    position: absolute;
    inset: 0;
    z-index: 5;
    width: 100%;
    height: 100%;
    overflow: visible;
    pointer-events: none;
  }
  .leaders line {
    stroke: var(--text-dim);
    stroke-width: 1.5;
  }
  .label-id.run {
    --tone: var(--run);
  }
  .label-id.wait {
    --tone: var(--wait);
  }
  .label-id.warn {
    --tone: var(--warn);
  }
  .label-id.bad {
    --tone: var(--bad);
  }
  .tip {
    position: absolute;
    z-index: 10;
    transform: translate(-50%, calc(-100% - 8px));
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
    max-width: 340px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    font-size: var(--fs-13);
    box-shadow: 0 4px 16px var(--scrim);
    pointer-events: none;
  }
  .tip.below {
    transform: translate(-50%, 8px);
  }
  .tip-id {
    font-family: var(--mono);
    font-weight: var(--fw-strong);
  }
  .tip-state {
    color: var(--text-dim);
  }
  .tip-title {
    flex-basis: 100%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
</style>
