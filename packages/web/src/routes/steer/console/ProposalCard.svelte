<script lang="ts">
  import {
    type ActionSpec,
    type ConsoleProposal,
    DIRECTIVE_WORDS,
    type DirectiveKind,
    directiveChars,
    LESSONS_IN_BRIEFS,
    SteerSnapshotSchema,
    storedDirectiveText,
  } from '@ratchet-ui/shared'
  import { api, errorWords } from '../../../lib/live/api.ts'
  import { commandStatus, commands } from '../../../lib/live/commands.svelte.ts'
  import AgentText from '../../../lib/ui/AgentText.svelte'
  import Button from '../../../lib/ui/Button.svelte'
  import DiffView from '../../../lib/ui/DiffView.svelte'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import { authorWords, sizeWords } from '../words.ts'
  import { consoleApi } from './console.svelte.ts'

  /**
   * An action the console proposed (GDN-6, UX §5.7): what will happen in words, the console's reason as its
   * own text, the exact Ratchet command on expand, and Confirm / Dismiss. Confirm makes it an ordinary
   * command (shown pending in place, then its result); Dismiss runs nothing. With no runnable catalogue
   * entry (observe-only, missing capability) there is nothing to press. An action that saves a text from a
   * file (the standing decisions, the lessons, the goal) shows that text: the command line names only a file.
   * For the decisions and the lessons, while the card waits for a decision, it shows what changes against the
   * text in force now; the whole text stays one click away.
   */
  let {
    projectId,
    sessionId,
    proposal,
    spec,
  }: { projectId: string; sessionId: string; proposal: ConsoleProposal; spec: ActionSpec | undefined } = $props()

  let busy = $state<'confirm' | 'dismiss' | null>(null)
  let problem = $state<string | null>(null)

  const command = $derived(proposal.commandId === null ? undefined : commands.get(proposal.commandId))
  const status = $derived(command === undefined ? null : commandStatus(command))
  const runnable = $derived(spec?.available === true)
  const text = $derived(typeof proposal.params.text === 'string' ? proposal.params.text : null)
  const directive = $derived<DirectiveKind | null>(
    proposal.action === 'decisions.set' ? 'decisions' : proposal.action === 'lessons.set' ? 'lessons' : null,
  )
  /** The directive in force now (its text and limit), to compare a waiting proposal with; null until read. */
  let inForce = $state<{ text: string; limit: number } | null>(null)
  /** The proposed text's size against what briefs include, as the Steer editor says it. */
  const size = $derived.by(() => {
    if (text === null || directive === null || inForce === null) return null
    const chars = directiveChars(text)
    const over = directive === 'decisions' ? chars > inForce.limit : chars > LESSONS_IN_BRIEFS
    return { words: sizeWords(directive, chars, inForce.limit), over }
  })

  $effect(() => {
    const kind = directive
    if (kind === null || proposal.state !== 'proposed') return
    let stopped = false
    api
      .get(`/api/projects/${encodeURIComponent(projectId)}/directives`, SteerSnapshotSchema)
      .then((snapshot) => {
        if (!stopped) inForce = { text: snapshot[kind].text, limit: snapshot[kind].limit }
      })
      .catch(() => {
        // Without the text in force, the card shows the whole new text alone.
      })
    return () => {
      stopped = true
    }
  })

  async function decide(what: 'confirm' | 'dismiss'): Promise<void> {
    busy = what
    problem = null
    try {
      if (what === 'confirm') commands.receive(await consoleApi.confirm(projectId, sessionId, proposal.id))
      else await consoleApi.dismiss(projectId, sessionId, proposal.id)
    } catch (error) {
      problem = errorWords(error)
    } finally {
      busy = null
    }
  }
</script>

