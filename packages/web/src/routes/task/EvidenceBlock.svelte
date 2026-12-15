<script lang="ts">
  import CodeBlock from '../../lib/ui/CodeBlock.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import { useEvidence } from './evidence.svelte.ts'

  /** One evidence file behind a disclosure: read only when opened. */
  let {
    projectId,
    taskId,
    attempt,
    name,
    label,
    bad = false,
  }: {
    projectId: string
    taskId: string
    attempt: number
    name: string
    label: string
    bad?: boolean | undefined
  } = $props()

  let open = $state(false)
  const file = useEvidence(
    () => projectId,
    () => taskId,
    () => (open ? attempt : null),
    () => name,
  )
</script>

<details class="evidence" bind:open data-testid="evidence-block" data-name={name}>
  <summary>{label} <span class="name">{name}</span></summary>
  {#if open}
    {#if file.problem}
      <p class="problem">{file.problem}</p>
    {:else if file.missing}
      <p class="problem">This file is no longer there.</p>
    {:else if file.file === null}
      <Skeleton lines={3} label={`Reading ${name}`} />
    {:else}
      <CodeBlock code={file.file.text} label={name} maxLines={30} wrap tone={bad ? 'bad' : undefined} />
    {/if}
  {/if}
</details>

<style>
  summary {
    cursor: pointer;
    color: var(--accent);
    font-size: var(--fs-13);
  }
  .name {
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .problem {
    color: var(--text-dim);
  }
</style>
