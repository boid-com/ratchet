<script lang="ts">
  /**
   * A website an agent built, in the sandbox frame (REV-3, ruling 19): served from the preview origin, run
   * with an opaque origin, never able to reach this interface. The width switch shows it as a phone, a
   * tablet or a desktop would, scaled to fit.
   */
  let { url, label }: { url: string; label: string } = $props()

  const WIDTHS = [
    { id: 'phone', label: 'Phone', px: 390 },
    { id: 'tablet', label: 'Tablet', px: 768 },
    { id: 'desktop', label: 'Desktop', px: 1280 },
  ] as const
  let chosen = $state<(typeof WIDTHS)[number]['id']>('desktop')
  let box = $state(0)
  const px = $derived(WIDTHS.find((w) => w.id === chosen)?.px ?? 1280)
  const scale = $derived(box > 0 ? Math.min(1, box / px) : 1)
</script>

<div class="site-viewer" data-testid="site-viewer">
  <div class="tools" role="radiogroup" aria-label="Width">
    {#each WIDTHS as w (w.id)}
      <button
        type="button"
        role="radio"
        aria-checked={chosen === w.id}
        class:on={chosen === w.id}
        onclick={() => (chosen = w.id)}
        data-testid="width-{w.id}">{w.label} <span class="px">{w.px}</span></button
      >
    {/each}
  </div>
  <div class="stage" bind:clientWidth={box}>
    <iframe
      title={label}
      src={url}
      sandbox="allow-scripts allow-forms allow-popups"
      referrerpolicy="no-referrer"
      style:width="{px}px"
      style:height="{Math.round(560 / scale)}px"
      style:transform="scale({scale})"
      style:margin-left="{Math.max(0, (box - px * scale) / 2)}px"
      data-testid="site-frame"
      data-width={px}
    ></iframe>
  </div>
</div>

<style>
  .site-viewer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .tools {
    display: flex;
    gap: 6px;
  }
  .px {
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  button {
    font: inherit;
    font-size: var(--fs-13);
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 2px 10px;
    cursor: pointer;
  }
  button.on {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .stage {
    height: 560px;
    overflow: hidden;
    background: var(--surface-2);
    border-radius: var(--radius);
  }
  iframe {
    display: block;
    border: 0;
    background: #fff;
    transform-origin: top left;
  }
</style>
