<script lang="ts">
  import type { HTMLTextareaAttributes } from 'svelte/elements'
  import Meter from './Meter.svelte'

  /**
   * A labelled multi-line field with an optional size meter against a limit (UX §4): the meter turns warn
   * near the limit and bad over it, and the words always say the numbers.
   */
  let {
    label,
    value = $bindable(''),
    limit,
    limitWords,
    hint,
    error,
    mono = false,
    rows = 8,
    testid,
    ...rest
  }: {
    label: string
    value?: string | undefined
    /** Characters allowed; shows the meter. */
    limit?: number | null | undefined
    /** Words for the meter ("of 6,000 characters Ratchet takes"). */
    limitWords?: string | undefined
    hint?: string | undefined
    error?: string | null | undefined
    mono?: boolean | undefined
    rows?: number | undefined
    testid?: string | undefined
  } & Omit<HTMLTextareaAttributes, 'value' | 'id' | 'rows'> = $props()

  const id = $props.id()
  const chars = $derived([...value].length)
</script>

<div class="field">
  <label for={id}>{label}</label>
  <textarea
    {id}
    class:mono
    bind:value
    {rows}
    aria-invalid={error ? 'true' : undefined}
    aria-describedby={[hint ? `${id}-hint` : '', error ? `${id}-error` : '', limit ? `${id}-size` : ''].filter(Boolean).join(' ') || undefined}
    data-testid={testid}
    {...rest}
  ></textarea>
  <div class="under">
    {#if hint}<p class="hint" id={`${id}-hint`}>{hint}</p>{/if}
    {#if limit}
      <span class="size" id={`${id}-size`} data-testid={testid ? `${testid}-size` : undefined}>
        <Meter
          value={chars}
          max={limit}
          label="Size against the limit"
          text={`${chars.toLocaleString('en-US')} ${limitWords ?? `of ${limit.toLocaleString('en-US')} characters`}`}
        />
      </span>
    {/if}
  </div>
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
  textarea {
    width: 100%;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    line-height: 1.5;
    resize: vertical;
  }
  textarea.mono {
    font-family: var(--mono);
    font-size: var(--fs-13);
  }
  textarea:focus-visible {
    outline-offset: 0;
    border-color: var(--focus);
  }
  textarea[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .under {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--sp-2);
  }
  .hint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .size {
    margin-left: auto;
    min-width: 14rem;
  }
  .error {
    color: var(--bad);
    font-size: var(--fs-13);
  }
</style>
