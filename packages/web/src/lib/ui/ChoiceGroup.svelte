<script lang="ts" generics="V extends string">
  /** One choice among a few, each with a sentence that says what it means (native radio buttons). */
  let {
    legend,
    options,
    value = $bindable(),
    testid,
  }: {
    legend: string
    options: { value: V; label: string; description?: string | undefined }[]
    value: V
    testid?: string | undefined
  } = $props()

  const name = $props.id()
</script>

<fieldset class="choices" data-testid={testid}>
  <legend>{legend}</legend>
  {#each options as option (option.value)}
    <label class="choice" class:checked={value === option.value}>
      <input type="radio" {name} value={option.value} bind:group={value} />
      <span class="text">
        <span class="label">{option.label}</span>
        {#if option.description}<span class="description">{option.description}</span>{/if}
      </span>
    </label>
  {/each}
</fieldset>

<style>
  .choices {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  legend {
    margin-bottom: var(--sp-1);
    padding: 0;
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
  }
  .choice.checked {
    border-color: var(--accent);
    background: var(--surface-2);
  }
  input {
    margin: 3px 0 0;
    accent-color: var(--accent);
  }
  .text {
    display: flex;
    flex-direction: column;
  }
  .label {
    font-weight: var(--fw-strong);
  }
  .description {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
</style>
