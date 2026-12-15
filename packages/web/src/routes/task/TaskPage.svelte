<script lang="ts">
  import { useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import HeldNote from '../../lib/standing/HeldNote.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import UsagePanel from '../../lib/usage/UsagePanel.svelte'
  import type { ViewProps } from '../../router.ts'
  import GuidancePanel from './guidance/GuidancePanel.svelte'
  import ReviewerChecks from './ReviewerChecks.svelte'
  import TaskActions from './TaskActions.svelte'
  import TaskHeader from './TaskHeader.svelte'
  import TaskTimeline from './TaskTimeline.svelte'
  import TryLadder from './TryLadder.svelte'
  import TryPanel, { type TryTab } from './TryPanel.svelte'
  import { useTaskRuns } from './task-runs.svelte.ts'
  import { useTask } from './task-store.svelte.ts'
  import { selectedTry } from './tries.ts'

  /** The Task page (PRODUCT §6.4, UX §5.4): `/p/:project/tasks/:task?try=N&tab=…`. */
  let { params }: ViewProps = $props()

  /** How often a running try's runs are read again. */
  const RUNS_REFRESH_MS = 5000
  const projectId = $derived(params.project ?? '')
  const taskId = $derived(params.task ?? '')
  const store = useTask(
    () => projectId || null,
    () => taskId || null,
  )
  const project = useProject(() => projectId || null)
  const view = $derived(store.current?.view ?? null)
  /** While a try runs, its runs change without the tries changing (its worker starts, ends; a review starts). */
  let pulse = $state(0)
  const anyRunning = $derived(view?.attempts.some((attempt) => attempt.running) === true)
  $effect(() => {
    if (!anyRunning) return
    const timer = setInterval(() => pulse++, RUNS_REFRESH_MS)
    return () => clearInterval(timer)
  })
  /**
   * Runs are fetched again whenever the tries change (a new try, a new step, a try that ends), the task does
   * (guidance delivered to a running worker marks its run as guided; the task's record changes with it), and
   * every few seconds while one runs.
   */
  const runs = useTaskRuns(
    () => projectId,
    () => taskId,
    () =>
      `${view?.task.updatedAt}|${view?.attempts.map((attempt) => `${attempt.n}:${attempt.running}:${attempt.step}:${attempt.outcome}`).join(',')}|${anyRunning ? pulse : 0}`,
  )

  const askedTry = $derived.by(() => {
    const value = nav.query.get('try')
    return value !== null && /^\d+$/.test(value) ? Number(value) : null
  })
  const current = $derived(view === null ? null : selectedTry(view.attempts, askedTry))
  const tab = $derived.by((): TryTab => {
    const value = nav.query.get('tab')
    if (value === 'conversation' || value === 'result' || value === 'change' || value === 'brief' || value === 'files')
      return value
    return current?.running ? 'conversation' : 'result'
  })

  function choose(n: number, nextTab: TryTab = tab): void {
    const query = new URLSearchParams(nav.search)
    query.set('try', String(n))
    query.set('tab', nextTab)
    nav.navigate(`${nav.pathname}?${query}`, { replace: true })
  }
</script>

<div class="page" data-testid="task-page">
  {#if store.current === null || (view === null && store.current.error === null && store.current.ended === null)}
    <div class="pad"><Skeleton lines={8} label="Reading the task" /></div>
  {:else if view === null}
    <div class="pad">
      <ErrorState
        title="This task cannot be shown"
        message={store.current.ended ?? store.current.error ?? undefined}
        hint="The page keeps listening and shows the task as soon as the server sends it."
      />
    </div>
  {:else}
    <TaskHeader {view} project={project.current} {projectId} />
    {@const summary = project.current?.tasks.get(view.task.id)}
    {@const mode = project.current?.project?.mode}
    <!-- RS-4 (lane E): a task held while the rest of the run goes on (S5, S6): why, and what ends it. -->
    {#if summary?.held}<HeldNote held={summary.held} project={projectId} />{/if}
    <div class="operate">
      <GuidancePanel {projectId} {view} />
    {#if summary !== undefined && project.current !== null && mode !== undefined}
      {#key view.task.id}
        <TaskActions
          {projectId}
          {mode}
          task={summary}
          tasks={[...project.current.tasks.values()]}
          running={view.attempts.find((attempt) => attempt.running) ?? null}
          runOrder={project.current.runOrder?.entries ?? []}
          forbidden={[project.current.project?.repo ?? '', project.current.project?.stateDir ?? ''].filter(Boolean)}
        />
      {/key}
    {/if}
    </div>
    <ReviewerChecks {view} {projectId} mode={project.current?.project?.mode ?? null} />
    <div class="panes">
      <TryLadder attempts={view.attempts} {runs} selected={current?.n ?? null} onselect={(n) => choose(n)} />
      {#if current !== null}
        <TryPanel
          {projectId}
          task={view.task}
          attempt={current}
          previous={view.attempts.find((attempt) => attempt.n === current.n - 1) ?? null}
          next={view.attempts.find((attempt) => attempt.n === current.n + 1) ?? null}
          {runs}
          {tab}
          ontab={(next) => choose(current.n, next)}
        />
      {:else}
        <p class="none" data-testid="task-no-tries">No try has started yet.</p>
      {/if}
    </div>
    <TaskTimeline {view} {projectId} />
    <UsagePanel {projectId} runs={runs.runs} views={['role']} collapsed testid="task-usage" />
  {/if}
</div>

<style>
  .page {
    max-width: var(--content-max);
    padding: var(--sp-8);
    margin-inline: auto;
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    min-height: 100%;
  }
  .pad {
    padding: var(--sp-4) 0;
  }
  .operate {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-4);
    align-items: start;
  }
  .operate > :global(.guidance) {
    flex: 2 1 420px;
    min-width: 0;
  }
  .operate > :global(.panel) { flex: 1 1 300px; }
  .operate > :global(.observed) { flex-basis: 100%; }
  .panes {
    display: grid;
    grid-template-columns: minmax(240px, 320px) minmax(0, 1fr);
    gap: var(--sp-4);
    align-items: start;
  }
  .none {
    color: var(--text-dim);
  }
  @media (max-width: 900px) {
    .page {
      padding: var(--sp-3);
    }
    .panes {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
