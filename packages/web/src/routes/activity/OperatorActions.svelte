<script lang="ts">
  import type { Command } from '@ratchet-ui/shared'
  import { clock as now } from '../../lib/format/clock.svelte.ts'
  import { eventLine } from '../../lib/format/journal.ts'
  import { formatAbsolute, formatWhen, timeOf } from '../../lib/format/time.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import { commandStatus } from '../../lib/live/commands.svelte.ts'
  import type { JournalStore } from '../../lib/live/journal.svelte.ts'
  import EmptyState from '../../lib/ui/EmptyState.svelte'

  /**
   * ACT-2: every operator action from any source, with who, when, what changed and the result. Ratchet's
   * journal records what happened (by anyone); this interface adds its own commands that did not happen
   * (refused, stale, failed), which Ratchet never sees. Setting values are never shown.
   */
  let { journal, commands, actions }: { journal: JournalStore; commands: Command[]; actions: ActionsState } = $props()

  interface Row {
    key: string
    ts: string
    who: string
    what: string
    result: string
    tone: 'ok' | 'bad' | 'warn' | 'mute' | 'run' | 'wait'
  }

  const rows = $derived.by(() => {
    const out: Row[] = []
    for (const event of journal.events) {
      const line = eventLine(event)
      if (line.group !== 'operator') continue
      out.push({
        key: `j${line.seq}`,
        ts: line.ts,
        who: line.actor ?? 'not recorded by Ratchet',
        what: line.detail ? `${line.text}: ${line.detail}` : line.text,
        result: 'done (recorded by Ratchet)',
        tone: 'ok',
      })
    }
    for (const command of commands) {
      if (command.state === 'done') continue // Ratchet's journal has it.
      const status = commandStatus(command)
      out.push({
        key: `c${command.id}`,
        ts: command.createdAt,
        who: `${command.actor}${command.via === 'console' ? ' (through the console)' : ''}`,
        what: actions.catalogue[command.action]?.label ?? command.action,
        result: status.text,
        tone: status.tone,
      })
    }
    return out.sort((a, b) => b.ts.localeCompare(a.ts))
  })

  function clock(ts: string): string {
    const ms = timeOf(ts)
    return ms === null ? '' : formatWhen(ms, now.present)
  }
  function full(ts: string): string {
    const ms = timeOf(ts)
    return ms === null ? ts : formatAbsolute(ms)
  }
</script>

{#if rows.length === 0}
  <EmptyState title="No operator actions yet" compact>
    <p>Answers, notes, settings changes, pauses and every other operator action appear here, from anyone.</p>
  </EmptyState>
{:else}
  <ul class="rows" data-testid="operator-actions">
    {#each rows as row (row.key)}
      <li data-testid="operator-action">
        <time datetime={row.ts} title={full(row.ts)}>{clock(row.ts)}</time>
        <span class="who">{row.who}</span>
        <span class="what">{row.what}</span>
        <span class="result" data-tone={row.tone}>{row.result}</span>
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
    grid-template-columns: 4rem minmax(8rem, 12rem) 1fr minmax(8rem, 14rem);
    gap: var(--sp-3);
    align-items: baseline;
    padding: 6px var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  time {
    color: var(--text-faint);
  }
  .who {
    font-weight: var(--fw-strong);
    overflow-wrap: anywhere;
  }
  .what {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .result {
    color: var(--text-dim);
  }
  .result[data-tone='ok'] {
    color: var(--ok);
  }
  .result[data-tone='bad'] {
    color: var(--bad);
  }
  .result[data-tone='warn'] {
    color: var(--warn);
  }
  @media (max-width: 899px) {
    li {
      grid-template-columns: 4rem 1fr;
    }
    .what,
    .result {
      grid-column: 2;
    }
  }
</style>
