<script lang="ts">
  import {
    type ActionSpec,
    CONFIG_KEY_WORDS,
    SETTING_CHOICE_WORDS,
    SETTING_MISSING_WORDS,
    SETTING_SPECS,
    SETTING_WHAT_WORDS,
    type SettingField,
    settingProblem,
  } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { authorWords } from '../steer/words.ts'
  import { UNIT_WORDS, valueWords } from './format.ts'
  import Histogram from './Histogram.svelte'
  import RunnerLadder from './RunnerLadder.svelte'

  /**
   * One setting (UX §5.9, SET-1): its name in words and its key, what it does where the name does not say
   * it all, a typed control, the value in force, a pending note until a cycle has read a change, who changed
   * it last, and for a time limit what was observed against it. Save is one `config.set`. An option the
   * Ratchet running the cycles lacks is shown and never offered (RS-3): that Ratchet would refuse it.
   */
  let {
    projectId,
    field,
    runners,
    spec,
    used = null,
  }: {
    projectId: string
    field: SettingField
    /** Names of the runners defined in the configuration (for role fields). */
    runners: string[]
    /** The catalogue's `config.set`; absent or unavailable: read only. */
    spec: ActionSpec | undefined
    /** What was used against this limit, in words, when that is known (the budget's day). */
    used?: string | null | undefined
  } = $props()

  const setting = $derived(SETTING_SPECS[field.key])
  const kind = $derived(setting.kind)
  const editable = $derived(spec?.available === true && field.missing === null)
  const id = $derived(`setting-${field.key.replaceAll('.', '-')}`)
  const what = $derived(SETTING_WHAT_WORDS[field.key])
  const choiceWords = $derived(SETTING_CHOICE_WORDS[field.key] ?? {})
  /** The value in words; a choice by its short name. */
  const shown = (value: unknown) =>
    kind === 'choice' ? (choiceWords[String(value)]?.label ?? String(value)) : valueWords(kind, value)

  const numeric = (k: string) => k === 'seconds' || k === 'minutes' || k === 'count' || k === 'usd'
  const initial = (value: unknown) => (numeric(SETTING_SPECS[field.key].kind) ? String(value ?? '') : value)

  let draft = $state<unknown>(untrack(() => initial(field.value)))
  let row = $state<HTMLElement | null>(null)
  const parsed = $derived(numeric(kind) ? (String(draft).trim() === '' ? Number.NaN : Number(draft)) : draft)
  const dirty = $derived(JSON.stringify(parsed) !== JSON.stringify(field.value))
  const problem = $derived(dirty ? settingProblem(field.key, parsed, runners) : null)

  // Follow the value in force while it is not being changed here.
  $effect(() => {
    const value = field.value
    untrack(() => {
      if (!dirty || JSON.stringify(parsed) === JSON.stringify(value)) draft = initial(value)
    })
  })
</script>

