<script lang="ts">
  import { useRun } from '../../lib/transcript/run-store.svelte.ts'
  import { pathOf } from '../../router.ts'
  import { lastSteps } from './now-model.ts'

  /**
   * An agent's last three live steps in its lane (NOW-4, UX §5.2), newest last, older ones fading, with a
   * link to the whole conversation. Holds the run's topic while the lane is on the page. The fade is three
   * text colours that all meet WCAG AA, never opacity (lane Q found 3.3:1 on the live run).
   */
  let {
    projectId,
    runId,
    budget = null,
  }: {
    projectId: string
    runId: string
    /** About how many tool calls a try of this runner can make (Ratchet's `workBudget`, lane A); null: unknown. */
    budget?: number | null
  } = $props()

  const run = useRun(
    () => projectId,
    () => runId,
  )
  const steps = $derived(run.current === null ? [] : lastSteps(run.current.events))
  /** NOW-4: tool calls so far (lane C's run topic counts them live) against the try's budget where known. */
  const calls = $derived(run.current?.run?.usage.toolCalls ?? null)
  const callWords = $derived.by(() => {
    if (calls === null) return null
    if (budget !== null) return `${calls} of about ${budget} tool calls`
    return `${calls} ${calls === 1 ? 'tool call' : 'tool calls'} so far`
  })
</script>

{#if steps.length > 0}
  <div class="steps" data-testid="lane-steps">
    <ol aria-label="Last steps, newest last">
      {#each steps as step, index (step.id)}
        <li
          class:failed={step.failed}
          data-age={index === steps.length - 1 ? 'newest' : index === steps.length - 2 ? 'older' : 'oldest'}
        >
          {step.text}
        </li>
      {/each}
    </ol>
    <p class="foot">
      <a href={pathOf('p', projectId, 'runs', runId)}>Watch the conversation</a>
      {#if callWords !== null}<span class="calls" data-testid="lane-tool-calls">· {callWords}</span>{/if}
    </p>
  </div>
{/if}

<style>
  .steps {
    display: grid;
    /* A grid column sizes to its widest no-wrap line unless told otherwise: keep it the lane's width. */
    grid-template-columns: minmax(0, 1fr);
    gap: var(--sp-2);
    margin-top: var(--sp-3);
    min-width: 0;
  }
  ol {
    min-width: 0;
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  li {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  li[data-age='newest'] {
    color: var(--text);
  }
  li[data-age='oldest'] {
    color: var(--text-faint);
  }
  li.failed {
    color: var(--bad);
  }
  .foot {
    margin: 0;
    font-size: var(--fs-12);
  }
  .calls {
    color: var(--text-dim);
  }
</style>
