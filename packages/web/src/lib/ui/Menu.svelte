<script lang="ts">
  import { tick } from 'svelte'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons.ts'
  import type { MenuItem } from './types.ts'

  /**
   * A menu button (ARIA menu pattern): Enter, Space or Arrow Down opens it on the first item, Arrow Up on
   * the last; arrows, Home, End and a typed letter move; Escape closes and returns focus to the button.
   */
  let {
    label,
    items,
    icon,
    showLabel = true,
    align = 'start',
    testid,
  }: {
    /** The button's words (or its accessible name when `showLabel` is false). */
    label: string
    items: MenuItem[]
    icon?: IconName | undefined
    showLabel?: boolean | undefined
    align?: 'start' | 'end' | undefined
    testid?: string | undefined
  } = $props()

  const uid = $props.id()
  let open = $state(false)
  let trigger: HTMLButtonElement | undefined = $state()
  let list: HTMLDivElement | undefined = $state()

  function entries(): HTMLElement[] {
    return list ? [...list.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')] : []
  }

  function focusAt(index: number): void {
    const all = entries()
    if (all.length === 0) return
    all[(index + all.length) % all.length]?.focus()
  }

  async function show(at: 'first' | 'last'): Promise<void> {
    open = true
    await tick()
    focusAt(at === 'first' ? 0 : -1)
  }

  function hide(returnFocus = true): void {
    open = false
    if (returnFocus) trigger?.focus()
  }

  function ontriggerkey(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      void show('first')
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      void show('last')
    }
  }

  function onlistkey(event: KeyboardEvent): void {
    const all = entries()
    const index = all.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') focusAt(index + 1)
    else if (event.key === 'ArrowUp') focusAt(index - 1)
    else if (event.key === 'Home') focusAt(0)
    else if (event.key === 'End') focusAt(-1)
    else if (event.key === 'Escape') hide()
    else if (event.key === 'Tab') {
      hide(false)
      return
    } else if (event.key.length === 1 && /\S/.test(event.key)) {
      const letter = event.key.toLowerCase()
      const order = [...all.slice(index + 1), ...all.slice(0, index + 1)]
      order.find((el) => el.textContent?.trim().toLowerCase().startsWith(letter))?.focus()
    } else return
    event.preventDefault()
  }

  function choose(item: MenuItem): void {
    if (item.disabled) return
    hide()
    item.onselect?.()
  }

  // A press outside the menu closes it.
  $effect(() => {
    if (!open) return
    const onpointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (!list?.contains(target) && !trigger?.contains(target)) hide(false)
    }
    document.addEventListener('pointerdown', onpointer)
    return () => document.removeEventListener('pointerdown', onpointer)
  })
</script>

<span class="menu">
  <button
    bind:this={trigger}
    type="button"
    class="trigger"
    class:icon-only={!showLabel}
    id={`${uid}-button`}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-controls={`${uid}-menu`}
    aria-label={showLabel ? undefined : label}
    data-testid={testid}
    onclick={() => (open ? hide() : void show('first'))}
    onkeydown={ontriggerkey}
  >
    {#if icon}<Icon name={icon} />{/if}
    {#if showLabel}<span class="label">{label}</span><Icon name="chevronDown" size={14} />{/if}
  </button>
  {#if open}
    <div
      bind:this={list}
      class="list {align}"
      role="menu"
      id={`${uid}-menu`}
      aria-labelledby={`${uid}-button`}
      tabindex="-1"
      onkeydown={onlistkey}
    >
      {#each items as item (item.id)}
        {#if item.href && !item.disabled}
          <a
            role="menuitem"
            tabindex="-1"
            class="item"
            class:danger={item.danger}
            href={item.href}
            data-testid={testid ? `${testid}-${item.id}` : undefined}
            onclick={() => hide(false)}
          >
            <span>{item.label}</span>{#if item.hint}<span class="hint">{item.hint}</span>{/if}
          </a>
        {:else}
          <button
            type="button"
            role="menuitem"
            tabindex="-1"
            class="item"
            class:danger={item.danger}
            aria-disabled={item.disabled || undefined}
            data-testid={testid ? `${testid}-${item.id}` : undefined}
            onclick={() => choose(item)}
          >
            <span>{item.label}</span>{#if item.hint}<span class="hint">{item.hint}</span>{/if}
          </button>
        {/if}
      {/each}
    </div>
  {/if}
</span>

<style>
  .menu {
    position: relative;
    display: inline-flex;
  }
  .trigger {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    height: var(--control-h);
    max-width: 100%;
    padding: 0 var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-weight: var(--fw-strong);
    cursor: pointer;
  }
  .trigger:hover,
  .trigger[aria-expanded='true'] {
    background: var(--surface-2);
  }
  .trigger.icon-only {
    width: var(--control-h);
    justify-content: center;
    color: var(--text-dim);
  }
  .label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .list {
    position: absolute;
    top: calc(100% + 4px);
    z-index: 40;
    min-width: 200px;
    max-width: min(360px, calc(100vw - 16px));
    max-height: 60vh;
    overflow: auto;
    padding: var(--sp-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .list.start {
    left: 0;
  }
  .list.end {
    right: 0;
  }
  .item {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-3);
    width: 100%;
    padding: 6px var(--sp-2);
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
  }
  .item:hover,
  .item:focus {
    background: var(--surface-2);
    outline: none;
    text-decoration: none;
  }
  .item:focus-visible {
    box-shadow: inset 0 0 0 2px var(--focus);
  }
  .item.danger {
    color: var(--bad);
  }
  .item[aria-disabled='true'] {
    color: var(--text-faint);
    cursor: default;
  }
  .hint {
    color: var(--text-faint);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
</style>
