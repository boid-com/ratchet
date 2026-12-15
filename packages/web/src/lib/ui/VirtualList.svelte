<script lang="ts" generics="T">
  import { type Snippet, tick } from 'svelte'
  import { VList } from 'virtua/svelte'

  /**
   * A list that renders only what is on screen (ARCHITECTURE §12: anything that can exceed 200 rows).
   * Rows may have any height; they are measured as they appear. `scrollToIndex` and `scrollToEnd` are for
   * views that follow a growing list. With `onopen`, the keyboard moves through the rows (UX §8: `j`/`k` or
   * the arrows, Home and End) and Enter opens the focused one.
   */
  let {
    items,
    getKey,
    height = '100%',
    label,
    onscroll,
    onopen,
    testid,
    children: renderItem,
  }: {
    items: readonly T[]
    getKey: (item: T, index: number) => string | number
    /** CSS height of the scrolling area. */
    height?: string | undefined
    /** Names the list for assistive technology. */
    label: string
    /** Called with the scroll offset, and whether the end of the list is in view. */
    onscroll?: ((offset: number, atEnd: boolean) => void) | undefined
    /** Opens a row (Enter on it); turns on moving through the rows with the keyboard. */
    onopen?: ((item: T, index: number) => void) | undefined
    testid?: string | undefined
    children: Snippet<[T, number]>
  } = $props()

  let list: ReturnType<typeof VList> | undefined = $state()
  let box: HTMLDivElement | undefined = $state()
  /** The row the keyboard is on, or null before the first key. */
  let active = $state<number | null>(null)

  /** Bring a row into view, wait for it to be drawn, and focus it. */
  async function focusRow(index: number): Promise<void> {
    const to = Math.max(0, Math.min(items.length - 1, index))
    active = to
    // The focused row may be dropped from the page while the list scrolls; the list itself keeps the focus
    // meanwhile, so a key pressed before the new row is drawn still reaches this list and is not lost.
    box?.querySelector<HTMLElement>('[role="list"]')?.focus({ preventScroll: true })
    list?.scrollToIndex(to, { align: 'nearest' })
    await tick()
    // A row far away is drawn only once the list has scrolled there, and the list may draw it again while it
    // settles: focus whichever node is the row now, until it has kept the focus for two frames.
    // A scroll still settling from an earlier key can carry the list past this row: ask again while it is missing.
    let held = 0
    for (let frame = 0; frame < 120 && active === to && held < 2; frame++) {
      const row = box?.querySelector<HTMLElement>(`[data-row="${to}"]`)
      if (row && document.activeElement === row) held++
      else if (row) {
        held = 0
        row.focus({ preventScroll: true })
      } else if (frame % 6 === 5) list?.scrollToIndex(to, { align: 'nearest' })
      await new Promise((done) => requestAnimationFrame(() => done(null)))
    }
  }

  function onkeydown(event: KeyboardEvent): void {
    if (!onopen || items.length === 0 || event.ctrlKey || event.metaKey || event.altKey) return
    // Enter on a link or button inside a row is that control's own.
    if (event.key === 'Enter' && (event.target as HTMLElement).closest('a, button')) return
    const at = active ?? -1
    let to: number | null = null
    if (event.key === 'j' || event.key === 'ArrowDown') to = at + 1
    else if (event.key === 'k' || event.key === 'ArrowUp') to = Math.max(0, at - 1)
    else if (event.key === 'Home') to = 0
    else if (event.key === 'End') to = items.length - 1
    else if (event.key === 'Enter' && active !== null) {
      event.preventDefault()
      const item = items[active]
      if (item !== undefined) onopen(item, active)
      return
    }
    if (to === null) return
    event.preventDefault()
    void focusRow(to)
  }

  export function scrollToIndex(index: number): void {
    list?.scrollToIndex(index)
  }

  export function scrollToEnd(): void {
    if (items.length > 0) list?.scrollToIndex(items.length - 1, { align: 'end' })
  }

  function scrolled(offset: number): void {
    if (!onscroll || !list) return
    const atEnd = offset + list.getViewportSize() >= list.getScrollSize() - 4
    onscroll(offset, atEnd)
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions: the keys go to the list box and its rows inside -->
<div class="virtual" data-testid={testid} style:height bind:this={box} onkeydown={onopen ? onkeydown : undefined}>
  <VList
    bind:this={list}
    data={items}
    {getKey}
    style="height: 100%"
    role="list"
    aria-label={label}
    tabindex={0}
    onscroll={scrolled}
  >
    {#snippet children(item, index)}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex: -1 only, so the keyboard can land on a row it moved to -->
      <div
        role="listitem"
        data-row={index}
        class:active={onopen !== undefined && index === active}
        tabindex={onopen ? -1 : undefined}
        onfocus={() => {
          if (onopen) active = index
        }}
      >
        {@render renderItem(item, index)}
      </div>
    {/snippet}
  </VList>
</div>

<style>
  .virtual {
    min-height: 0;
    contain: strict;
  }
  [role='listitem']:focus {
    outline: none;
  }
  [role='listitem'].active {
    box-shadow: inset 2px 0 0 var(--accent);
    background: var(--surface-2);
  }
  [role='listitem']:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
</style>
