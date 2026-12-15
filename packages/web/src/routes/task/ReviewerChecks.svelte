<script lang="ts">
  import type { TaskView } from '@ratchet-ui/shared'
  import { useActions } from '../../lib/live/actions.svelte.ts'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { checkRounds } from './rounds.ts'

  /**
   * TSK-6: the checks reviews added to this task, by the round (try) whose review added them, each with
   * the acceptance statement it guards and, in operate mode, a way to drop it (lane D's command button).
   * `mode` is the project's mode as the live project says it.
   */
  let { view, projectId, mode = null }: { view: TaskView; projectId: string; mode?: string | null } = $props()

  const checks = $derived(view.task.extraChecks.filter((check) => check.origin === 'verifier'))
  // The catalogue is asked again when the project's mode changes, so Drop follows a switch to operate.
  const actions = useActions(
    () => projectId || null,
    () => mode,
  )
  /** Check id → the try whose review added it. */
  let rounds = $state.raw<Map<string, number>>(new Map())

  /** The finished tries, once per set of them, not on every update of the task. */
  const finished = $derived(
    view.attempts
      .filter((attempt) => !attempt.running)
      .map((attempt) => attempt.n)
      .join(','),
  )
  const anyChecks = $derived(checks.length > 0)
  const taskId = $derived(view.task.id)

  $effect(() => {
    const tries = finished === '' ? [] : finished.split(',').map(Number)
    // Another task (the page stays mounted from task to task) or new tries: no round carries over.
    void taskId
    rounds = new Map()
    if (!anyChecks || tries.length === 0) return
    const controller = new AbortController()
    checkRounds(projectId, taskId, tries, controller.signal)
      .then((found) => {
        rounds = found
      })
      .catch(() => {
        // Rounds stay unknown; the checks are listed anyway.
      })
    return () => controller.abort()
  })

  const grouped = $derived.by(() => {
    const groups = new Map<number | null, typeof checks>()
    for (const check of checks) {
      const round = rounds.get(check.id) ?? null
      groups.set(round, [...(groups.get(round) ?? []), check])
    }
    return [...groups.entries()].sort((a, b) => (a[0] ?? Number.MAX_SAFE_INTEGER) - (b[0] ?? Number.MAX_SAFE_INTEGER))
  })
  const drop = $derived(actions.available('task.drop-check'))
</script>

{#if checks.length > 0}
  <Panel title="Checks added by reviews" count={checks.length} collapsible collapsed={checks.length > 3} testid="reviewer-checks">
    <p class="explain">
      Each review that found a case the change gets wrong added a check for it. Every later try has to pass them
      as well as the task's own check. Dropping a check removes it from this task; tries already finished keep
      their results.
    </p>
    {#each grouped as [round, list] (round)}
      <!-- With no review on file there are no rounds to tell apart: no heading at all. -->
      {#if round !== null}
        <h3>{`Added after try ${round}`}</h3>
      {:else if grouped.length > 1}
        <h3>Added by a review that is not on file</h3>
      {/if}
      <ul>
        {#each list as check (check.id)}
          <li data-testid="reviewer-check" data-check={check.id}>
            <div class="line">
              <span class="id">{check.id}</span>
              {#if check.acceptance !== null && view.task.acceptance[check.acceptance] !== undefined}
                <span class="guards">guards statement {check.acceptance + 1}: {view.task.acceptance[check.acceptance]}</span>
              {/if}
              <code class="cmd" title={check.cmd}>{check.cmd}</code>
              {#if drop !== null}
                <CommandButton
                  projectId={projectId}
                  action="task.drop-check"
                  params={{ taskId: view.task.id, checkId: check.id }}
                  spec={drop}
                  label="Drop"
                  size="sm"
                  variant="quiet"
                  consequence={`Later tries of ${view.task.id} will no longer have to pass ${check.id}.`}
                  testid="drop-check"
                />
              {/if}
            </div>
            {#if check.cmd.length > 100 || check.cmd.includes('\n')}
              <details>
                <summary>Its whole command</summary>
                <pre>{check.cmd}</pre>
              </details>
            {/if}
          </li>
        {/each}
      </ul>
    {/each}
  </Panel>
{/if}

<style>
  .explain {
    margin: 0 0 var(--sp-2);
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  h3 {
    margin: var(--sp-2) 0 var(--sp-1);
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2);
  }
  .id {
    font-family: var(--mono);
    font-weight: var(--fw-strong);
  }
  .cmd {
    flex-basis: 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--mono);
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .guards {
    color: var(--text-dim);
    flex: 1;
    min-width: 12rem;
  }
  summary {
    cursor: pointer;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  pre {
    margin: var(--sp-1) 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: var(--fs-12);
  }
</style>
