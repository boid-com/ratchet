<script lang="ts">
  import IconButton from '../lib/ui/IconButton.svelte'
  import { DETAIL_MAX, DETAIL_MIN, detail } from './detail.svelte.ts'

  let dragging = $state(false)

  function onpointerdown(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement
    handle.setPointerCapture(event.pointerId)
    dragging = true
    const startX = event.clientX
    const startWidth = detail.width
    const move = (e: PointerEvent) => detail.resize(startWidth + (startX - e.clientX))
    const up = () => {
      dragging = false
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  }

  function onhandlekey(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft') detail.resize(detail.width + 24)
    else if (event.key === 'ArrowRight') detail.resize(detail.width - 24)
    else return
    event.preventDefault()
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation()
      detail.close()
    }
  }
</script>

{#if detail.content && detail.available}
  {@const content = detail.content}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape inside the panel closes it) -->
  <aside
    class="detail"
    class:dragging
    style:width={`${detail.width}px`}
    aria-label={content.title}
    data-testid="detail-panel"
    {onkeydown}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (a focusable separator is the ARIA window-splitter pattern) -->
    <div
      class="handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the detail panel"
      aria-valuemin={DETAIL_MIN}
      aria-valuemax={DETAIL_MAX}
      aria-valuenow={detail.width}
      tabindex="0"
      {onpointerdown}
      onkeydown={onhandlekey}
    ></div>
    <header>
      <h2>{content.title}</h2>
      {#if content.href}<a class="page-link" href={content.href}>Open as page</a>{/if}
      <IconButton icon="close" label="Close the detail panel" onclick={() => detail.close()} data-testid="detail-close" />
    </header>
    <div class="content">{@render content.body()}</div>
  </aside>
{/if}

<style>
  .detail {
    position: sticky;
    top: var(--topbar-h);
    align-self: start;
    flex: none;
    height: calc(100dvh - var(--topbar-h));
    display: flex;
    flex-direction: column;
    border-left: 1px solid var(--border);
    background: var(--surface);
  }
  .dragging {
    user-select: none;
  }
  .handle {
    position: absolute;
    left: -3px;
    top: 0;
    bottom: 0;
    width: 6px;
    cursor: col-resize;
    z-index: 1;
  }
  .handle:hover,
  .handle:focus-visible,
  .dragging .handle {
    background: var(--accent);
    opacity: 0.5;
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  h2 {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-14);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .page-link {
    font-size: var(--fs-13);
    white-space: nowrap;
  }
  .content {
    flex: 1;
    overflow: auto;
    padding: var(--sp-4);
  }
</style>
