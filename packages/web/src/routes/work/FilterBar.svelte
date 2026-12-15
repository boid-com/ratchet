<script lang="ts">
  import { BOARD_COLUMN_WORDS, BOARD_COLUMNS, type BoardColumn } from '@ratchet-ui/shared'
  import { isFiltering, NOT_MAPPED, type TaskFilter } from './filter.ts'

  /**
   * The filter bar of the board and the list (WRK-3, UX §5.3): state, area, requirement, words, and only the
   * work that is not going well. Says how many tasks it shows.
   */
  let {
    filter,
    requirements,
    areas,
    shown,
    total,
    onchange,
  }: {
    filter: TaskFilter
    requirements: readonly { id: string; label: string }[]
    areas: readonly string[]
    shown: number
    total: number
    onchange: (next: TaskFilter) => void
  } = $props()

  const set = (patch: Partial<TaskFilter>) => onchange({ ...filter, ...patch })
  const cut = (text: string) => (text.length > 48 ? `${text.slice(0, 47)}…` : text)
</script>

<div class="filters" role="search" aria-label="Filter the tasks" data-testid="work-filters">
  <input
    type="search"
    placeholder="Find a task"
    aria-label="Words in any field: id, title, state, last try, requirement, area"
    value={filter.text}
    oninput={(e) => set({ text: (e.currentTarget as HTMLInputElement).value })}
    data-testid="filter-text"
  />
  <select
    aria-label="State"
    value={filter.column ?? ''}
    onchange={(e) => set({ column: ((e.currentTarget as HTMLSelectElement).value || null) as BoardColumn | null })}
    data-testid="filter-state"
  >
    <option value="">Any state</option>
    {#each BOARD_COLUMNS as column (column)}<option value={column}>{BOARD_COLUMN_WORDS[column]}</option>{/each}
  </select>
  {#if requirements.length > 0}
    <select
      aria-label="Requirement"
      value={filter.requirement ?? ''}
      onchange={(e) => set({ requirement: (e.currentTarget as HTMLSelectElement).value || null })}
      data-testid="filter-requirement"
    >
      <option value="">Any requirement</option>
      {#each requirements as r (r.id)}<option value={r.id}>{r.id} · {cut(r.label)}</option>{/each}
      <option value={NOT_MAPPED}>Not mapped</option>
    </select>
  {/if}
  {#if areas.length > 0}
    <select
      aria-label="Area"
      value={filter.area ?? ''}
      onchange={(e) => set({ area: (e.currentTarget as HTMLSelectElement).value || null })}
      data-testid="filter-area"
    >
      <option value="">Any area</option>
      {#each areas as area (area)}<option value={area}>{area}</option>{/each}
    </select>
  {/if}
  <label class="check">
    <input
      type="checkbox"
      checked={filter.struggling}
      onchange={(e) => set({ struggling: (e.currentTarget as HTMLInputElement).checked })}
      data-testid="filter-struggling"
    />
    Repeated attempts
  </label>
  {#if isFiltering(filter)}
    <span class="count" role="status" data-testid="filter-count">{shown} of {total} tasks</span>
    <button
      type="button"
      class="link"
      onclick={() => onchange({ text: '', column: null, requirement: null, area: null, struggling: false })}
      data-testid="filter-clear">Clear</button
    >
  {/if}
</div>

<style>
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    align-items: center;
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  /* Wide enough for its whole hint and the search field's clear button; it may only shrink to the bar's width. */
  input[type='search'] {
    min-width: 0;
    width: 24ch;
    min-height: var(--control-h);
    flex: 0 1 auto;
  }
  input,
  select {
    font: inherit;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    min-height: var(--control-h);
    padding: 2px 6px;
    max-width: 100%;
  }
  select {
    max-width: min(32ch, 100%);
  }
  .check {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  .count {
    color: var(--text-dim);
  }
  .link {
    font: inherit;
    background: none;
    border: 0;
    padding: 0;
    color: var(--link, var(--text));
    text-decoration: underline;
    cursor: pointer;
  }
</style>
