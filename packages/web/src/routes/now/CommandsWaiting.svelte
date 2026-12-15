<script lang="ts">
  import {
    type Command,
    parseActionParams,
    QUEUED_REQUEST_WORDS,
    type QueuedCommand,
    type WaitingCommand,
  } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatDuration, timeOf } from '../../lib/format/time.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import { fieldWords, textFields } from '../../lib/live/command-text.ts'
  import { CommandRequestError, cancelCommand, commandStatus, commands } from '../../lib/live/commands.svelte.ts'
  import { shellLine } from '../../lib/standing/command.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import TextArea from '../../lib/ui/TextArea.svelte'
  import { toasts } from '../../lib/ui/toast.svelte.ts'
  import { type LockHolder, lockWaitLine, lockWaitSummary } from './lock-wait.ts'

  /**
   * NOW-7: every command waiting, ours (with its place in line, cancellable and editable until it starts)
   * and other operators' (Ratchet commands from anywhere that wait for the supervisor lock), and (RS-2 S9)
   * the commands anyone queued in Ratchet's own inbox for the running cycle.
   */
  let {
    projectId,
    others,
    actions,
    lock = null,
    queued = [],
  }: {
    projectId: string
    others: WaitingCommand[]
    actions: ActionsState
    /** Who holds Ratchet's lock now: what a command typed elsewhere waits for (null: nothing holds it). */
    lock?: LockHolder | null
    /** RS-2 S9: commands queued in Ratchet's inbox and not applied yet, by anyone, oldest first. */
    queued?: readonly QueuedCommand[]
  } = $props()

  const ours = $derived(commands.pending(projectId))
  /** Queued in Ratchet's inbox by someone else: one of ours that is queued there is shown as ours. */
  const inbox = $derived(
    queued.filter(
      (request) =>
        !ours.some((command) => command.waitingFor?.kind === 'inbox' && command.waitingFor.request === request.request),
    ),
  )
  /**
   * A command of ours that waits for the lock is also in Ratchet's own waiting list (its process waits
   * there). Ratchet records only the subcommand, so each of ours that waits takes one entry of the same
   * subcommand off the list of others.
   */
  const foreign = $derived.by(() => {
    const left = [...others]
    const takeOff = (name: string | undefined) => {
      const at = left.findIndex((w) => w.command !== null && w.command === name)
      if (at >= 0) left.splice(at, 1)
    }
    for (const command of ours) {
      if (command.state !== 'waiting-lock' && command.state !== 'running') continue
      takeOff(command.argv[0])
    }
    // A command queued in the inbox whose own process still waits for its answer is in both lists: count it once.
    for (const request of inbox) takeOff(request.command)
    return left
  })
  const total = $derived(ours.length + inbox.length + foreign.length)
  /** More commands typed elsewhere than this are said in one line, with the list under it. */
  const FOLD_AFTER = 2
  const oldestSince = $derived(
    foreign
      .map((entry) => entry.since)
      .reduce<string | null>((a, b) => (a === null || (b !== null && b < a) ? b : a), null),
  )
  /** "sync, decide, review ack ×3": which Ratchet commands, in the order they were typed. */
  function namesOf(entries: WaitingCommand[]): string {
    const counts = new Map<string, number>()
    for (const entry of entries) {
      const name = entry.command ?? 'a command'
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ')
  }

  /** The text a command will send (its answer, reason or note), so what is queued can be read before it runs. */
  function queuedText(command: Command): string | null {
    for (const field of textFields(command.action)) {
      const value = command.params[field.key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
    return null
  }

  const notStarted = (command: Command) => command.state === 'queued' || command.state === 'waiting-lock'

  /** The command whose text is being edited, with the text as typed so far. */
  let editing = $state<{ id: string; draft: Record<string, string>; problem: string | null; saving: boolean } | null>(
    null,
  )

  function startEditing(command: Command): void {
    const draft: Record<string, string> = {}
    for (const field of textFields(command.action)) {
      const value = command.params[field.key]
      draft[field.key] = typeof value === 'string' ? value : ''
    }
    editing = { id: command.id, draft, problem: null, saving: false }
  }

  async function save(command: Command): Promise<void> {
    if (editing === null) return
    const parsed = parseActionParams(command.action, { ...command.params, ...editing.draft })
    if (!parsed.ok) {
      editing.problem = parsed.issues.join('; ')
      return
    }
    editing.saving = true
    try {
      await commands.edit(projectId, command.id, parsed.params)
      editing = null
      toasts.show('Changed. It runs with the new text when its turn comes.')
    } catch (error) {
      if (editing === null) return
      editing.saving = false
      editing.problem =
        error instanceof CommandRequestError && error.code === 'conflict'
          ? 'It started before the change reached it, so it runs as it was.'
          : `It could not be changed: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  function waited(since: string | null): string {
    const at = timeOf(since)
    return at === null ? 'a while' : formatDuration(clock.now - at, { seconds: true })
  }
</script>

{#if total > 0}
  <Panel title="Commands waiting" count={total} testid="commands-waiting">
    <ul class="rows">
      {#each ours as command (command.id)}
        {@const status = commandStatus(command)}
        {@const text = queuedText(command)}
        <li data-testid={`command-${command.id}`}>
          <div class="line">
            <span class="what">{actions.catalogue[command.action]?.label ?? command.action}</span>
            <span class="who">by {command.actor}</span>
          </div>
          {#if text !== null && editing?.id !== command.id}
            <p class="text" title={text} data-testid="command-text">“{text}”</p>
          {/if}
          <div class="line">
            <span class="status" data-tone={status.tone}>{status.text}</span>
            <span class="dim">· {waited(command.createdAt)}</span>
            {#if notStarted(command)}
              <!-- Once Ratchet has queued it, it runs as sent: cancelling withdraws it there. -->
              {#if textFields(command.action).length > 0 && editing?.id !== command.id && command.waitingFor?.kind !== 'inbox'}
                <Button size="sm" variant="quiet" onclick={() => startEditing(command)} data-testid="command-edit">Edit</Button>
              {/if}
              <Button size="sm" variant="quiet" onclick={() => cancelCommand(projectId, command.id)} data-testid="command-cancel">Cancel</Button>
            {/if}
          </div>
          {#if editing?.id === command.id && notStarted(command)}
            <form
              class="edit"
              data-testid="command-edit-form"
              onsubmit={(event) => {
                event.preventDefault()
                void save(command)
              }}
            >
              {#each textFields(command.action) as field (field.key)}
                <TextArea
                  label={fieldWords(field.key)}
                  bind:value={editing.draft[field.key]}
                  limit={field.max}
                  rows={3}
                  testid={`command-edit-${field.key}`}
                />
              {/each}
              {#if editing.problem}<p class="problem" role="alert" data-testid="command-edit-problem">{editing.problem}</p>{/if}
              <div class="line">
                <Button type="submit" size="sm" variant="primary" disabled={editing.saving} data-testid="command-edit-save"
                  >Save the change</Button
                >
                <Button size="sm" variant="quiet" onclick={() => (editing = null)} data-testid="command-edit-keep"
                  >Keep it as it was</Button
                >
              </div>
            </form>
          {/if}
        </li>
      {/each}
      {#each inbox as request (request.request)}
        <li data-testid={`queued-${request.request}`}>
          <div class="line">
            <code class="what">ratchet {shellLine([...request.command.split(' '), ...request.args])}</code>
            {#if request.by}<span class="who">by {request.by}</span>{/if}
          </div>
          <div class="line">
            <span class="status" data-tone="wait">{QUEUED_REQUEST_WORDS[request.state]}</span>
            <span class="dim">· {waited(request.since)}</span>
          </div>
          {#if request.reason}<p class="dim" data-testid="queued-reason">{request.reason}</p>{/if}
        </li>
      {/each}
      {#if foreign.length > FOLD_AFTER}
        <!-- One fact, not a column of them: several commands typed elsewhere all wait for the same cycle. -->
        <li data-testid="waiting-outside">
          <div class="line">
            <span class="what">{foreign.length} commands from outside this interface</span>
            <span class="who">{namesOf(foreign)}</span>
          </div>
          <p class="dim" data-testid="waiting-outside-why">{lockWaitSummary(oldestSince, lock, clock.now)}</p>
          <details>
            <summary>Each of them</summary>
            <ul class="outside">
              {#each foreign as entry (entry.pid)}
                <li data-testid={`waiting-${entry.pid}`}>
                  <code>ratchet {entry.command ?? '(a command)'}</code> · {waited(entry.since)} · process {entry.pid}
                </li>
              {/each}
            </ul>
          </details>
        </li>
      {:else}
        {#each foreign as entry (entry.pid)}
          <li data-testid={`waiting-${entry.pid}`}>
            <div class="line">
              <code class="what">ratchet {entry.command ?? '(a command)'}</code>
              <span class="who">from outside this interface</span>
            </div>
            <p class="dim" data-testid="waiting-why">{lockWaitLine(entry.since, lock, clock.now)} · process {entry.pid}</p>
          </li>
        {/each}
      {/if}
    </ul>
  </Panel>
{/if}

<style>
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    font-size: var(--fs-13);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .what {
    font-weight: var(--fw-strong);
  }
  summary {
    width: fit-content;
    color: var(--text-dim);
    cursor: pointer;
  }
  .outside {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-4);
    color: var(--text-dim);
  }
  .edit {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .problem {
    margin: 0;
    color: var(--bad);
  }
  .text {
    margin: var(--sp-1) 0 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who,
  .dim {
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
