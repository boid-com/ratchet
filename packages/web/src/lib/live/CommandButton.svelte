<script lang="ts">
  import { type ActionName, type ActionSpec, type Command, missingCapabilityWords } from '@ratchet-ui/shared'
  import Button from '../ui/Button.svelte'
  import ConfirmDialog from '../ui/ConfirmDialog.svelte'
  import { CommandRequestError, type CommandsClient, commandStatus, commands } from './commands.svelte.ts'

  /**
   * One action as a button (WP D2.8): states its consequence before a destructive action, shows the
   * command pending in place (queued, waiting for the cycle, running) and its final result. Renders nothing
   * for an observe-only project (UX §2). An action the project's Ratchet lacks is not offered either; in its
   * place one line says why and what would make it available (ruling 41 (3)).
   */
  let {
    projectId,
    action,
    params,
    spec,
    label,
    seen,
    variant,
    size = 'md',
    client = commands,
    onresult,
    reasonParam,
    consequence,
    disabled = false,
    testid = 'command-button',
  }: {
    projectId: string
    action: ActionName
    params: Record<string, unknown>
    /** The catalogue entry (GET /actions): label, consequence, confirmation, availability. */
    spec: ActionSpec
    /** Overrides the catalogue's label ("Answer and retry"). */
    label?: string | undefined
    /** Revisions of the targets as the user sees them (NOW-3). */
    seen?: Record<string, string | number> | undefined
    variant?: 'primary' | 'default' | 'quiet' | 'danger' | undefined
    size?: 'sm' | 'md' | undefined
    client?: CommandsClient | undefined
    onresult?: ((command: Command) => void) | undefined
    /** Ask for a required reason in the confirmation and send it as this parameter (`reason` of stop, hold). */
    reasonParam?: string | undefined
    /** A consequence sentence that names what this press affects (overrides the catalogue's general one). */
    consequence?: string | undefined
    /** The parameters are not ready (the form says why): the button shows but cannot be pressed. */
    disabled?: boolean | undefined
    testid?: string | undefined
  } = $props()

  let confirming = $state(false)
  let issuing = $state(false)
  let issuedId = $state<string | null>(null)
  let refusal = $state<string | null>(null)
  let reason = $state('')

  const command = $derived(issuedId === null ? undefined : client.get(issuedId))
  const pending = $derived(command !== undefined && ['queued', 'waiting-lock', 'running'].includes(command.state))
  const status = $derived(command === undefined ? null : commandStatus(command))
  const cancellable = $derived(
    command !== undefined && (command.state === 'queued' || command.state === 'waiting-lock'),
  )
  const danger = $derived(variant === 'danger' || (variant === undefined && spec.confirm))

  let reported: string | null = null
  $effect(() => {
    if (command === undefined || pending || reported === command.id) return
    reported = command.id
    onresult?.(command)
  })

  async function issue(): Promise<void> {
    confirming = false
    issuing = true
    refusal = null
    reported = null
    try {
      const sent = reasonParam === undefined ? params : { ...params, [reasonParam]: reason.trim() }
      issuedId = (await client.issue(projectId, action, sent, seen)).id
    } catch (error) {
      refusal = `Not sent: ${error instanceof CommandRequestError ? error.message : String(error)}`
    } finally {
      issuing = false
    }
  }

  async function cancel(): Promise<void> {
    if (command === undefined) return
    try {
      await client.cancel(projectId, command.id)
    } catch (error) {
      refusal = error instanceof CommandRequestError ? error.message : String(error)
    }
  }

  function press(): void {
    if (spec.confirm || reasonParam !== undefined) confirming = true
    else void issue()
  }
</script>

{#if spec.available}
  <span class="command" data-testid={testid} data-state={command?.state ?? 'idle'}>
    <Button
      variant={variant ?? (spec.confirm ? 'danger' : 'default')}
      {size}
      busy={issuing || pending}
      {disabled}
      onclick={press}
      data-testid="{testid}-press"
      title={consequence ?? spec.consequence}>{label ?? spec.label}</Button
    >
    {#if status !== null}
      <span class="status" data-tone={status.tone} role="status" data-testid="{testid}-status">{status.text}</span>
    {/if}
    {#if cancellable}
      <Button
        variant="quiet"
        size="sm"
        onclick={cancel}
        aria-label="Cancel the waiting command: {label ?? spec.label}"
        data-testid="{testid}-cancel">Cancel</Button
      >
    {/if}
    {#if refusal !== null}
      <span class="status" data-tone="bad" role="alert" data-testid="{testid}-refusal">{refusal}</span>
    {/if}
  </span>
  <ConfirmDialog
    bind:open={confirming}
    title={label ?? spec.label}
    consequence={consequence ?? spec.consequence}
    confirmLabel={label ?? spec.label}
    {danger}
    confirmDisabled={reasonParam !== undefined && reason.trim() === ''}
    onconfirm={issue}
    testid="{testid}-confirm"
  >
    {#if reasonParam !== undefined}
      <label class="reason">
        <span>Reason (required, recorded with the action)</span>
        <input bind:value={reason} maxlength="500" data-testid="{testid}-reason" />
      </label>
    {/if}
  </ConfirmDialog>
{:else if spec.unavailableReason === 'missing-capability'}
  <!-- The capability's own name is for whoever updates the release, not part of the sentence (lane R). -->
  <span
    class="unavailable"
    data-testid="{testid}-unavailable"
    title={spec.capability === null ? undefined : `Needs the capability “${spec.capability}”`}
    >{missingCapabilityWords(label ?? spec.label)}</span
  >
{/if}

<style>
  .command {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .reason {
    display: grid;
    gap: var(--sp-1);
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .reason input {
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius, 6px);
    padding: var(--sp-2);
  }
  .status,
  .unavailable {
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .status[data-tone='ok'] {
    color: var(--ok);
  }
  .status[data-tone='run'] {
    color: var(--run);
  }
  .status[data-tone='wait'] {
    color: var(--wait);
  }
  .status[data-tone='warn'] {
    color: var(--warn);
  }
  .status[data-tone='bad'] {
    color: var(--bad);
  }
</style>
