<script lang="ts">
  import {
    type Activity,
    IDLE_REASON_WORDS,
    IDLE_REASONS,
    type IdleReason,
    type RunOrderEntry,
    type RunState,
    type Supervisor,
    type TaskSummary,
    tryWords,
    WAIT_KIND_WORDS,
  } from '@ratchet-ui/shared'
  import { onDestroy } from 'svelte'
  import { SvelteMap } from 'svelte/reactivity'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatDuration, timeOf } from '../../lib/format/time.ts'
  import Icon from '../../lib/ui/Icon.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../router.ts'
  import ActivityLane from './ActivityLane.svelte'
  import { laneOrder, waitingTasks } from './now-model.ts'

  /**
   * NOW-4 and NOW-5: one lane per running activity, appearing and leaving with it (a lane that just ended
   * stays 5 s with how it ended). When nothing runs: the one reason, and what would change it.
   */
  let {
    projectId,
    activities,
    tasks,
    runState,
    runOrder,
    supervisor,
    building = [],
    canGuide = false,
    stalled = [],
    stalledSince = null,
    lingerMs = 5000,
  }: {
    projectId: string
    activities: Map<string, Activity>
    tasks: Map<string, TaskSummary>
    runState: RunState | null
    runOrder: RunOrderEntry[]
    supervisor: Supervisor | null
    /** Tasks whose try stopped when the supervisor stopped answering. */
    building?: TaskSummary[]
    canGuide?: boolean
    stalled?: TaskSummary[] | undefined
    stalledSince?: string | null | undefined
    lingerMs?: number | undefined
  } = $props()

  const departing = new SvelteMap<string, Activity>()
  const expiry = new Map<string, ReturnType<typeof setTimeout>>()
  let previous = new Map<string, Activity>()

  // The same activity may come back after a reconnect. Its previous exit
  // timer must not remove a later result with the same id.
  function forget(id: string): void {
    clearTimeout(expiry.get(id))
    expiry.delete(id)
    departing.delete(id)
  }
  onDestroy(() => {
    for (const timer of expiry.values()) clearTimeout(timer)
  })

  $effect(() => {
    const current = new Map(activities)
    for (const [id, activity] of previous) {
      if (current.has(id) || departing.has(id)) continue
      departing.set(id, activity)
      expiry.set(
        id,
        setTimeout(() => forget(id), lingerMs),
      )
    }
    for (const id of expiry.keys()) if (current.has(id)) forget(id)
    previous = current
  })

  const lanes = $derived(laneOrder(activities.values()))
  // A task lease and the activity feed can arrive on separate events. Account
  // for the task exactly once while the matching activity is still on its way.
  const arriving = $derived.by(() => {
    // A stale lease can survive the worker. The supervisor's idle reason takes precedence.
    if (runState?.state !== 'working' || runState.idleReason) return []
    const seen = new Set(lanes.map((item) => item.taskId))
    return building.filter((task) => !seen.has(task.id))
  })
  const sameWork = (a: Activity) => `${a.kind}|${a.taskId ?? ''}|${a.attempt ?? ''}`
  /** A task's try, whoever works on it: the worker, then its coach or its reviewer. */
  const sameTry = (a: Activity) => (a.taskId === null ? null : `${a.taskId}|${a.attempt ?? ''}`)
  const leaving = $derived.by(() => {
    const running = new Set([...activities.values()].map(sameWork))
    // A lane whose try goes on under another role has not ended (live: Ratchet drops the worker's activity
    // while the coach works on the same try).
    const tries = new Set([...activities.values()].map(sameTry).filter((key) => key !== null))
    const seen = new Set<string>()
    return laneOrder(departing.values()).filter((a) => {
      const key = sameWork(a)
      const onTry = sameTry(a)
      if (running.has(key) || seen.has(key) || (onTry !== null && tries.has(onTry))) return false
      seen.add(key)
      return true
    })
  })
  const waiting = $derived(waitingTasks(runOrder))
  const nextCycleMs = $derived(timeOf(supervisor?.schedule?.nextRunAt ?? null))
  /** The one reason: the server's idle reason, else the run state itself when it explains the stillness. */
  const reason = $derived.by((): IdleReason | null => {
    if (runState?.idleReason) return runState.idleReason
    const state = runState?.state
    return state && (IDLE_REASONS as readonly string[]).includes(state) ? (state as IdleReason) : null
  })
  const stalledMs = $derived(timeOf(stalledSince ?? null))

  function endedWords(activity: Activity): string {
    if (activity.kind !== 'worker' || activity.taskId === null) return 'finished'
    const task = tasks.get(activity.taskId)
    // The task's latest outcome is this try's only once this try is the latest and no longer runs: before
    // that it is an earlier try's (live: try 1's failure was shown under try 2).
    const recorded = task !== undefined && task.tries === activity.attempt && task.status !== 'running'
    if (!recorded || task.latestOutcome === null) return 'finished; the outcome is being recorded'
    return tryWords({ outcome: task.latestOutcome, killReason: null })
  }

  function titleOf(id: string | null): string | null {
    return id === null ? null : (tasks.get(id)?.title ?? null)
  }

  /** What a waiting task waits for, as one string (Svelte would drop the space before "(E0001)" in markup). */
  function waitWords(waitsFor: RunOrderEntry['waitsFor']): string {
    if (!waitsFor) return 'waits'
    const ids = waitsFor.taskIds.length > 0 ? `: ${waitsFor.taskIds.join(', ')}` : ''
    const detail = waitsFor.detail ? ` (${waitsFor.detail})` : ''
    return `${WAIT_KIND_WORDS[waitsFor.kind]}${ids}${detail}`
  }
