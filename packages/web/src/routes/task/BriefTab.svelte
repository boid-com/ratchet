<script lang="ts">
  import type { Attempt } from '@ratchet-ui/shared'
  import { size } from '../../lib/transcript/format.ts'
  import AgentText from '../../lib/ui/AgentText.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import { briefChanges, briefSections } from './brief.ts'
  import { useEvidence } from './evidence.svelte.ts'

  /** TSK-5: the brief given to the worker, in sections; and only what changed since the previous try's brief. */
  let {
    projectId,
    taskId,
    attempt,
    previous,
  }: { projectId: string; taskId: string; attempt: Attempt; previous: Attempt | null } = $props()

  let compare = $state(false)
  const brief = useEvidence(
    () => projectId,
    () => taskId,
    () => attempt.n,
    () => (attempt.files.includes('brief.md') ? 'brief.md' : null),
  )
  const canCompare = $derived(previous?.files.includes('brief.md') === true)
  const before = useEvidence(
    () => projectId,
    () => taskId,
    () => (compare && canCompare ? (previous?.n ?? null) : null),
    () => 'brief.md',
  )
  const sections = $derived(brief.file === null ? [] : briefSections(brief.file.text))
  const changes = $derived(
    brief.file === null || before.file === null ? null : briefChanges(before.file.text, brief.file.text),
  )
  const KIND: Record<string, string> = { added: 'new', removed: 'gone', changed: 'changed' }
</script>

{#if !attempt.files.includes('brief.md')}
  <EmptyState title="No brief was kept for this try" compact />
{:else if brief.problem}
  <ErrorState title="The brief cannot be shown" message={brief.problem} />
{:else if brief.file === null}
  <Skeleton lines={8} label="Reading the brief" />
{:else}
  <div class="brief" data-testid="brief-tab">
    <div class="bar">
      <span class="faint">{size(brief.file.text.length)} in {sections.length} sections</span>
      {#if canCompare}
        <label class="toggle">
          <input type="checkbox" bind:checked={compare} data-testid="brief-compare" />
          Changes since try {previous?.n}
        </label>
      {/if}
    </div>
    {#if compare}
      {#if changes === null}
        <Skeleton lines={4} label="Comparing with the previous brief" />
      {:else if changes.length === 0}
        <p class="faint" data-testid="brief-no-changes">The brief is the same as for try {previous?.n}.</p>
      {:else}
        <ol class="changes" data-testid="brief-changes">
          {#each changes as change, index (index)}
            <li class={change.kind} data-testid="brief-change">
              <h3>{change.title} <span class="kind">{KIND[change.kind]}</span></h3>
              <pre>{#each change.lines as line, l (l)}<span class="l {line.kind}">{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '− ' : '  '}{line.text}
</span>{/each}</pre>
            </li>
          {/each}
        </ol>
      {/if}
    {:else}
      <div class="sections" data-testid="brief-sections">
        {#each sections as section, index (index)}
          <details open={index < 2}>
            <summary><span class="title">{section.title}</span> <span class="faint">{size(section.body.length)}</span></summary>
            <div class="body"><AgentText text={section.body} markdown maxChars={0} /></div>
          </details>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .brief {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .toggle {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
  }
  .faint {
    color: var(--text-faint);
    font-size: var(--fs-13);
  }
  .sections {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  details {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  summary {
    cursor: pointer;
    padding: var(--sp-2) var(--sp-3);
  }
  .title {
    font-weight: var(--fw-strong);
  }
  .body {
    padding: 0 var(--sp-3) var(--sp-3);
  }
  .changes {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  h3 {
    margin: 0 0 var(--sp-1);
    font-size: var(--fs-14);
  }
  .kind {
    color: var(--text-faint);
    font-weight: var(--fw);
    font-size: var(--fs-12);
  }
  pre {
    margin: 0;
    padding: var(--sp-2);
    overflow-x: auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: var(--fs-12);
  }
  .l {
    display: block;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .l.added {
    background: var(--ok-bg);
  }
  .l.removed {
    background: var(--bad-bg);
  }
</style>
