<script lang="ts">
  import type { Pin, Region } from './marks.ts'

  /**
   * An image with zoom (REV-3): fit, 100 %, 200 %, 400 %. The zoomed image scrolls inside its frame, which
   * takes focus so the arrow keys scroll it. Feedback pins sit on the areas they are about, saying where each
   * item has got to (REV-5); while `marking`, dragging on the image draws a new area.
   */
  let {
    url,
    label,
    pins = [],
    marking = false,
    onregion,
  }: {
    url: string
    label: string
    pins?: readonly Pin[]
    marking?: boolean
    onregion?: (region: Region) => void
  } = $props()

  const LEVELS = [0, 1, 2, 4] as const
  let level = $state(0)
  let natural = $state(0)
  const zoom = $derived(LEVELS[level] ?? 0)

  let image = $state<HTMLImageElement | null>(null)
  /** The image's box inside the frame's content, in pixels. */
  let box = $state({ left: 0, top: 0, width: 0, height: 0 })
  let start = $state<{ x: number; y: number } | null>(null)
  let draft = $state<Region | null>(null)

  function measure(): void {
    if (!image) return
    box = { left: image.offsetLeft, top: image.offsetTop, width: image.clientWidth, height: image.clientHeight }
  }

  $effect(() => {
    if (!image) return
    const observer = new ResizeObserver(measure)
    observer.observe(image)
    return () => observer.disconnect()
  })

  const clamp = (n: number) => Math.min(1, Math.max(0, n))
  function at(event: PointerEvent): { x: number; y: number } {
    const rect = (image as HTMLImageElement).getBoundingClientRect()
    return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) }
  }
  const between = (a: { x: number; y: number }, b: { x: number; y: number }): Region => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  })

  function down(event: PointerEvent): void {
    if (!marking || !image) return
    event.preventDefault()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    start = at(event)
    draft = { ...start, width: 0, height: 0 }
  }
  function move(event: PointerEvent): void {
    if (start) draft = between(start, at(event))
  }
  function up(event: PointerEvent): void {
    if (!start) return
    const region = between(start, at(event))
    start = null
    draft = null
    // A click without a drag marks a small area around the point.
    const sized =
      region.width < 0.02 && region.height < 0.02
        ? { x: clamp(region.x - 0.03), y: clamp(region.y - 0.03), width: 0.06, height: 0.06 }
        : region
    onregion?.(sized)
  }

  const place = (r: Region) =>
    `left:${box.left + r.x * box.width}px;top:${box.top + r.y * box.height}px;width:${r.width * box.width}px;height:${r.height * box.height}px`
</script>

<div class="image-viewer" data-testid="image-viewer">
  <div class="tools" role="toolbar" aria-label="Zoom">
    <button type="button" onclick={() => (level = Math.max(0, level - 1))} disabled={level === 0} aria-label="Zoom out">−</button>
    <span data-testid="image-zoom">{zoom === 0 ? 'Fit' : `${zoom * 100} %`}</span>
    <button type="button" onclick={() => (level = Math.min(LEVELS.length - 1, level + 1))} disabled={level === LEVELS.length - 1} aria-label="Zoom in" data-testid="image-zoom-in">+</button>
    <button type="button" onclick={() => (level = 0)} disabled={level === 0}>Fit</button>
    {#if marking}<span class="hint" data-testid="image-marking">Drag on the image to mark an area</span>{/if}
  </div>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="frame" tabindex="0" aria-label={label} role="region">
    <img
      bind:this={image}
      src={url}
      alt={label}
      bind:naturalWidth={natural}
      class:fit={zoom === 0}
      class:marking
      style:width={zoom === 0 || natural === 0 ? undefined : `${natural * zoom}px`}
      style:max-width={zoom === 0 ? undefined : 'none'}
      onload={measure}
      onpointerdown={down}
      onpointermove={move}
      onpointerup={up}
      draggable="false"
      data-testid="image"
    />
    {#each pins as pin (pin.id)}
      <div class="pin {pin.tone}" style={place(pin.region)} data-testid="image-pin" data-id={pin.id}>
        <span>{pin.label}</span>
      </div>
    {/each}
    {#if draft}<div class="pin draft" style={place(draft)} aria-hidden="true"></div>{/if}
  </div>
</div>

<style>
  .image-viewer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-height: 0;
    height: 100%;
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .hint {
    color: var(--text);
    font-weight: var(--fw-strong);
  }
  .frame {
    position: relative;
    flex: 1;
    min-height: 200px;
    overflow: auto;
    background: var(--surface-2);
    border-radius: var(--radius);
    display: grid;
  }
  .frame:focus-visible {
    outline: 2px solid var(--focus);
  }
  img {
    display: block;
    margin: auto;
    image-rendering: auto;
  }
  img.fit {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  img.marking {
    cursor: crosshair;
    touch-action: none;
  }
  .pin {
    position: absolute;
    box-sizing: border-box;
    border: 2px solid var(--run);
    border-radius: 4px;
    pointer-events: none;
  }
  .pin span {
    position: absolute;
    left: -2px;
    bottom: 100%;
    max-width: 240px;
    padding: 0 6px;
    border-radius: 4px 4px 4px 0;
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    background: var(--run);
    color: var(--surface);
  }
  .pin.ok {
    border-color: var(--ok);
  }
  .pin.ok span {
    background: var(--ok);
  }
  .pin.bad {
    border-color: var(--bad);
  }
  .pin.bad span {
    background: var(--bad);
  }
  .pin.wait {
    border-color: var(--wait);
  }
  .pin.wait span {
    background: var(--wait);
  }
  .pin.draft {
    border-style: dashed;
    border-color: var(--text);
  }
  button {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 0 10px;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.4;
    cursor: default;
  }
</style>
