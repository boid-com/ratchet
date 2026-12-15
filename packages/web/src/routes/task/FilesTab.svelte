<script lang="ts">
  import type { Attempt } from '@ratchet-ui/shared'
  import CodeBlock from '../../lib/ui/CodeBlock.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import { useEvidence } from './evidence.svelte.ts'

  /** TSK-4: every evidence file of a try, viewable. */
  let {
    projectId,
    taskId,
    attempt,
    initial = null,
  }: { projectId: string; taskId: string; attempt: Attempt; initial?: string | null | undefined } = $props()

  /** Files a person reads first, in this order; the rest follow by name. */
  const FIRST = ['report.json', 'gate.json', 'verify.json', 'check.out', 'diff.patch', 'brief.md', 'outcome.json']
  const names = $derived(
    [...attempt.files]
      .filter((name) => !name.endsWith('.artifacts'))
      .sort((a, b) => (FIRST.indexOf(a) + 1 || 99) - (FIRST.indexOf(b) + 1 || 99) || a.localeCompare(b)),
  )
  let chosen = $state<string | null>(null)
  const shown = $derived(chosen ?? initial ?? names[0] ?? null)
  const file = useEvidence(
    () => projectId,
    () => taskId,
    () => attempt.n,
    () => shown,
  )
  const text = $derived.by(() => {
    if (file.file === null) return ''
    if (!file.file.name.endsWith('.json')) return file.file.text
    try {
      return JSON.stringify(JSON.parse(file.file.text), null, 2)
    } catch {
      return file.file.text
    }
  })
</script>

{#if names.length === 0}
  <EmptyState title="This try has no files yet" compact />
{:else}
  <div class="files" data-testid="files-tab">
    <ul class="names" aria-label="Files of this try">
      {#each names as name (name)}
        <li>
          <button type="button" class:current={name === shown} aria-current={name === shown ? 'true' : undefined} onclick={() => (chosen = name)} data-testid="file-name">
            {name}
          </button>
        </li>
      {/each}
    </ul>
    <div class="content">
      {#if file.problem}
        <ErrorState title="This file cannot be shown" message={file.problem} />
      {:else if file.missing}
        <EmptyState title="This file is no longer there" compact />
      {:else if file.file === null}
        <Skeleton lines={8} label="Reading the file" />
      {:else}
        <CodeBlock code={text} label={file.file.name} maxLines={60} wrap testid="file-content" />
        {#if file.file.to < file.file.bytes}
          <p class="faint">Showing the first {Math.round(file.file.to / 1024)} KB of {Math.round(file.file.bytes / 1024)} KB.</p>
        {/if}
      {/if}
    </div>
  </div>
{/if}

<style>
  .files {
    display: grid;
    grid-template-columns: minmax(160px, 220px) minmax(0, 1fr);
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
  }
  .names {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .names button {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    padding: var(--sp-1) var(--sp-2);
    border-radius: var(--radius);
    font-family: var(--mono);
    font-size: var(--fs-13);
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .names button:hover {
    background: var(--surface-2);
  }
  .names button:focus-visible {
    outline: 2px solid var(--focus);
  }
  .names button.current {
    background: var(--surface-2);
    color: var(--accent);
  }
  .content {
    min-width: 0;
  }
  .faint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  @media (max-width: 700px) {
    .files {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
