<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements'

  /** A labelled text input with an optional hint and error, wired for assistive technology. */
  let {
    label,
    value = $bindable(''),
    hint,
    error,
    mono = false,
    testid,
    ...rest
  }: {
    label: string
    value?: string | undefined
    hint?: string | undefined
    /** Shown under the field and announced; marks the field invalid. */
    error?: string | null | undefined
    mono?: boolean | undefined
    testid?: string | undefined
  } & Omit<HTMLInputAttributes, 'value' | 'id'> = $props()

  const id = $props.id()
</script>

<div class="field">
  <label for={id}>{label}</label>
  <input
    {id}
    class:mono
    bind:value
    aria-invalid={error ? 'true' : undefined}
    aria-describedby={[hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined}
    data-testid={testid}
    {...rest}
  />
  {#if hint}<p class="hint" id={`${id}-hint`}>{hint}</p>{/if}
  {#if error}<p class="error" id={`${id}-error`} role="alert">{error}</p>{/if}
</div>

<style>
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    min-width: 0;
  }
  label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  input {
    height: var(--control-h);
    padding: 0 var(--sp-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    min-width: 0;
  }
  input.mono {
    font-family: var(--mono);
    font-size: var(--fs-13);
  }
  input:focus-visible {
    outline-offset: 0;
    border-color: var(--focus);
  }
  input[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .hint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .error {
    color: var(--bad);
    font-size: var(--fs-13);
  }
</style>