<article class="card" data-state={proposal.state} data-testid="proposal" aria-label="Proposed action: {proposal.label}">
  <header>
    <span class="kicker">Proposed action · <RelativeTime at={proposal.at} /></span>
    <h3>{proposal.label}</h3>
  </header>
  <p class="consequence">{proposal.consequence}</p>
  <div class="reason"><AgentText text={proposal.reason} author="The console’s reason:" /></div>
  {#if text !== null && directive !== null && inForce !== null && proposal.state === 'proposed'}
    <div class="change" data-testid="proposal-diff">
      <p class="caption">What changes in the {DIRECTIVE_WORDS[directive].toLowerCase()}:</p>
      <DiffView before={inForce.text} after={storedDirectiveText(text)} beforeLabel="Now" afterLabel="After this save" />
      {#if size !== null}
        <p class="size" class:over={size.over} data-testid="proposal-size">After this save: {size.words}.</p>
      {/if}
    </div>
    <details>
      <summary>The whole text, as the console wrote it</summary>
      <div class="text" data-testid="proposal-text"><AgentText {text} author="The text it will save, as the console wrote it:" /></div>
    </details>
  {:else if text !== null}
    <div class="text" data-testid="proposal-text"><AgentText {text} author="The text it will save, as the console wrote it:" /></div>
  {/if}
  <details>
    <summary>The exact command</summary>
    <code data-testid="proposal-command">{proposal.command}</code>
  </details>

  <footer>
    {#if proposal.state === 'proposed'}
      {#if runnable}
        <Button
          variant={spec?.confirm ? 'danger' : 'primary'}
          busy={busy === 'confirm'}
          disabled={busy !== null}
          onclick={() => void decide('confirm')}
          data-testid="proposal-confirm">Confirm: {proposal.label}</Button
        >
        <Button variant="quiet" busy={busy === 'dismiss'} disabled={busy !== null} onclick={() => void decide('dismiss')} data-testid="proposal-dismiss">
          Dismiss
        </Button>
      {:else}
        <span class="note" data-testid="proposal-unavailable">
          {spec === undefined || spec.unavailableReason === 'observe-only'
            ? 'This project is observed only: nothing can run from here.'
            : 'This project’s Ratchet cannot run this action.'}
        </span>
      {/if}
    {:else if proposal.state === 'confirmed'}
      <span class="note ok" data-testid="proposal-outcome">
        Confirmed by {authorWords(proposal.decidedBy)} <RelativeTime at={proposal.decidedAt} />
        {#if status}<span aria-hidden="true">·</span> <span data-tone={status.tone} role="status">{status.text}</span>{/if}
      </span>
    {:else if proposal.state === 'dismissed'}
      <span class="note" data-testid="proposal-outcome">Dismissed by {authorWords(proposal.decidedBy)}; nothing ran.</span>
    {:else}
      <span class="note bad" data-testid="proposal-outcome">Not run: {proposal.problem}</span>
    {/if}
    {#if problem !== null}<span class="note bad" role="alert">{problem}</span>{/if}
  </footer>
</article>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--surface);
    max-width: 640px;
  }
  .card[data-state='dismissed'],
  .card[data-state='refused'] {
    border-color: var(--border);
  }
  .card[data-state='confirmed'] {
    border-color: var(--ok);
  }
  .kicker {
    font-size: var(--fs-12);
    color: var(--text-faint);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  h3 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  .consequence {
    margin: 0;
  }
  .reason {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .change {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    min-width: 0;
  }
  .size {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .size.over {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  .caption {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .text {
    padding: var(--sp-2);
    border-left: 2px solid var(--border);
    white-space: pre-wrap;
    font-size: var(--fs-13);
  }
  details summary {
    cursor: pointer;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  details summary:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  code {
    display: block;
    margin-top: var(--sp-1);
    padding: var(--sp-2);
    font-family: var(--mono);
    font-size: var(--fs-12);
    background: var(--bg);
    border-radius: var(--radius);
    overflow-wrap: anywhere;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .note {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .note.ok {
    color: var(--ok);
  }
  .note.bad {
    color: var(--bad);
  }
  [data-tone='ok'] {
    color: var(--ok);
  }
  [data-tone='run'] {
    color: var(--run);
  }
  [data-tone='wait'] {
    color: var(--wait);
  }
  [data-tone='warn'] {
    color: var(--warn);
  }
  [data-tone='bad'] {
    color: var(--bad);
  }
</style>
