<script lang="ts">
  import {
    NOBODY_TOLD_WORDS,
    NOTIFY_EVENT_WORDS,
    NOTIFY_SET_WORDS,
    type RatchetLine,
    type Telling,
    withRatchetLine,
  } from '@ratchet-ui/shared'
  import CodeBlock from '../../lib/ui/CodeBlock.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'

  /**
   * Whether anybody is told when the run stops (RS-3, S10): a plain warning when no notification command
   * is set, with the command that sets one to copy; when one is set, that it is (never its text: it may
   * hold a secret) and when the last notification went out. The command is shown, not run (round RS: show,
   * do not act).
   */
  let {
    configured,
    told,
    ratchetLine = null,
  }: {
    /** From the configuration Settings read: whether `notify.cmd` is set. */
    configured: boolean
    /** The live run state's telling facts; null before they are read or where the server has none. */
    told: Telling | null
    /** The project's own Ratchet line, which the command to copy starts with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
  } = $props()

  const setOne = $derived(withRatchetLine(`ratchet config set notify.cmd '"<your command>"'`, ratchetLine))

  const STATE_WORDS: Record<string, string> = {
    fail: 'the command failed',
    undetermined: 'whether the command worked is not known',
  }
</script>

<div class="notify" data-testid="notify-status" data-configured={configured}>
  {#if configured}
    <p data-testid="notify-set">{NOTIFY_SET_WORDS}</p>
    {#if told !== null}
      <p class="dim" data-testid="notify-last">
        {#if told.last === null}
          No notification has gone out in the journal this server holds.
        {:else}
          The last went out <RelativeTime at={told.last.at} />: {NOTIFY_EVENT_WORDS[told.last.event] ?? 'a notification'}{STATE_WORDS[told.last.state]
            ? `; ${STATE_WORDS[told.last.state]}`
            : ''}.
        {/if}
      </p>
    {/if}
  {:else}
    <p class="warn" data-testid="notify-none">{NOBODY_TOLD_WORDS}</p>
    <p class="dim">
      To be told, set a notification command. Ratchet runs it in the project’s folder with
      <code>RATCHET_EVENT</code> and <code>RATCHET_MESSAGE</code> in its environment:
    </p>
    <CodeBlock code={setOne} label="command that sets a notification" wrap testid="notify-command" />
  {/if}
</div>

<style>
  .notify {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
    min-width: 0;
  }
  p {
    margin: 0;
    max-width: 72ch;
  }
  .warn {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  .warn::before {
    content: '⚠ ';
  }
  .dim {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  code {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
</style>
