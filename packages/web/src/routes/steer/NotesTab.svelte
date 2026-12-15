<script lang="ts">
  import { type ActionSpec, NOTE_MAX_CHARS, type Note } from '@ratchet-ui/shared'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import NoteText from './NoteText.svelte'
  import { authorWords, formatCount } from './words.ts'

  /**
   * Notes for operators (DIR-4), newest first, and a composer that adds one through the catalogue. Agents
   * never read notes; some were written by the supervising agent, so every note renders through
   * `AgentText` with its author named.
   */
  let {
    projectId,
    notes,
    spec,
    onadded,
    at = null,
  }: {
    projectId: string
    notes: Note[]
    /** The catalogue's `note.add`; absent or unavailable: no composer. */
    spec: ActionSpec | undefined
    onadded: () => void
    /** History mode: only the notes written by then, and no composer. */
    at?: string | null | undefined
  } = $props()

  /** How many notes show before "Show all": the newest are what an operator comes for. */
  const FIRST = 10
  let all = $state(false)
  let text = $state('')
  const shown = $derived(
    at === null ? notes : notes.filter((note) => note.at !== null && Date.parse(note.at) <= Date.parse(at)),
  )
  const chars = $derived(text.trim().length)
  const tooLong = $derived(chars > NOTE_MAX_CHARS)
</script>

<div class="notes" data-testid="notes-tab">
  {#if spec?.available && at === null}
    <form class="composer" onsubmit={(event) => event.preventDefault()} data-testid="note-composer">
      <label for="note-text">Leave a note for operators</label>
      <p class="hint" id="note-hint">Other operators see it here and in Ratchet’s status. No agent ever reads notes.</p>
      <textarea id="note-text" bind:value={text} rows="3" aria-describedby="note-hint" data-testid="note-text"
      ></textarea>
      <div class="foot">
        <span class="count" class:over={tooLong}>{formatCount(chars)} of {formatCount(NOTE_MAX_CHARS)} characters</span>
        <CommandButton
          {projectId}
          action="note.add"
          params={{ text }}
          {spec}
          label="Add note"
          variant="primary"
          disabled={chars === 0 || tooLong}
          onresult={(command) => {
            if (command.state !== 'done') return
            text = ''
            onadded()
          }}
          testid="add-note"
        />
      </div>
    </form>
  {/if}

  {#if shown.length === 0}
    <EmptyState title="No notes yet" compact testid="notes-empty">
      Notes are messages between the people (or agents acting for them) who operate this project. Ratchet’s own
      agents never read them.
    </EmptyState>
  {:else}
    <ol class="list" aria-label="Notes, newest first" data-testid="notes-list">
      {#each all ? shown : shown.slice(0, FIRST) as note, i (`${note.at}:${i}`)}
        <li data-testid="note">
          <div class="head">
            <span class="from">{authorWords(note.from)}</span>
            {#if note.at}<span class="when"><RelativeTime at={note.at} /></span>{/if}
          </div>
          <NoteText text={note.text} />
        </li>
      {/each}
    </ol>
    {#if !all && shown.length > FIRST}
      <Button onclick={() => (all = true)} data-testid="notes-all">Show all {formatCount(shown.length)} notes</Button>
    {/if}
  {/if}
</div>

<style>
  .notes {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--sp-4);
    max-width: 880px;
  }
  .composer,
  .list {
    align-self: stretch;
  }
  .composer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  label {
    font-weight: var(--fw-strong);
  }
  .hint {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: var(--sp-2) var(--sp-3);
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .count {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .count.over {
    color: var(--bad);
  }
  .list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .list li {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .from {
    font-weight: var(--fw-strong);
  }
  .when {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
</style>
