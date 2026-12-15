<script lang="ts">
  import type { Snippet } from 'svelte'
  import Button from './Button.svelte'
  import Dialog from './Dialog.svelte'

  /**
   * Asks before an action, stating its consequence in a sentence (UX §4, §6): "This stops 2 running
   * agents now: …". The danger variant starts with focus on Cancel, so Enter alone never destroys work.
   */
  let {
    open = $bindable(false),
    title,
    consequence,
    confirmLabel,
    cancelLabel = 'Cancel',
    danger = false,
    busy = false,
    confirmDisabled = false,
    onconfirm,
    oncancel,
    testid = 'confirm-dialog',
    children,
  }: {
    open: boolean
    title: string
    /** What will happen, in a sentence, including what will be lost. */
    consequence: string
    confirmLabel: string
    cancelLabel?: string | undefined
    danger?: boolean | undefined
    busy?: boolean | undefined
    /** For confirmations that need input first (a required reason). */
    confirmDisabled?: boolean | undefined
    onconfirm: () => void
    oncancel?: (() => void) | undefined
    testid?: string | undefined
    /** Extra fields, such as a reason. */
    children?: Snippet | undefined
  } = $props()

  let confirmed = false

  function cancel(): void {
    open = false
  }

  function confirm(): void {
    confirmed = true
    onconfirm()
  }

  function closed(): void {
    if (!confirmed) oncancel?.()
    confirmed = false
  }
</script>

<Dialog
  bind:open
  {title}
  size="sm"
  dismissible={!busy}
  initialFocus={danger ? '[data-role="cancel"]' : '[data-role="confirm"]'}
  onclose={closed}
  {testid}
>
  <p class="consequence" data-testid="confirm-consequence">{consequence}</p>
  {#if children}<div class="extra">{@render children()}</div>{/if}
  {#snippet footer()}
    <Button variant="quiet" onclick={cancel} disabled={busy} data-role="cancel">{cancelLabel}</Button>
    <Button
      variant={danger ? 'danger' : 'primary'}
      onclick={confirm}
      {busy}
      disabled={confirmDisabled}
      data-role="confirm"
      data-testid="confirm-button">{confirmLabel}</Button
    >
  {/snippet}
</Dialog>

<style>
  .consequence {
    font-size: var(--fs-14);
  }
  .extra {
    margin-top: var(--sp-3);
  }
</style>
