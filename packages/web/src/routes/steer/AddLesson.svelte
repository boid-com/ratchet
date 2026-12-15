<script lang="ts">
  import { type ActionSpec, directiveProblems, NOTE_MAX_CHARS } from '@ratchet-ui/shared'
  import CommandButton from '../../lib/live/CommandButton.svelte'

  /**
   * One lesson appended without rewriting the file (`lessons add`, one command): the common case of "add
   * what we just learned". Refused for the same reasons as the editor (DIR-3).
   */
  let {
    projectId,
    spec,
    paths,
    spellings,
    onadded,
  }: {
    projectId: string
    spec: ActionSpec
    paths: { repo: string; stateDir: string }
    spellings: { repo: string[]; stateDir: string[] }
    onadded: () => void
  } = $props()

  let text = $state('')
  const problem = $derived(
    text.trim() === '' ? null : (directiveProblems('lessons', text, paths, NOTE_MAX_CHARS, spellings)[0] ?? null),
  )
</script>

<div class="add" data-testid="add-lesson">
  <label for="add-lesson-text">Add one lesson</label>
  <div class="row">
    <input
      id="add-lesson-text"
      bind:value={text}
      maxlength={NOTE_MAX_CHARS}
      placeholder="Run the check before claiming done."
      aria-invalid={problem !== null}
      aria-describedby="add-lesson-hint"
      data-testid="add-lesson-text"
    />
    <CommandButton
      {projectId}
      action="lessons.add"
      params={{ text }}
      {spec}
      label="Add lesson"
      disabled={text.trim() === '' || problem !== null}
      onresult={(command) => {
        if (command.state !== 'done') return
        text = ''
        onadded()
      }}
      testid="add-lesson-button"
    />
  </div>
  <p class="hint" id="add-lesson-hint" class:bad={problem !== null}>
    {problem?.message ?? 'Appended as one line at the end; the editor above changes the whole text.'}
  </p>
</div>

<style>
  .add {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-3) var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    align-items: center;
  }
  input {
    flex: 1 1 260px;
    min-width: 0;
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-1) var(--sp-2);
    min-height: 32px;
    box-sizing: border-box;
  }
  input:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  input[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .hint {
    margin: 0;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .hint.bad {
    color: var(--bad);
  }
</style>
