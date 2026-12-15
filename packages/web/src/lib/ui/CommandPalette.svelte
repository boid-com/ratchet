<script lang="ts">
  import { tick } from 'svelte'
  import Kbd from './Kbd.svelte'
  import { type PaletteItem, rankItems } from './palette.ts'

  /**
   * The command palette (UX §8): a modal search over screens, projects, tasks, runs and actions. A combobox
   * with a list box: arrows (or Ctrl N / Ctrl P) move, Enter chooses, Escape closes, the pointer works too.
   * Focus returns to where it was when the palette closes.
   */
  let {
    open = $bindable(false),
    items,
    onchoose,
    placeholder = 'Go to a screen, project, task or run…',
  }: {
    open: boolean
    items: readonly PaletteItem[]
    onchoose: (item: PaletteItem) => void
    placeholder?: string | undefined
  } = $props()

  const uid = $props.id()
  let dialog: HTMLDialogElement | undefined = $state()
  let input: HTMLInputElement | undefined = $state()
  let list: HTMLUListElement | undefined = $state()
  let query = $state('')
  let active = $state(0)
  let opener: HTMLElement | null = null

  const results = $derived(rankItems(items, query))
  const optionId = (index: number) => `${uid}-option-${index}`

  $effect(() => {
    if (!dialog) return
    if (open && !dialog.open) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      query = ''
      active = 0
      dialog.showModal()
      void tick().then(() => input?.focus())
    } else if (!open && dialog.open) {
      dialog.close()
    }
  })

  // A new query starts at the best result.
  $effect(() => {
    void query
    active = 0
  })

  /** Close the modal first: while it is open everything outside it is inert and cannot take focus. */
  function close(): void {
    dialog?.close()
    open = false
    opener?.focus()
  }

  function choose(item: PaletteItem | undefined): void {
    if (!item) return
    dialog?.close()
    open = false
    onchoose(item)
  }

  async function move(to: number): Promise<void> {
    if (results.length === 0) return
    active = (to + results.length) % results.length
    await tick()
    list?.querySelector(`#${CSS.escape(optionId(active))}`)?.scrollIntoView({ block: 'nearest' })
  }

  function onkeydown(event: KeyboardEvent): void {
    const next = event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')
    const previous = event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')
    if (next || previous) {
      event.preventDefault()
      void move(active + (next ? 1 : -1))
    } else if (event.key === 'Home' && event.ctrlKey) {
      event.preventDefault()
      void move(0)
    } else if (event.key === 'End' && event.ctrlKey) {
      event.preventDefault()
      void move(results.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      choose(results[active])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  }

  /** Whether an item starts a new group in the list (its heading is shown above it). */
  const startsGroup = (index: number) => index === 0 || results[index - 1]?.group !== results[index]?.group
</script>

<dialog
  bind:this={dialog}
  class="palette"
  aria-label="Go to"
  data-testid="command-palette"
  oncancel={(event) => {
    event.preventDefault()
    close()
  }}
  onclick={(event) => {
    if (event.target === dialog) close()
  }}
>
  {#if open}
    <div class="box">
      <input
        bind:this={input}
        bind:value={query}
        class="query"
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls="{uid}-list"
        aria-autocomplete="list"
        aria-activedescendant={results.length > 0 ? optionId(active) : undefined}
        aria-label="Go to"
        autocomplete="off"
        spellcheck="false"
        {placeholder}
        {onkeydown}
        data-testid="command-palette-input"
      />
      <ul bind:this={list} id="{uid}-list" class="results" role="listbox" aria-label="Results">
        {#each results as item, index (item.id)}
          {#if startsGroup(index)}
            <li class="group" role="presentation" aria-hidden="true">{item.group}</li>
          {/if}
          <li
            id={optionId(index)}
            class="option"
            class:active={index === active}
            role="option"
            aria-selected={index === active}
            data-testid="command-palette-option"
            data-group={item.group}
            onpointermove={() => {
              if (active !== index) active = index
            }}
            onclick={() => choose(item)}
            onkeydown={() => {}}
          >
            <span class="text">
              <span class="label"><span class="sr-only">{item.group}:{' '}</span>{item.label}</span>
              {#if item.detail}<span class="detail">{item.detail}</span>{/if}
            </span>
            {#if item.keys}<span class="keys" aria-hidden="true"><Kbd keys={[...item.keys]} /></span>{/if}
          </li>
        {:else}
          <li class="empty" role="presentation">Nothing matches “{query}”.</li>
        {/each}
      </ul>
      <p class="help" aria-hidden="true">
        <Kbd keys={['↑', '↓']} /> move <Kbd keys={['Enter']} /> open <Kbd keys={['Esc']} /> close
      </p>
    </div>
  {/if}
</dialog>

<style>
  .palette {
    width: min(40rem, calc(100vw - 2 * var(--sp-4)));
    max-height: min(32rem, calc(100vh - 20vh));
    margin: 12vh auto auto;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
    overflow: hidden;
  }
  .palette::backdrop {
    background: var(--scrim);
  }
  .box {
    display: flex;
    flex-direction: column;
    max-height: inherit;
  }
  .query {
    flex: none;
    width: 100%;
    padding: var(--sp-3) var(--sp-4);
    border: 0;
    border-bottom: 1px solid var(--border);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--fs-16);
    outline: none;
  }
  .results {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    margin: 0;
    padding: var(--sp-1) 0;
    list-style: none;
  }
  .group {
    padding: var(--sp-2) var(--sp-4) 2px;
    color: var(--text-faint);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
  }
  .option {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 6px var(--sp-4);
    cursor: pointer;
    border-left: 2px solid transparent;
  }
  .option.active {
    background: var(--surface-2);
    border-left-color: var(--accent);
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .label,
  .detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .keys {
    flex: none;
    color: var(--text-dim);
  }
  .empty {
    padding: var(--sp-4);
    color: var(--text-dim);
  }
  .help {
    flex: none;
    margin: 0;
    padding: var(--sp-2) var(--sp-4);
    border-top: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--fs-12);
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
  }
  @media (max-width: 699px) {
    .palette {
      margin-top: var(--sp-2);
      max-height: calc(100vh - 2 * var(--sp-2));
    }
    .help,
    .keys {
      display: none;
    }
  }
</style>
