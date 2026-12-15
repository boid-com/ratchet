<script lang="ts">
  import {
    ACTIVITY_ROLE_WORDS,
    type ActionName,
    type Activity,
    HOLD_WORDS,
    NOTICE_WORDS,
    REMEDY_BUTTON_WORDS,
    STANDING_ACTOR_WORDS,
    STANDING_CAUSE_WORDS,
    type Standing,
    type Supervisor,
  } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatDuration, timeOf } from '../../lib/format/time.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import { projectHref } from '../../router.ts'
  import { releaseName } from './now-model.ts'

  /** NOW-6 (is the supervisor alive, and which Ratchet) and NOW-12 (pause, resume, stop, restart). */
  let {
    projectId,
    supervisor,
    activities,
    actions,
    standing = [],
  }: {
    projectId: string
    supervisor: Supervisor
    activities: Activity[]
    actions: ActionsState
    /** The run's standing (RS-1): a hold it covers is said in its words, so the two never disagree on who acts. */
    standing?: readonly Standing[]
  } = $props()

  /** The standing that covers a hold: held, for that hold kind (a baseline hold on work no task made: `foreign`). */
  function coveredBy(kind: string): Standing | null {
    return (
      standing.find(
        (entry) =>
          entry.kind === 'held' &&
          (entry.cause.code === kind || (kind === 'baseline' && entry.cause.code === 'foreign')),
      ) ?? null
    )
  }

  const lock = $derived(supervisor.lock)
  const heartbeatAge = $derived.by(() => {
    const at = timeOf(lock?.heartbeatAt ?? null)
    return at === null ? null : Math.max(0, clock.now - at)
  })
  const lastCycleAt = $derived(timeOf(supervisor.lastCycle?.endedAt ?? supervisor.lastCycle?.startedAt ?? null))
  const schedule = $derived(supervisor.schedule)
  const nextRun = $derived(timeOf(schedule?.nextRunAt ?? null))

  /** How a cycle ended, from the journal event that closed it. */
  function endingWords(ending: string): string {
    const words: Record<string, string> = {
      idle: 'nothing to do',
      end: 'did work',
      skipped: 'skipped (paused or stopped)',
      stopped: 'stopped part-way',
      error: 'ended with an error',
    }
    return words[ending] ?? ending
  }

  const spec = (name: string) => actions.available(name as ActionName)
  const pause = $derived(spec('run.pause'))
  const resume = $derived(spec('run.resume'))
  const stop = $derived(spec('run.stop'))
  const restart = $derived(spec('run.restart'))

  /** UX §6: the stop confirmation names the agents it kills. */
  const stopConsequence = $derived.by(() => {
    const agents = activities.filter((a) => a.kind !== 'integrate')
    if (agents.length === 0) return 'No agent is running now. New work stops until you restart the run.'
    const named = agents.map((a) => {
      const started = timeOf(a.startedAt)
      const minutes = started === null ? '' : `, ${formatDuration(clock.now - started)} in`
      const task = a.taskId ? ` on ${a.taskId}` : ''
      const attempt = a.attempt !== null ? ` (try ${a.attempt}${minutes})` : minutes ? ` (${minutes.slice(2)})` : ''
      return `the ${ACTIVITY_ROLE_WORDS[a.kind]}${task}${attempt}`
    })
    const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`
    return `This stops ${agents.length} running ${agents.length === 1 ? 'agent' : 'agents'} now: ${list}. Their work in progress is discarded, and no new work starts until you restart the run.`
  })
</script>

<section class="supervisor" data-testid="supervisor" aria-label="Run controls">
  <details class="details">
    <summary data-testid="run-details">Run details</summary>
  <dl class="facts">
    <dt>Cycle</dt>
    <dd data-testid="supervisor-lock">
      {#if lock === null}
        No cycle is running.
      {:else if lock.stale}
        <span class="bad">Holds the lock with no sign of life</span>
        {#if heartbeatAge !== null}{' '}<span class="dim">(heartbeat {formatDuration(heartbeatAge)} ago)</span>{/if}
      {:else}
        {lock.mode === 'cli' ? 'A command is running' : 'A cycle is running'} <span class="dim">· process {lock.pid}{#if heartbeatAge !== null}, heartbeat {heartbeatAge < 10_000
            ? 'just now'
            : `${formatDuration(heartbeatAge, { seconds: true })} ago`}{/if}</span
        >
      {/if}
    </dd>
    {#if supervisor.lastCycle && supervisor.lastCycle.endedAt === null && lastCycleAt !== null}
      <dt>This cycle</dt>
      <dd data-testid="supervisor-cycle">
        started <LocalTime at={lastCycleAt} />
        <span class="dim">· running for {formatDuration(clock.now - lastCycleAt)} · cycle {supervisor.lastCycle.tick}</span>
      </dd>
    {:else}
      <dt>Last cycle</dt>
      <dd data-testid="supervisor-cycle">
        {#if supervisor.lastCycle && lastCycleAt !== null}
          ended <LocalTime at={lastCycleAt} /> <span class="dim">· {formatDuration(clock.now - lastCycleAt)} ago{#if supervisor.lastCycle.ending}{' '}· {endingWords(supervisor.lastCycle.ending)}{/if}</span
          >
        {:else}
          <span class="dim">none yet</span>
        {/if}
      </dd>
    {/if}
    <dt>Schedule</dt>
    <dd data-testid="supervisor-schedule">
      {#if schedule === null}
        <span class="dim">none known for this project</span>
      {:else if schedule.active === false}
        <span class="bad">not running</span> <span class="dim">· {schedule.unit}</span>
      {:else if schedule.active === true}
        running{#if nextRun !== null && nextRun > clock.now}{' '}<span class="dim">· next cycle in about {formatDuration(nextRun - clock.now, { seconds: true })}</span
          >{/if}
      {:else}
        <!-- A state that was not read is not stated (NOW-6); the cycle rows above show whether cycles come.
             Whether the timer is enabled is read from its files. -->
        a timer is installed{schedule.enabled === true ? ' and enabled' : schedule.enabled === false ? ', not enabled' : ''}
        <span class="dim">· whether it is running now is not checked here</span>
      {/if}
    </dd>
    <dt>Ratchet</dt>
    <dd data-testid="supervisor-release">
      {#if supervisor.release}<code title={supervisor.release}>{releaseName(supervisor.release)}</code>{:else}<span class="dim"
          >not recorded by the cycle ·{' '}<a href={projectHref(projectId, 'settings')}>versions in Settings</a></span
        >{/if}
    </dd>
  </dl>
  </details>

  {#if supervisor.halted || supervisor.paused || supervisor.holds.length > 0 || supervisor.notices.length > 0}
    <ul class="stops" data-testid="supervisor-stops">
      {#if supervisor.halted}
        <li class="bad">All work is stopped. The reason given: “{supervisor.halted.reason}”.</li>
      {/if}
      {#if supervisor.paused}
        <li class="warn">Paused: no new work starts until the run is resumed; work already running finishes.</li>
      {/if}
      {#each supervisor.holds as hold, i (i)}
        {@const covered = coveredBy(hold.kind)}
        <li class="warn" data-testid="supervisor-hold">
          {#if covered}New work is held: {STANDING_CAUSE_WORDS[covered.cause.code]}. {STANDING_ACTOR_WORDS[
              covered.actor.who
            ]}.{:else}New work is held: {HOLD_WORDS[hold.kind]}.{/if}
        </li>
      {/each}
      {#each supervisor.notices as notice, i (i)}
        {#if notice.kind === 'review-queue'}
          {@const waiting = /^(\d+) /.exec(notice.reason ?? '')?.[1]}
          <li class="dim" data-testid="notice-review-queue">
            {waiting
              ? `${waiting} finished ${waiting === '1' ? 'task waits' : 'tasks wait'} for you to look at ${waiting === '1' ? 'it' : 'them'}`
              : NOTICE_WORDS[notice.kind]}:{' '}<a href={projectHref(projectId, 'review')}>Review</a>.
          </li>
        {:else}
          <li class="dim">{NOTICE_WORDS[notice.kind]}.</li>
        {/if}
      {/each}
    </ul>
  {/if}

  {#if pause || resume || stop || restart}
    <div class="controls" id="run-controls" data-testid="run-controls">
      {#if supervisor.halted}
        {#if restart}<CommandButton {projectId} action="run.restart" params={{}} spec={restart} label={REMEDY_BUTTON_WORDS.unhalt} testid="run-restart" />{/if}
      {:else}
        {#if supervisor.paused}
          {#if resume}<CommandButton {projectId} action="run.resume" params={{}} spec={resume} label={REMEDY_BUTTON_WORDS.resume} variant="primary" testid="run-resume" />{/if}
        {:else if pause}
          <CommandButton {projectId} action="run.pause" params={{}} spec={pause} label="Pause" testid="run-pause" />
        {/if}
        {#if stop}
          <CommandButton
            {projectId}
            action="run.stop"
            params={{}}
            spec={stop}
            label="Stop the run"
            variant="danger"
            reasonParam="reason"
            consequence={stopConsequence}
            testid="run-stop"
          />
        {/if}
      {/if}
    </div>
  {/if}
</section>

<style>
  .supervisor {
    display: flex;
    align-items: center;
    justify-content: end;
    flex-wrap: wrap;
    gap: var(--sp-2) var(--sp-4);
    min-width: 0;
  }
  .details { min-width: 0; }
  summary {
    cursor: pointer;
    padding: var(--sp-2) 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
  }
  summary:hover { color: var(--accent); }
  .details[open] {
    order: 2;
    width: 100%;
    border-top: 1px solid var(--border);
    padding: var(--sp-1) 0;
  }
  .facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--sp-1) var(--sp-3);
    margin: 0;
    font-size: var(--fs-13);
  }
  dt {
    color: var(--text-dim);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .dim {
    color: var(--text-dim);
  }
  /* A link inside a sentence is underlined: colour alone does not tell it apart (WCAG 1.4.1). */
  .dim a {
    text-decoration: underline;
  }
  .bad {
    color: var(--bad);
  }
  .warn {
    color: var(--warn);
  }
  .stops {
    order: 3;
    width: 100%;
    margin: var(--sp-3) 0 0;
    padding-left: var(--sp-4);
    font-size: var(--fs-13);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .controls :global(.danger) {
    background: transparent;
    border-color: var(--border-strong);
    color: var(--bad);
  }
  .controls :global(.danger:hover) {
    background: var(--bad-bg);
    border-color: var(--bad);
  }
  .controls {
    scroll-margin-top: calc(var(--topbar-h) + var(--sp-3));
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  code {
    font-size: var(--fs-12);
  }
  @media (max-width: 699px) {
    .supervisor { justify-content: start; gap: var(--sp-2); }
    summary { font-size: var(--fs-12); }
  }
</style>