<div class="row" bind:this={row} data-testid={id} data-pending={field.pending}>
  <div class="name">
    {#if kind === 'choice'}
      <span class="label" id="{id}-label">{CONFIG_KEY_WORDS[field.key]}</span>
    {:else}
      <label for="{id}-input" class="label">{CONFIG_KEY_WORDS[field.key]}</label>
    {/if}
    <code class="key">{field.key}</code>
  </div>

  <div class="body">
    {#if what}<p class="what" id="{id}-what" data-testid="{id}-what">{what}</p>{/if}
    <div class="control">
      {#if numeric(kind)}
        <input
          id="{id}-input"
          type="number"
          inputmode="decimal"
          min={setting.min}
          max={setting.max}
          step={setting.integer ? 1 : 'any'}
          bind:value={() => String(draft), (next) => (draft = next)}
          disabled={!editable}
          aria-invalid={problem !== null}
          aria-describedby="{id}-status"
          onkeydown={(event) => {
            if (event.key === 'Enter' && dirty && problem === null) {
              event.preventDefault()
              row?.querySelector<HTMLButtonElement>(`[data-testid="${id}-save-press"]`)?.click()
            } else if (event.key === 'Escape' && dirty) draft = initial(field.value)
          }}
          data-testid="{id}-value"
        />
        {#if UNIT_WORDS[kind]}<span class="unit">{UNIT_WORDS[kind]}</span>{/if}
        {#if typeof parsed === 'number' && Number.isFinite(parsed) && (kind === 'seconds' || kind === 'minutes')}
          <span class="unit">= {valueWords(kind, parsed)}</span>
        {/if}
      {:else if kind === 'switch'}
        <label class="switch">
          <input
            id="{id}-input"
            type="checkbox"
            checked={draft === true}
            onchange={(event) => (draft = event.currentTarget.checked)}
            disabled={!editable}
            data-testid="{id}-value"
          />
          <span>{draft === true ? 'On' : 'Off'}</span>
        </label>
      {:else if kind === 'choice'}
        <div
          class="choices"
          role="radiogroup"
          aria-labelledby="{id}-label"
          aria-describedby={what ? `${id}-what` : undefined}
          data-testid="{id}-value"
        >
          {#each setting.choices ?? [] as choice (choice)}
            <label class="choice" class:checked={draft === choice}>
              <input
                type="radio"
                name="{id}-choice"
                value={choice}
                checked={draft === choice}
                onchange={() => (draft = choice)}
                disabled={!editable}
                data-testid="{id}-choice-{choice}"
              />
              <span class="choice-text">
                <span class="choice-label">{choiceWords[choice]?.label ?? choice}</span>
                {#if choiceWords[choice]}<span class="choice-means">{choiceWords[choice].means}</span>{/if}
              </span>
            </label>
          {/each}
        </div>
      {:else if kind === 'runner'}
        <select
          id="{id}-input"
          value={draft ?? ''}
          onchange={(event) => (draft = event.currentTarget.value === '' ? null : event.currentTarget.value)}
          disabled={!editable}
          data-testid="{id}-value"
        >
          <option value="">none</option>
          {#each runners as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      {:else}
        <RunnerLadder
          value={draft}
          {runners}
          disabled={!editable}
          label={CONFIG_KEY_WORDS[field.key]}
          id="{id}-input"
          testid="{id}-value"
          onchange={(next) => (draft = next)}
        />
      {/if}
      {#if editable && spec !== undefined && dirty}
        <CommandButton
          {projectId}
          action="config.set"
          params={{ key: field.key, value: parsed }}
          {spec}
          label="Save"
          size="sm"
          variant="primary"
          disabled={problem !== null}
          testid="{id}-save"
        />
        <button type="button" class="undo" onclick={() => (draft = initial(field.value))} data-testid="{id}-undo">
          Undo
        </button>
      {/if}
    </div>

    <p class="status" id="{id}-status" data-testid="{id}-status">
      {#if field.missing !== null}
        <span class="missing" data-testid="{id}-missing">{SETTING_MISSING_WORDS}</span>
      {:else if problem !== null}
        <span class="problem">{problem}</span>
      {:else if field.pending && field.lastChange && !field.lastChange.fromFile}
        <span class="pending" data-testid="{id}-pending">Applies from the next cycle</span>
        · changed by {authorWords(field.lastChange.by)} <RelativeTime at={field.lastChange.at} />
      {:else if field.pending}
        From the next cycle: {shown(field.value)}{field.isDefault ? ' (Ratchet’s default)' : ''}
      {:else}
        In force: {shown(field.value)}{field.isDefault ? ' (Ratchet’s default)' : ''}
        {#if field.lastChange && !field.lastChange.fromFile}
          · changed by {authorWords(field.lastChange.by)} <RelativeTime at={field.lastChange.at} />
        {/if}
      {/if}
    </p>

    {#if field.observed !== null && typeof field.value === 'number'}
      <details class="observed">
        <summary>Compare with recent runs</summary>
        <Histogram distribution={field.observed} limit={field.value} testid="{id}-observed" />
      </details>
    {/if}
    {#if used}<p class="used" data-testid="{id}-used">{used}</p>{/if}
  </div>
</div>

<style>
  .observed summary { color: var(--accent); cursor: pointer; font-size: var(--fs-13); padding-block: var(--sp-1); }

  .row {
    display: grid;
    grid-template-columns: minmax(200px, 1fr) minmax(0, 2fr);
    gap: var(--sp-2) var(--sp-4);
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  .row:first-child {
    border-top: 0;
  }
  .name {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .label {
    font-weight: var(--fw-strong);
  }
  .key {
    font-family: var(--mono);
    font-size: var(--fs-12);
    color: var(--text-faint);
    overflow-wrap: anywhere;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
  }
  .control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  input[type='number'],
  select {
    font: inherit;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-1) var(--sp-2);
    min-height: 32px;
    box-sizing: border-box;
  }
  input[type='number'] {
    width: 10ch;
  }
  input:focus-visible,
  select:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  input[aria-invalid='true'] {
    border-color: var(--bad);
  }
  input:disabled,
  select:disabled {
    color: var(--text-dim);
    background: var(--surface-2);
  }
  .unit {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .switch {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
  }
  input[type='checkbox'] {
    accent-color: var(--accent);
    width: 16px;
    height: 16px;
  }
  .undo {
    font: inherit;
    font-size: var(--fs-13);
    color: var(--text-dim);
    background: none;
    border: 0;
    padding: var(--sp-1);
    cursor: pointer;
  }
  .undo:hover {
    color: var(--text);
  }
  .undo:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .what {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
    max-width: 72ch;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    flex: 1 1 100%;
    min-width: 0;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
  }
  .choice.checked {
    border-color: var(--accent);
  }
  .choice:has(input:disabled) {
    cursor: default;
  }
  .choice:has(input:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  input[type='radio'] {
    accent-color: var(--accent);
    margin: 3px 0 0;
    flex: none;
  }
  .choice-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .choice-label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  .choice-means {
    color: var(--text-dim);
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .missing {
    color: var(--warn);
  }
  .used {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .status {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .pending {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  .problem {
    color: var(--bad);
  }
  @media (max-width: 699px) {
    .row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