</script>

<section class="current" data-testid="right-now" aria-labelledby="live-heading">
  <h2 id="live-heading">Right now</h2>
  <div data-testid="statement-building">
  {#if lanes.length > 0 || leaving.length > 0 || arriving.length > 0}
    <ul class="lanes" aria-live="polite">
      {#each lanes as activity (activity.id)}
        <ActivityLane {projectId} {activity} taskTitle={titleOf(activity.taskId)}
          canGuide={canGuide && activity.kind==='worker' && activity.taskId!==null && tasks.get(activity.taskId)?.status==='running'} />
      {/each}
      {#each arriving as task (task.id)}
        <li class="arrival"><a href={pathOf('p', projectId, 'tasks', task.id)}>{task.title || task.id}</a> · Waiting for the next update</li>
      {/each}
      {#each leaving as activity (activity.id)}
        <ActivityLane {projectId} {activity} taskTitle={titleOf(activity.taskId)} ended={endedWords(activity)} />
      {/each}
    </ul>
  {:else}
    <div class="idle" data-testid="idle">
      <p class="reason" data-testid="idle-reason" data-reason={reason ?? ''}>
        <Icon name="clock" />
        {#if reason}
          <span
            >Nothing right now because {IDLE_REASON_WORDS[reason]}{#if reason === 'stuck' && stalledMs !== null}{` (no sign of life for ${formatDuration(clock.now - stalledMs)})`}{/if}.</span
          >
        {:else}
          <span>Nothing right now.</span>
        {/if}
      </p>
      {#if stalled.length > 0}
        <p class="dim" data-testid="statement-stalled">Work stalled since the supervisor stopped answering, <RelativeTime at={stalledSince ?? null} />.</p>
        <ul class="waits" data-testid="idle-stalled">
          {#each stalled as task (task.id)}
            <li>
              <a href={pathOf('p', projectId, 'tasks', task.id)}><code>{task.id}</code> {task.title}</a>
              <span class="dim">{task.running ? `try ${task.running.n}` : 'its try'} stopped when the supervisor stopped answering</span>
            </li>
          {/each}
        </ul>
      {/if}
      {#if reason === 'nothing-eligible' && waiting.length > 0}
        <ul class="waits" data-testid="idle-waits">
          {#each waiting as entry (entry.taskId)}
            <li>
              <a href={pathOf('p', projectId, 'tasks', entry.taskId)}
                ><code>{entry.taskId}</code> {titleOf(entry.taskId) ?? ''}</a
              >
              <span class="dim" data-testid="idle-wait-words">{waitWords(entry.waitsFor)}</span>
            </li>
          {/each}
        </ul>
      {/if}
      <p class="change dim" data-testid="idle-change">
        {#if runState?.state === 'paused'}
          Work starts again when the run is resumed.
        {:else if runState?.state === 'stopped'}
          Work starts again when the run is restarted.
        {:else if nextCycleMs !== null && nextCycleMs > clock.now}
          The next cycle starts in about {formatDuration(nextCycleMs - clock.now, { seconds: true })}.
        {:else if runState?.since && reason !== 'stuck'}
          It has been like this for {formatDuration(clock.now - (timeOf(runState.since) ?? clock.now))}.
        {/if}
      </p>
    </div>
  {/if}
  </div>
</section>

<style>
  .current {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  h2 { font-size: var(--fs-16); margin-bottom: var(--sp-3); }
  .lanes, .idle {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--panel-radius);
  }
  .arrival, .idle { padding: var(--sp-4); }
  .lanes {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .idle {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .reason {
    display: flex;
    gap: var(--sp-2);
    align-items: flex-start;
    font-size: var(--fs-16);
  }
  .reason :global(svg) {
    margin-top: 4px;
    color: var(--text-dim);
  }
  .waits {
    margin: 0;
    padding-left: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--fs-13);
  }
  .waits a {
    color: var(--text);
  }
  .waits code {
    color: var(--text-dim);
  }
  .dim {
    color: var(--text-dim);
  }
  .change {
    font-size: var(--fs-13);
  }
</style>
