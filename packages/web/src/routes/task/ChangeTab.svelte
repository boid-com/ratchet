<script lang="ts">
  import type { Attempt } from '@ratchet-ui/shared'
  import { errorWords } from '../../lib/live/api.ts'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import DiffView from './DiffView.svelte'
  import { useEvidence, useEvidenceList } from './evidence.svelte.ts'
  import { fetchEvidence } from './evidence.ts'

  /** TSK-4: the code change of a try (its `diff.patch`), readable, read further on request. */
  let { projectId, taskId, attempt }: { projectId: string; taskId: string; attempt: Attempt } = $props()

  // The try's own listing: the task snapshot's `files` can be empty until the server has listed them.
  const listing = useEvidenceList(
    () => projectId,
    () => taskId,
    () => attempt.n,
  )
  const has = $derived(attempt.files.includes('diff.patch') || listing.names?.includes('diff.patch') === true)
  const patch = useEvidence(
    () => projectId,
    () => taskId,
    () => attempt.n,
    () => (has ? 'diff.patch' : null),
  )
  /** The parts read after the first, on request. */
  let rest = $state({ text: '', to: 0 })
  let reading = $state(false)
  let restProblem = $state<string | null>(null)
  const to = $derived(Math.max(rest.to, patch.file?.to ?? 0))

  async function more(): Promise<void> {
    if (patch.file === null || reading) return
    reading = true
    restProblem = null
    try {
      const part = await fetchEvidence(projectId, taskId, attempt.n, 'diff.patch', undefined, to)
      rest = { text: rest.text + part.text, to: part.to }
    } catch (error) {
      restProblem = errorWords(error)
    } finally {
      reading = false
    }
  }
</script>

{#if !has && (listing.state === 'reading' || attempt.running)}
  {#if attempt.running}
    <EmptyState title="No change yet" compact>The change is recorded when the worker finishes.</EmptyState>
  {:else}
    <Skeleton lines={6} label="Reading the change" />
  {/if}
{:else if !has && listing.state === 'problem'}
  <ErrorState title="The try's files cannot be listed" message={listing.problem ?? undefined} />
{:else if !has && listing.state === 'gone'}
  <EmptyState title="This try's records are not on file" compact>Its change cannot be shown.</EmptyState>
{:else if !has}
  <EmptyState title="No change was recorded for this try" compact>The try ended before its change was taken.</EmptyState>
{:else if patch.problem}
  <ErrorState title="The change cannot be shown" message={patch.problem} />
{:else if patch.file === null}
  <Skeleton lines={6} label="Reading the change" />
{:else}
  <DiffView
    text={patch.file.text + rest.text}
    remaining={patch.file.bytes - to}
    onmore={more}
    {reading}
    problem={restProblem}
  />
{/if}
