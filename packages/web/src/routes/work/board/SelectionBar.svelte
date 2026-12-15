<script lang="ts">
  import type { Command, TaskSummary } from '@ratchet-ui/shared'
  import { commandStatus, commands } from '../../../lib/live/commands.svelte.ts'
  import Button from '../../../lib/ui/Button.svelte'
  import ConfirmDialog from '../../../lib/ui/ConfirmDialog.svelte'
  import { applicable, dependentsOf, falloutWords, MULTI_ACTIONS, withdrawFallout } from '../board.ts'
  import type { Catalogue } from '../catalogue.svelte.ts'

  /**
   * Several tasks at once (WRK-6, F26): withdraw or hold the selected tasks after one confirmation that
   * lists exactly which tasks it applies to, which it skips and why, and who else is affected. One command
   * per task, issued in order.
   */
  let {
    project,
    selected,
    tasks,
    catalogue,
    onclear,
  }: {
    project: string
    selected: readonly TaskSummary[]
    tasks: readonly TaskSummary[]
    catalogue: Catalogue | null
    onclear: () => void
  } = $props()

  type Multi = (typeof MULTI_ACTIONS)[number]
  const VERB: Record<Multi, { button: string; title: string; done: string }> = {
    'task.withdraw': { button: 'Withdraw', title: 'Withdraw these tasks?', done: 'withdrawn' },
    'task.hold': { button: 'Hold', title: 'Hold these tasks?', done: 'held' },
  }

  let action = $state<Multi | null>(null)
  let reason = $state('')
  let busy = $state(false)
  /** One line per task of the last confirmation: its command, followed live, or why it was not issued. */
  let results = $state<{ taskId: string; commandId: string | null; refused: string | null }[]>([])
  const lines = $derived(
    results.map((r) => {
      const command = r.commandId ? commands.get(r.commandId) : undefined
      const status = command ? commandStatus(command) : null
      return {
        taskId: r.taskId,
        text: r.refused ?? status?.text ?? 'sent',
        bad: r.refused !== null || status?.tone === 'bad',
        done: command?.state === 'done',
      }
    }),
  )
  // Once every command is done, the lines go away by themselves; a problem stays until dismissed.
  $effect(() => {
    if (lines.length === 0 || !lines.every((l) => l.done && !l.bad)) return
    const timer = setTimeout(() => (results = []), 4000)
    return () => clearTimeout(timer)
  })

  const offered = $derived(MULTI_ACTIONS.filter((name) => catalogue?.available(name)))
  const targets = $derived(action ? applicable(action, selected) : [])
  const targetIds = $derived(new Set(targets))
  const titles = $derived(new Map(selected.map((t) => [t.id, t.title])))
  const skipped = $derived(action ? selected.filter((t) => !targetIds.has(t.id)) : [])
  const affected = $derived(dependentsOf(targetIds, tasks))
  const consequence = $derived(
    action === null
      ? ''
      : action === 'task.withdraw'
        ? `${targets.join(', ')} will not run.${falloutWords(withdrawFallout(targets, tasks), targets.length === 1 ? 'it' : 'them')} Nothing that is running is stopped.`
        : `${targets.join(', ')} will not start until released.${affected.length ? ` ${affected.join(', ')} ${affected.length === 1 ? 'needs one of them and waits' : 'need them and wait'}.` : ''} Nothing that is running is stopped.`,
  )

  async function run(): Promise<void> {
    if (!action) return
    busy = true
    results = []
    for (const taskId of targets) {
      try {
        const params = action === 'task.hold' ? { taskId, reason: reason.trim() } : { taskId }
        const command: Command = await commands.issue(project, action, params)
        results.push({ taskId, commandId: command.id, refused: null })
      } catch (error) {
        results.push({ taskId, commandId: null, refused: error instanceof Error ? error.message : String(error) })
      }
    }
    busy = false
    action = null
    if (results.every((r) => r.refused === null)) onclear()
  }
</script>

{#if selected.length > 0}
  <div class="bar" role="region" aria-label="Selected tasks" data-testid="selection-bar">
    <span><strong>{selected.length}</strong> {selected.length === 1 ? 'task' : 'tasks'} selected</span>
    {#each offered as name (name)}
      <Button size="sm" variant={name === 'task.withdraw' ? 'danger' : 'default'} onclick={() => (action = name)} data-testid="multi-{name}">
        {VERB[name].button}…
      </Button>
    {/each}
    {#if offered.length === 0 && catalogue?.status === 'ready'}
      <span class="dim">Nothing can be changed from here for these tasks.</span>
    {/if}
    <Button size="sm" variant="quiet" onclick={onclear}>Clear</Button>
  </div>
{/if}
{#if lines.length > 0}
  <div class="results" role="status" data-testid="multi-results">
    <ul>
      {#each lines as line (line.taskId)}<li class:bad={line.bad}>{line.taskId}: {line.text}</li>{/each}
    </ul>
    {#if lines.some((l) => l.bad)}<Button size="sm" variant="quiet" onclick={() => (results = [])}>Dismiss</Button>{/if}
  </div>
{/if}

<ConfirmDialog
  open={action !== null}
  title={action ? VERB[action].title : ''}
  {consequence}
  confirmLabel={action ? `${VERB[action].button} ${targets.length} ${targets.length === 1 ? 'task' : 'tasks'}` : ''}
  danger={action === 'task.withdraw'}
  {busy}
  confirmDisabled={targets.length === 0 || (action === 'task.hold' && reason.trim() === '')}
  onconfirm={run}
  oncancel={() => (action = null)}
  testid="multi-confirm"
>
  <ul class="list" data-testid="multi-targets">
    {#each targets as id (id)}<li>{id} · {titles.get(id)}</li>{/each}
  </ul>
  {#if skipped.length > 0}
    <p class="dim" data-testid="multi-skipped">
      Not included: {skipped.map((t) => `${t.id} (${t.status === 'running' ? 'running now' : t.status})`).join(', ')}.
    </p>
  {/if}
  {#if action === 'task.hold'}
    <label class="reason">
      Why (Ratchet records it with the hold)
      <input bind:value={reason} maxlength="500" data-testid="multi-reason" />
    </label>
  {/if}
</ConfirmDialog>

<style>
  .bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2) var(--sp-3);
    margin: 0 var(--sp-4);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--surface-2);
    font-size: var(--fs-13);
  }
  .dim {
    color: var(--text-dim);
  }
  .results {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    margin: var(--sp-2) var(--sp-4) 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .results ul {
    margin: 0;
    padding-left: var(--sp-4);
  }
  .results .bad {
    color: var(--bad);
  }
  .list {
    margin: var(--sp-2) 0;
    padding-left: var(--sp-4);
  }
  .reason {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: var(--fs-13);
  }
  input {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 6px 8px;
  }
  p {
    margin: 0;
  }
</style>
