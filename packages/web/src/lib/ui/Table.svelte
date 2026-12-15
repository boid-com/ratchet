<script lang="ts" generics="T">
  import type { Snippet } from 'svelte'
  import { flip } from 'svelte/animate'
  import { cubicOut } from 'svelte/easing'
  import { MediaQuery } from 'svelte/reactivity'
  import Icon from './Icon.svelte'
  import type { Column, Sort } from './types.ts'

  /**
   * A table with a sticky header, sortable columns (`aria-sort`) and keyboard rows: Arrow keys or j/k move
   * between rows, Enter opens one. `cell` renders each cell.
   */
  let {
    columns,
    rows,
    key,
    cell,
    caption,
    sort = $bindable(null),
    onactivate,
    selected = null,
    testid,
    empty,
    animated = false,
  }: {
    columns: Column<T>[]
    rows: T[]
    key: (row: T) => string
    cell: Snippet<[T, Column<T>]>
    /** Describes the table for assistive technology. */
    caption: string
    sort?: Sort | null | undefined
    onactivate?: ((row: T) => void) | undefined
    selected?: string | null | undefined
    testid?: string | undefined
    empty?: Snippet | undefined
    /** A row whose place changes moves there instead of jumping (not with reduced motion). Off by default. */
    animated?: boolean
  } = $props()

  const reduced = new MediaQuery('prefers-reduced-motion: reduce', false)
  const moveMs = $derived(animated && !reduced.current ? 200 : 0)

  const sorted = $derived.by(() => {
    if (!sort) return rows
    const column = columns.find((c) => c.id === sort?.id)
    const value = column?.value
    if (!value) return rows
    const factor = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const x = value(a)
      const y = value(b)
      if (x === y) return 0
      if (x === null) return 1
      if (y === null) return -1
      return (x < y ? -1 : 1) * factor
    })
  })

  function toggle(column: Column<T>): void {
    sort =
      sort?.id === column.id
        ? { id: column.id, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
        : { id: column.id, dir: 'asc' }
  }

  function ariaSort(column: Column<T>): 'ascending' | 'descending' | 'none' | undefined {
    if (!column.value) return undefined
    if (sort?.id !== column.id) return 'none'
    return sort.dir === 'asc' ? 'ascending' : 'descending'
  }

  function onrowkey(event: KeyboardEvent, row: T): void {
    const tr = event.currentTarget as HTMLTableRowElement
    if (event.key === 'Enter') {
      onactivate?.(row)
    } else if (event.key === 'ArrowDown' || event.key === 'j') {
      ;(tr.nextElementSibling as HTMLElement | null)?.focus()
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
      ;(tr.previousElementSibling as HTMLElement | null)?.focus()
    } else return
    event.preventDefault()
  }

  function hideClass(column: Column<T>): string {
    return column.hideBelow ? `hide-below-${column.hideBelow}` : ''
  }
</script>

<div class="wrap" data-testid={testid}>
  <table>
    <caption class="sr-only">{caption}</caption>
    <thead>
      <tr>
        {#each columns as column (column.id)}
          <th
            scope="col"
            class={hideClass(column)}
            class:end={column.align === 'end'}
            style:--column-width={column.width}
            aria-sort={ariaSort(column)}
          >
            {#if column.value}
              <button type="button" class="sort" onclick={() => toggle(column)}>
                {column.label}
                <span class="arrow" class:active={sort?.id === column.id} class:desc={sort?.id === column.id && sort.dir === 'desc'}
                  ><Icon name="chevronDown" size={12} /></span
                >
              </button>
            {:else}
              {column.label}
            {/if}
          </th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each sorted as row (key(row))}
        <tr
          animate:flip={{ duration: moveMs, easing: cubicOut }}
          tabindex={onactivate ? 0 : undefined}
          class:interactive={onactivate !== undefined}
          aria-selected={selected === null ? undefined : selected === key(row)}
          data-key={key(row)}
          onclick={(event) => {
            // A click on a control inside the row (a link, a menu) is that control's, not the row's.
            const target = event.target as Element
            if (target.closest('a, button, input, select, textarea, [role="menu"]')) return
            onactivate?.(row)
          }}
          onkeydown={(event) => onrowkey(event, row)}
        >
          {#each columns as column (column.id)}
            <td class={hideClass(column)} class:end={column.align === 'end'}>{@render cell(row, column)}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
  {#if rows.length === 0 && empty}<div class="empty">{@render empty()}</div>{/if}
</div>

<style>
  .wrap {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: var(--fs-13);
  }
  th {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-dim);
    font-weight: var(--fw-strong);
    font-size: var(--fs-12);
    text-align: left;
    white-space: nowrap;
  }
  td {
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    vertical-align: top;
  }
  .end {
    text-align: right;
  }
  tr.interactive {
    cursor: pointer;
  }
  tr.interactive:hover td,
  tr[aria-selected='true'] td {
    background: var(--surface-2);
  }
  tr:focus-visible {
    outline-offset: -2px;
  }
  .sort {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .sort:hover {
    color: var(--text);
  }
  .arrow {
    display: inline-flex;
    opacity: 0.35;
    transition: transform var(--dur-fast) var(--ease);
  }
  .arrow.active {
    opacity: 1;
    transform: rotate(180deg);
  }
  .arrow.active.desc {
    transform: none;
  }
  .empty {
    padding: var(--sp-4);
  }
  /* Fixed column widths are for wide screens; on a phone every column takes only the room it needs. */
  @media (min-width: 700px) {
    th {
      width: var(--column-width, auto);
    }
  }
  @media (max-width: 699px) {
    .hide-below-700 {
      display: none;
    }
  }
  @media (max-width: 1099px) {
    .hide-below-1100 {
      display: none;
    }
  }
</style>
