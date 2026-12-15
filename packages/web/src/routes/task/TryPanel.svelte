<script lang="ts" module>
  export type TryTab = 'conversation' | 'result' | 'change' | 'brief' | 'files'
</script>

<script lang="ts">
  import { type Attempt, OUTCOME_WORDS, type Task, workerRunId } from '@ratchet-ui/shared'
  import TranscriptView from '../../lib/transcript/TranscriptView.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'
  import BriefTab from './BriefTab.svelte'
  import ChangeTab from './ChangeTab.svelte'
  import FilesTab from './FilesTab.svelte'
  import ResultTab from './ResultTab.svelte'
  import type { TaskRuns } from './task-runs.svelte.ts'
  import { tryLive } from './tries.ts'

  /** The selected try (UX §5.4): Conversation · Result · Change · Brief · Files. */
  let {
    projectId,
    task,
    attempt,
    previous,
    next,
    runs,
    tab,
    ontab,
  }: {
    projectId: string
    task: Task
    attempt: Attempt
    previous: Attempt | null
    next: Attempt | null
    runs: TaskRuns
    tab: TryTab
    ontab: (tab: TryTab) => void
  } = $props()

  const live = $derived(tryLive(attempt, runs.of(attempt.n, 'worker')))
  const hasWorker = $derived(
    runs.of(attempt.n, 'worker') !== null || attempt.running || attempt.files.includes('worker.out'),
  )
  const tabs = $derived([
    { id: 'conversation', label: live ? 'Conversation (live)' : 'Conversation' },
    { id: 'result', label: 'Result' },
    { id: 'change', label: 'Change' },
    { id: 'brief', label: 'Brief' },
    { id: 'files', label: 'Files', count: attempt.files.length },
  ])
</script>

<section class="try" aria-label={`Try ${attempt.n}`} data-testid="try-panel">
  <Tabs {tabs} selected={tab} label={`Try ${attempt.n}`} onchange={(id) => ontab(id as TryTab)} testid="try-tabs">
    {#snippet panel(id)}
      <!-- Each try starts afresh: no selected file, scroll position or follow state carries over, also from
           another task's try of the same number (the page stays mounted from one task to the next). -->
      {#key `${task.id}:${attempt.n}`}
      {#if id === 'conversation'}
        {#if hasWorker}
          <TranscriptView project={projectId} runId={workerRunId(task.id, attempt.n)} height="70vh" compact expected={live} />
        {:else}
          {#if attempt.toolCalls}
            <EmptyState title="This try's conversation is not on file" compact>
              Ratchet's journal says its worker made {attempt.toolCalls.toLocaleString('en-US')} tool calls, but the
              worker's output is not in the try's records.
            </EmptyState>
          {:else}
            <EmptyState title="No agent ran in this try" compact>
              The try ended before its worker started: {attempt.outcome === null ? 'no outcome was recorded' : OUTCOME_WORDS[attempt.outcome]}.
            </EmptyState>
          {/if}
        {/if}
      {:else if id === 'result'}
        <ResultTab {projectId} {task} {attempt} {next} {runs} />
      {:else if id === 'change'}
        <ChangeTab {projectId} taskId={task.id} {attempt} />
      {:else if id === 'brief'}
        <BriefTab {projectId} taskId={task.id} {attempt} {previous} />
      {:else}
        <FilesTab {projectId} taskId={task.id} {attempt} />
      {/if}
      {/key}
    {/snippet}
  </Tabs>
</section>

<style>
  .try {
    min-width: 0;
  }
</style>
