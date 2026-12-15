<script lang="ts">
  import type { Snippet } from 'svelte'

  /**
   * A short description shown on hover and on keyboard focus. The trigger receives the attributes that
   * link it to the description: `{#snippet children(tip)}<button {...tip}>…</button>{/snippet}`.
   */
  let {
    text,
    placement = 'bottom',
    children,
  }: {
    text: string
    placement?: 'top' | 'bottom' | undefined
    children: Snippet<[{ 'aria-describedby': string }]>
  } = $props()

  const id = $props.id()
  let open = $state(false)
  let shift = $state(0)
  let tipEl: HTMLSpanElement | undefined = $state()
  let hoverTimer: ReturnType<typeof setTimeout> | undefined

  // Keep an open tooltip inside the viewport: shift it sideways when it would cross an edge.
  $effect(() => {
    if (!open || !tipEl) return
    shift = 0
    const rect = tipEl.getBoundingClientRect()
    const margin = 8
    if (rect.right > window.innerWidth - margin) shift = window.innerWidth - margin - rect.right
    else if (rect.left < margin) shift = margin - rect.left
  })

  function show(delay: number): void {
    clearTimeout(hoverTimer)
    if (delay === 0) open = true
    else hoverTimer = setTimeout(() => (open = true), delay)
  }
  function hide(): void {
    clearTimeout(hoverTimer)
    open = false
  }
  function onkeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && open) hide()
  }
</script>

<span
  class="host"
  role="presentation"
  onmouseenter={() => show(350)}
  onmouseleave={hide}
  onfocusin={() => show(0)}
  onfocusout={hide}
  {onkeydown}
>
  {@render children({ 'aria-describedby': id })}
  <span
    class="tip {placement}"
    class:open
    role="tooltip"
    {id}
    bind:this={tipEl}
    style:transform={`translateX(calc(-50% + ${shift}px))`}>{text}</span
  >
</span>

<style>
  .host {
    position: relative;
    display: inline-flex;
  }
  .tip {
    position: absolute;
    left: 50%;
    z-index: 30;
    width: max-content;
    max-width: 280px;
    padding: 4px 8px;
    border-radius: var(--radius);
    background: var(--text);
    color: var(--bg);
    font-size: var(--fs-12);
    font-weight: var(--fw);
    line-height: 1.35;
    white-space: normal;
    text-align: center;
    pointer-events: none;
    display: none;
    opacity: 1;
    transition: opacity var(--dur-fast) var(--ease);
  }
  .tip.bottom {
    top: calc(100% + 6px);
  }
  .tip.top {
    bottom: calc(100% + 6px);
  }
  .tip.open {
    display: block;
    @starting-style {
      opacity: 0;
    }
  }
</style>
