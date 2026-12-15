<script lang="ts">
  import ConfirmDialog from '../../src/lib/ui/ConfirmDialog.svelte'
  import Dialog from '../../src/lib/ui/Dialog.svelte'

  /** Opens a dialog from a real button so focus return can be tested. */
  let {
    kind = 'dialog',
    danger = false,
    onconfirm = () => {},
    oncancel = () => {},
  }: {
    kind?: 'dialog' | 'confirm'
    danger?: boolean
    onconfirm?: () => void
    oncancel?: () => void
  } = $props()

  let open = $state(false)
</script>

<button type="button" data-testid="opener" onclick={() => (open = true)}>Open</button>
<span data-testid="state">{open ? 'open' : 'closed'}</span>
{#if kind === 'dialog'}
  <Dialog bind:open title="Add a project" description="Pick a repository on this machine.">
    <input data-testid="first" aria-label="Path" />
    <button type="button" data-testid="last">Add</button>
  </Dialog>
{:else}
  <ConfirmDialog
    bind:open
    title="Stop the run?"
    consequence="This stops 2 running agents now: the worker on T0072 (try 1, 14 min in) and the reviewer on T0071."
    confirmLabel="Stop the run"
    {danger}
    onconfirm={() => {
      onconfirm()
      open = false
    }}
    {oncancel}
  />
{/if}
