<script lang="ts">
  import { type RunState, SUITE_WAIT_WHEN_WORDS, suiteWaitWords, type TaskSummary } from '@ratchet-ui/shared'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Icon from '../../lib/ui/Icon.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { projectHref } from '../../router.ts'
  import { latestFinished } from './now-model.ts'

  let {
    projectId,
    tasks,
    runState,
  }: {
    projectId: string
    tasks: TaskSummary[]
    runState: RunState | null
  } = $props()

  const recent = $derived(latestFinished(tasks, 3))
  // These changes still need the full suite. Never describe them as ready to use.
  const suiteWait = $derived(runState?.suiteWait && runState.suiteWait.changes > 0 ? runState.suiteWait : null)
</script>

<section class="work-list" data-testid="statement-use" aria-labelledby="results-heading">
  <header>
    <h2 id="results-heading">Recently finished</h2>
    <a class="more" href={projectHref(projectId, 'review', nav.at)}>Review <Icon name="forward" size={14} /></a>
  </header>
  {#if suiteWait}
    <p class="pending" data-testid="statement-suite-wait">{suiteWaitWords(suiteWait.changes)}{#if suiteWait.since}, since <LocalTime at={suiteWait.since} />{/if}; {#if suiteWait.running}{SUITE_WAIT_WHEN_WORDS.running}{:else if suiteWait.due}{SUITE_WAIT_WHEN_WORDS.due}{:else if suiteWait.dueAt}{SUITE_WAIT_WHEN_WORDS.at}
        <RelativeTime at={suiteWait.dueAt} />{:else}{SUITE_WAIT_WHEN_WORDS.unknown}{/if}.</p>
  {/if}
  {#if recent.length === 0}
    <p class="empty">Nothing is finished yet.</p>
  {:else}
    <ol>
      {#each recent as task (task.id)}
        <li>
          <span class="finished"><Icon name="check" size={16} /></span>
          <div>
            <a class="title" href={projectHref(projectId,`tasks/${encodeURIComponent(task.id)}`,nav.at)}>{task.title || task.id}</a>
            <p class="meta"><RelativeTime at={task.accepted?.at ?? null} fallback="Earlier" /></p>
          </div>
          {#if task.accepted?.commit}
            <a class="look" href={projectHref(projectId,`review/${encodeURIComponent(task.accepted.commit)}`,nav.at)}>View result</a>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</section>

<style>
  .finished {
    color: var(--ok);
    padding-top: 1px;
  }
  .look { align-self: center; white-space: nowrap; font-size: var(--fs-13); font-weight: var(--fw-strong); padding: 6px; }
  .pending {
    color: var(--warn);
    font-size: var(--fs-13);
    margin-bottom: var(--sp-2);
  }
</style>
