<script lang="ts">
  import { ACTIVITY_ROLE_WORDS, ACTIVITY_WORDS, type Activity, placeWords, taskRunId } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { showTaskId } from '../../lib/format/task-id.ts'
  import { formatDuration, timeOf } from '../../lib/format/time.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Meter from '../../lib/ui/Meter.svelte'
  import { pathOf, projectHref } from '../../router.ts'
  import LaneSteps from './LaneSteps.svelte'

  /** One running activity (NOW-4): role and task, what it does in words, elapsed against its limit. */
  let {
    projectId,
    activity,
    taskTitle,
    canGuide = false,
    ended,
  }: {
    projectId: string
    activity: Activity
    taskTitle: string | null
    canGuide?: boolean
    /** Set for a lane that just ended: how it ended, in words. It stays a few seconds, then leaves. */
    ended?: string | null | undefined
  } = $props()

  /** Ratchet's default detail of a step, which only restates the lane's words (`regression.mjs` ensureBaseline). */
  const RATCHET_DEFAULT_DETAIL: Partial<Record<string, string>> = {
    baseline: 'running the full test suite on the current version',
  }

  const started = $derived(timeOf(activity.startedAt))
  const elapsedMs = $derived(started === null ? null : Math.max(0, clock.now - started))
  const place = $derived(placeWords(activity.where))
  const sentenceCase = (words: string) => words.charAt(0).toUpperCase() + words.slice(1)
  const role = $derived(sentenceCase(ACTIVITY_ROLE_WORDS[activity.kind]))
  /** The task and the try, each kept whole: a long task id wraps between them, never inside "try 1". */
  const ids = $derived(
    [
      activity.taskId && showTaskId(activity.taskId, taskTitle) ? activity.taskId : null,
      activity.attempt !== null ? `Attempt ${activity.attempt}` : null,
    ].filter((part): part is string => part !== null),
  )
  /** A live worker's conversation, by the id lane C gives its run (`<task>.a<try>.worker`); none in history. */
  const runId = $derived(
    activity.kind === 'worker' && activity.taskId && activity.attempt !== null && nav.at === null
      ? taskRunId(activity.taskId, activity.attempt, 'worker')
      : null,
  )
  /**
   * Ratchet's detail, unless it repeats what the lane already says: a worker's is often the task title, a
   * planner's often "planning the next tasks" (seen on the live run).
   */
  const detail = $derived.by(() => {
    const text = activity.detail?.trim() ?? ''
    if (text === '' || text === taskTitle || text === RATCHET_DEFAULT_DETAIL[activity.kind]) return null
    return text.toLowerCase() === ACTIVITY_WORDS[activity.kind].toLowerCase() ? null : text
  })
</script>

<li class="lane" class:ended={ended !== undefined && ended !== null} data-testid={`lane-${activity.id}`} data-kind={activity.kind}>
  <div class="who">
    <span class="dot" class:live={!ended} aria-hidden="true"></span>
    <span class="role">{role}</span>
    {#if ids.length > 0}<span class="ids"
        >{#each ids as part, i (part)}{#if i > 0}{' · '}{/if}<span class="part">{part}</span>{/each}</span
      >{/if}
  </div>
  <div class="what">
    {#if activity.taskId}
      <a class="task" href={projectHref(projectId,`tasks/${encodeURIComponent(activity.taskId)}`,nav.at)}>{taskTitle ?? activity.taskId}</a>
    {/if}
    {#if ended}
      <p class="doing" data-testid="lane-ended">Ended: {ended}</p>
    {:else}
      <p class="doing">{sentenceCase(ACTIVITY_WORDS[activity.kind])}{place ? ` on ${place}` : ''}</p>
      {#if detail}<p class="detail">{detail}</p>{/if}
      {#if runId}<LaneSteps {projectId} {runId} budget={activity.toolCallBudget ?? null} />{/if}
    {/if}
  </div>
  <div class="time">
    {#if canGuide && activity.taskId && nav.at===null && !ended}
      <Button icon="message" variant="primary" href={`${pathOf('p',projectId,'tasks',activity.taskId)}#guidance-text`} data-testid="guide-worker">Guide worker</Button>
    {/if}
    {#if elapsedMs !== null && activity.limitSeconds !== null && activity.limitSeconds > 0 && !ended}
      <span class="elapsed">
      Elapsed time
      <Meter
        value={Math.round(elapsedMs / 1000)}
        max={activity.limitSeconds}
        label="Elapsed of the time limit"
        text={`${formatDuration(elapsedMs, { seconds: true })} of ${formatDuration(activity.limitSeconds * 1000)}`}
      />
      </span>
    {:else if elapsedMs !== null && !ended}
      <span class="elapsed">Elapsed time {formatDuration(elapsedMs, { seconds: true })}</span>
    {/if}
  </div>
</li>

<style>
  .lane {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "role time" "work time";
    align-items: start;
    padding: var(--sp-6);
    gap: var(--sp-3) var(--sp-6);
    overflow-wrap: anywhere;
  }
  .lane:not(:first-child) { border-top: 1px solid var(--border); }
  .who {
    grid-area: role;
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    align-items: center;
    font-size: var(--fs-13);
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--mute); }
  .live { background: var(--run); }
  .role { color: var(--run); font-weight: var(--fw-strong); }
  .ids, .elapsed { color: var(--text-faint); }
  .part { white-space: nowrap; }
  .what { grid-area: work; min-width: 0; }
  .task {
    color: var(--text);
    font-size: var(--fs-20);
    letter-spacing: -0.02em;
    font-weight: var(--fw-strong);
    line-height: 1.35;
  }
  .task:hover { color: var(--accent); }
  .doing { color: var(--text-dim); }
  .task + .doing, .detail { margin-top: var(--sp-1); }
  .detail, .elapsed { font-size: var(--fs-13); }
  .time {
    grid-area: time;
    align-self: center;
    display: flex;
    align-items: end;
    flex-direction: column;
    gap: var(--sp-3);
    min-width: 0;
  }
  .time:empty { display: none; }
  .time .elapsed {
    display: grid;
    font-size: var(--fs-12);
    gap: var(--sp-1);
    text-align: right;
  }
  .time :global(.meter) { width: 165px; }
  .time :global(.track) { background: var(--border); }
  .ended .task, .ended .role { color: var(--text-dim); }
  .ended .task { font-size: var(--fs-14); }
  @media (max-width: 840px) {
    .lane {
      grid-template-areas: "role" "work" "time";
      grid-template-columns: minmax(0, 1fr);
      padding: var(--sp-4);
    }
    .task { font-size: var(--fs-16); }
    .time :global(.meter) { width: 148px; }
    .time {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      margin-top: var(--sp-1);
      flex-wrap: wrap;
    }
  }
</style>
