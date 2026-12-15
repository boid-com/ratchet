<script lang="ts">
  import type { Command } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatAbsolute, formatWhen, timeOf } from '../../lib/format/time.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import { cancelCommand, commandStatus } from '../../lib/live/commands.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'

  /**
   * ACT-3: this server's command queue, live: every command with its state, place in line, result and
   * errors in words. The queue lives in the server's database, so it is the same after a reload.
   */
  let { projectId, list, actions }: { projectId: string; list: Command[]; actions: ActionsState } = $props()

  function when(ts: string | null): string {
    const ms = timeOf(ts)
    return ms === null ? '' : formatWhen(ms, clock.present)
  }
  function full(ts: string | null): string {
    const ms = timeOf(ts)
    return ms === null ? '' : formatAbsolute(ms)
  }
  function targets(command: Command): string {
    return command.targets
      .filter((t) => t.id !== null)
      .map((t) => `${t.kind} ${t.id}`)
      .join(', ')
  }
</script>

{#if list.length === 0}
  <EmptyState title="No commands yet" compact>
    <p>Commands this interface sends to Ratchet are kept here with their result, also after a reload or a restart of the server.</p>
  </EmptyState>
{:else}
  <ul class="rows" data-testid="commands-log">
    {#each list as command (command.id)}
      {@const status = commandStatus(command)}
      <li data-testid={`log-${command.id}`} data-state={command.state}>
        <time datetime={command.createdAt} title={full(command.createdAt)}>{when(command.createdAt)}</time>
        <div class="what">
          <span class="action">{actions.catalogue[command.action]?.label ?? command.action}</span>
          {#if targets(command) !== ''}<span class="targets">{targets(command)}</span>{/if}
          <code class="argv" title="What runs: ratchet followed by these arguments">ratchet {command.argv.join(' ')}</code>
        </div>
        <div class="state">
          <span class="status" data-tone={status.tone}>{status.text}</span>
          <span class="by">by {command.actor}{command.via === 'console' ? ', through the console' : ''}</span>
          {#if command.state === 'queued' || command.state === 'waiting-lock'}
            <Button size="sm" variant="quiet" onclick={() => cancelCommand(projectId, command.id)}>Cancel</Button>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: grid;
    grid-template-columns: 4rem 1fr minmax(12rem, 18rem);
    gap: var(--sp-3);
    align-items: start;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  time {
    color: var(--text-faint);
  }
  .what,
  .state {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .action {
    font-weight: var(--fw-strong);
  }
  .targets,
  .by {
    color: var(--text-dim);
  }
  .argv {
    color: var(--text-faint);
    font-size: var(--fs-12);
    overflow-wrap: anywhere;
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
  .state :global(button) {
    align-self: flex-start;
  }
  @media (max-width: 899px) {
    li {
      grid-template-columns: 4rem 1fr;
    }
    .state {
      grid-column: 2;
    }
  }
</style>
