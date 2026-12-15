<script lang="ts">
  import { DIRECTIVE_WORDS, type DirectiveKind, VERSION_SOURCE_WORDS } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import type { SteerData } from './steer.svelte.ts'
  import { authorWords, DIRECTIVE_PURPOSE } from './words.ts'

  /**
   * A directive as it read at a moment in the past (history mode, PRODUCT REV-8): the stored version in
   * force then, read only. Before this interface first read the project there is no text to show, and the
   * page says so rather than guessing.
   */
  let { data, kind, at }: { data: SteerData; kind: DirectiveKind; at: string } = $props()

  const load = $derived(data.versions.get(kind) ?? { status: 'loading' as const })
  const moment = $derived(Date.parse(at))
  /** Versions are newest first: the first one saved at or before the moment was in force then. */
  const version = $derived(
    load.status === 'ready' ? (load.value.versions.find((v) => Date.parse(v.at) <= moment) ?? null) : null,
  )
  const first = $derived(load.status === 'ready' ? (load.value.versions.at(-1) ?? null) : null)
  /**
   * Changes Ratchet journaled after that version and by the moment whose text this interface never kept
   * (made while it was not running): then the stored version is only the last one known, not surely in force.
   */
  const missed = $derived(
    load.status === 'ready' && version !== null
      ? load.value.unseen.filter((change) => {
          const at = Date.parse(change.at)
          return at > Date.parse(version.at) && at <= moment
        })
      : [],
  )
  const lastMissed = $derived(
    missed.reduce<(typeof missed)[number] | null>((a, b) => (a === null || b.at > a.at ? b : a), null),
  )
  const text = $derived(version === null ? undefined : data.text(kind, version.n))

  $effect(() => {
    const n = version?.n
    if (n !== undefined) untrack(() => void data.loadText(kind, n))
  })
</script>

<section class="past" data-testid="past-{kind}" aria-labelledby="past-{kind}-title">
  <h2 id="past-{kind}-title">{DIRECTIVE_WORDS[kind]}</h2>
  <p class="purpose">{DIRECTIVE_PURPOSE[kind]}</p>
  {#if load.status === 'loading'}
    <Skeleton lines={6} label="Reading the versions" />
  {:else if load.status === 'error'}
    <ErrorState title="The versions could not be read" message={load.problem} />
  {:else if version === null}
    <EmptyState title="No text recorded for that moment" compact testid="past-{kind}-none">
      {#if first === null}
        This interface has not recorded any version yet.
      {:else}
        This interface first read them at <LocalTime at={first.at} />; it has no text from before.
      {/if}
    </EmptyState>
  {:else}
    <p class="meta" data-testid="past-{kind}-version">
      {missed.length === 0 ? 'In force at' : 'The last text kept before'} <LocalTime at={moment} />: version
      {version.n}, {VERSION_SOURCE_WORDS[version.source]}{version.source === 'first-seen'
        ? ''
        : ` by ${authorWords(version.author)}`} at <LocalTime at={version.at} />.
    </p>
    {#if lastMissed !== null}
      <p class="missed" data-testid="past-{kind}-missed">
        Ratchet recorded {missed.length === 1 ? 'a later change' : `${missed.length} later changes`} before then (the
        last by {authorWords(lastMissed.author)} at <LocalTime at={lastMissed.at} />) whose text this
        interface did not keep, so the text in force may differ from this one.
      </p>
    {/if}
    {#if text === undefined || text.status === 'loading'}
      <Skeleton lines={8} label="Reading the text" />
    {:else if text.status === 'error'}
      <ErrorState title="That version could not be read" message={text.problem} />
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre class="text" tabindex="0" aria-label="{DIRECTIVE_WORDS[kind]} as they read then" data-testid="past-{kind}-text"
        >{text.value}</pre
      >
    {/if}
  {/if}
</section>

<style>
  .missed {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    color: var(--warn);
    background: var(--warn-bg);
    border-radius: var(--radius);
    font-size: var(--fs-13);
  }
  .past {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--history);
    border-radius: var(--radius);
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  .purpose,
  .meta {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .text {
    margin: 0;
    padding: var(--sp-3);
    max-height: 60vh;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--mono);
    font-size: var(--fs-13);
    line-height: 1.5;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
</style>
