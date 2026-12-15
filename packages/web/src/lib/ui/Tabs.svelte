<script lang="ts">
  import type { Snippet } from 'svelte'
  import Badge from './Badge.svelte'
  import type { Tab } from './types.ts'

  /**
   * Tabs with the ARIA tabs pattern: arrow keys, Home and End move between tabs and select them; one tab
   * is in the tab order. `panel` renders the selected tab's content.
   */
  let {
    tabs,
    selected = $bindable(),
    label,
    onchange,
    testid,
    panel,
  }: {
    tabs: Tab[]
    selected: string
    /** Names the set of tabs for assistive technology. */
    label: string
    onchange?: ((id: string) => void) | undefined
    testid?: string | undefined
    panel: Snippet<[string]>
  } = $props()

  const uid = $props.id()

  function select(id: string, focus = false): void {
    if (id !== selected) {
      selected = id
      onchange?.(id)
    }
    if (focus) document.getElementById(`${uid}-tab-${id}`)?.focus()
  }

  function onkeydown(event: KeyboardEvent): void {
    const index = tabs.findIndex((tab) => tab.id === selected)
    let next = -1
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    if (next < 0) return
    event.preventDefault()
    const tab = tabs[next]
    if (tab) select(tab.id, true)
  }
</script>

<div class="tabs" data-testid={testid}>
  <div class="list" role="tablist" aria-label={label} tabindex="-1" {onkeydown}>
    {#each tabs as tab (tab.id)}
      <button
        type="button"
        role="tab"
        id={`${uid}-tab-${tab.id}`}
        aria-selected={selected === tab.id}
        aria-controls={`${uid}-panel`}
        tabindex={selected === tab.id ? 0 : -1}
        data-testid={testid ? `${testid}-${tab.id}` : undefined}
        onclick={() => select(tab.id)}
      >
        {tab.label}
        {#if tab.count !== undefined}<Badge>{tab.count}</Badge>{/if}
      </button>
    {/each}
  </div>
  <div class="panel" role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${selected}`}>
    {@render panel(selected)}
  </div>
</div>

<style>
  .list {
    display: flex;
    gap: var(--sp-1);
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    scrollbar-width: none;
  }
  button {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    height: 36px;
    padding: 0 var(--sp-3);
    border: 0;
    background: none;
    color: var(--text-dim);
    font: inherit;
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
    white-space: nowrap;
    cursor: pointer;
  }
  button:hover {
    color: var(--text);
  }
  button[aria-selected='true'] {
    color: var(--text);
  }
  button[aria-selected='true']::after {
    content: '';
    position: absolute;
    left: var(--sp-2);
    right: var(--sp-2);
    bottom: -1px;
    height: 2px;
    border-radius: 2px;
    background: var(--accent);
  }
  button:focus-visible {
    outline-offset: -2px;
  }
  .panel {
    padding-top: var(--sp-3);
  }
</style>
