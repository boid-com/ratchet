<script lang="ts">
  import { DIRECTIVE_WORDS, type DirectiveKind, type DirectiveVersion } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import Dialog from '../../lib/ui/Dialog.svelte'
  import DiffView from '../../lib/ui/DiffView.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import type { SteerData } from './steer.svelte.ts'
  import { authorWords } from './words.ts'

  /**
   * Any two texts of a directive side by side as a line diff (DIR-2): two stored versions, the text Ratchet
   * holds now, or the user's unsaved draft.
   */
  let {
    open = $bindable(),
    data,
    kind,
    versions,
    current,
    draft,
    from = $bindable(),
    to = $bindable(),
  }: {
    open: boolean
    data: SteerData
    kind: DirectiveKind
    versions: DirectiveVersion[]
    /** The text Ratchet holds now. */
    current: string
    /** The unsaved draft, when there is one. */
    draft: string | null
    /** `v:<n>`, `current` or `draft`. */
    from: string
    to: string
  } = $props()

  const when = (at: string) =>
    new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(
      Date.parse(at),
    )

  const choices = $derived([
    ...(draft !== null ? [{ value: 'draft', label: 'Your unsaved draft' }] : []),
    { value: 'current', label: 'The text in force now' },
    ...versions.map((version) => ({
      value: `v:${version.n}`,
      label: `Version ${version.n} · ${version.source === 'first-seen' ? 'first seen here' : authorWords(version.author)} · ${when(version.at)}`,
    })),
  ])

  /** The text a choice names, or its loading state. */
  function textOf(
    choice: string,
  ): { status: 'ready'; value: string } | { status: 'loading' } | { status: 'error'; problem: string } {
    if (choice === 'draft') return { status: 'ready', value: draft ?? current }
    if (choice === 'current') return { status: 'ready', value: current }
    const n = Number(choice.slice(2))
    return data.text(kind, n) ?? { status: 'loading' }
  }

  $effect(() => {
    if (!open) return
    const wanted = [from, to].filter((choice) => choice.startsWith('v:'))
    untrack(() => {
      for (const choice of wanted) void data.loadText(kind, Number(choice.slice(2)))
    })
  })

  const left = $derived(textOf(from))
  const right = $derived(textOf(to))
  const labelOf = (choice: string) => choices.find((item) => item.value === choice)?.label ?? choice
</script>

<Dialog bind:open title="Compare: {DIRECTIVE_WORDS[kind].toLowerCase()}" size="lg" testid="compare-{kind}">
  <div class="pickers">
    <label>
      <span>From</span>
      <select bind:value={from} data-testid="compare-from">
        {#each choices as choice (choice.value)}<option value={choice.value}>{choice.label}</option>{/each}
      </select>
    </label>
    <label>
      <span>To</span>
      <select bind:value={to} data-testid="compare-to">
        {#each choices as choice (choice.value)}<option value={choice.value}>{choice.label}</option>{/each}
      </select>
    </label>
  </div>
  {#if left.status === 'error' || right.status === 'error'}
    <ErrorState
      title="A version could not be read"
      message={left.status === 'error' ? left.problem : right.status === 'error' ? right.problem : undefined}
    />
  {:else if left.status === 'loading' || right.status === 'loading'}
    <Skeleton lines={6} label="Reading the versions" />
  {:else}
    <DiffView
      before={left.value}
      after={right.value}
      beforeLabel={labelOf(from)}
      afterLabel={labelOf(to)}
      testid="compare-diff"
    />
  {/if}
</Dialog>

<style>
  .pickers {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--sp-3);
    margin-bottom: var(--sp-3);
  }
  label {
    display: grid;
    gap: var(--sp-1);
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  select {
    font: inherit;
    font-size: var(--fs-13);
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-2);
    min-width: 0;
  }
  select:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
</style>
