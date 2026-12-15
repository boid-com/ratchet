<script lang="ts">
  import type { Snippet } from 'svelte'
  import { focusables, trapTab } from './focus.ts'
  import IconButton from './IconButton.svelte'

  /**
   * A modal dialog on the native `<dialog>` element: focus moves in and is kept in, Escape and the close
   * button close it, and focus returns to what had it before.
   */
  let {
    open = $bindable(false),
    title,
    description,
    size = 'md',
    dismissible = true,
    initialFocus,
    onclose,
    testid,
    children,
    footer,
  }: {
    open: boolean
    title: string
    /** One sentence under the title. */
    description?: string | undefined
    size?: 'sm' | 'md' | 'lg' | undefined
    /** Whether Escape, the close button and a click outside close it. */
    dismissible?: boolean | undefined
    /** A selector inside the dialog for the element that gets focus first. */
    initialFocus?: string | undefined
    onclose?: (() => void) | undefined
    testid?: string | undefined
    children: Snippet
    footer?: Snippet | undefined
  } = $props()

  const uid = $props.id()
  let dialog: HTMLDialogElement | undefined = $state()
  let opener: HTMLElement | null = null

  $effect(() => {
    if (!dialog) return
    if (open && !dialog.open) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
      const target =
        (initialFocus ? dialog.querySelector<HTMLElement>(initialFocus) : null) ??
        focusables(dialog.querySelector('.body') ?? dialog)[0] ??
        focusables(dialog)[0]
      target?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  })

  function finish(): void {
    if (open) open = false
    onclose?.()
    opener?.focus()
    opener = null
  }

  function requestClose(): void {
    if (dismissible) open = false
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      requestClose()
      return
    }
    if (dialog) trapTab(event, dialog)
  }

  function onclick(event: MouseEvent): void {
    // A click on the backdrop lands on the dialog element itself.
    if (event.target === dialog) requestClose()
  }
</script>

<dialog
  bind:this={dialog}
  class="dialog {size}"
  aria-labelledby={`${uid}-title`}
  aria-describedby={description ? `${uid}-desc` : undefined}
  data-testid={testid}
  onclose={finish}
  oncancel={(event) => {
    event.preventDefault()
    requestClose()
  }}
  {onkeydown}
  {onclick}
>
  {#if open}
    <div class="frame">
      <header>
        <h2 id={`${uid}-title`}>{title}</h2>
        {#if dismissible}<IconButton icon="close" label="Close" tooltip={false} onclick={requestClose} />{/if}
      </header>
      {#if description}<p class="description" id={`${uid}-desc`}>{description}</p>{/if}
      <div class="body">{@render children()}</div>
      {#if footer}<footer>{@render footer()}</footer>{/if}
    </div>
  {/if}
</dialog>

<style>
  .dialog {
    width: min(520px, calc(100vw - 2 * var(--sp-4)));
    max-height: calc(100dvh - 2 * var(--sp-8));
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
  }
  .dialog.sm {
    width: min(420px, calc(100vw - 2 * var(--sp-4)));
  }
  .dialog.lg {
    width: min(760px, calc(100vw - 2 * var(--sp-4)));
  }
  .dialog[open] {
    animation: enter var(--dur) var(--ease);
  }
  .dialog::backdrop {
    background: var(--scrim);
  }
  .frame {
    display: flex;
    flex-direction: column;
    max-height: inherit;
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-2) 0 var(--sp-4);
  }
  h2 {
    flex: 1;
    font-size: var(--fs-16);
  }
  .description {
    padding: var(--sp-1) var(--sp-4) 0;
    color: var(--text-dim);
  }
  .body {
    padding: var(--sp-3) var(--sp-4) var(--sp-4);
    overflow: auto;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    border-top: 1px solid var(--border);
  }
  @keyframes enter {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
  }
</style>
