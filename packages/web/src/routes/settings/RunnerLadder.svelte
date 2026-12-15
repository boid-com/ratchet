<script lang="ts">
  import Button from '../../lib/ui/Button.svelte'

  /**
   * The worker runners as Ratchet uses them (`roles.worker`): an ordered ladder, not a set. A task's tries
   * start on the first runner; after the configured number of failed tries a task moves to the next one and
   * stays on the last (`attempt.mjs`: `ladder[min(task.tier, length - 1)]`). So the order is shown and set
   * here, and adding a runner puts it at the end.
   */
  let {
    value,
    runners,
    disabled,
    label,
    id,
    testid,
    onchange,
  }: {
    value: unknown
    /** Names of the runners defined in the configuration. */
    runners: readonly string[]
    disabled: boolean
    label: string
    id: string
    testid: string
    onchange: (next: string[]) => void
  } = $props()

  const chosen = $derived(Array.isArray(value) ? (value as string[]) : [])
  const others = $derived(runners.filter((name) => !chosen.includes(name)))
  let adding = $state('')

  function move(index: number, by: -1 | 1): void {
    const next = [...chosen]
    const [name] = next.splice(index, 1)
    if (name !== undefined) next.splice(index + by, 0, name)
    onchange(next)
  }

  function add(): void {
    if (adding === '' || chosen.includes(adding)) return
    onchange([...chosen, adding])
    adding = ''
  }
</script>

<fieldset class="ladder" {id} {disabled} data-testid={testid}>
  <legend class="sr-only">{label}</legend>
  {#if chosen.length > 0}
    <ol>
      {#each chosen as name, i (name)}
        <li data-testid="ladder-step" data-runner={name}>
          <span class="when">{i === 0 ? 'First' : 'Then'}</span>
          <code>{name}</code>
          {#if !disabled}<span class="moves">
            <Button size="sm" variant="quiet" disabled={i === 0} aria-label="Move {name} earlier" onclick={() => move(i, -1)}>
              Earlier
            </Button>
            <Button
              size="sm"
              variant="quiet"
              disabled={i === chosen.length - 1}
              aria-label="Move {name} later"
              onclick={() => move(i, 1)}
            >
              Later
            </Button>
            <Button
              size="sm"
              variant="quiet"
              aria-label="Remove {name}"
              onclick={() => onchange(chosen.filter((other) => other !== name))}
            >
              Remove
            </Button>
          </span>{/if}
        </li>
      {/each}
    </ol>
  {/if}
  {#if !disabled && others.length > 0}
    <div class="add">
      <select
        value={adding}
        onchange={(event) => (adding = event.currentTarget.value)}
        aria-label="Runner to add at the end"
        data-testid="ladder-add-choice"
      >
        <option value="">Add a runner…</option>
        {#each others as name (name)}<option value={name}>{name}</option>{/each}
      </select>
      <Button size="sm" disabled={adding === ''} onclick={add} data-testid="ladder-add">Add</Button>
    </div>
  {/if}
  <p class="hint">Tries start on the first runner; a task that keeps failing moves to the next and stays on the last.</p>
</fieldset>

<style>
  .ladder {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .when {
    min-width: 3.5em;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  code {
    font-family: var(--mono);
  }
  .moves {
    display: inline-flex;
    gap: 2px;
  }
  .add {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  select {
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-1) var(--sp-2);
    min-height: 32px;
  }
  select:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  select:disabled {
    color: var(--text-dim);
    background: var(--surface-2);
  }
  .hint {
    margin: 0;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
</style>
