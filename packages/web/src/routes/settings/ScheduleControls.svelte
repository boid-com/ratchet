<script lang="ts">
  import { type ActionSpec, SCHEDULE_MAX_SEC, SCHEDULE_MIN_SEC } from '@ratchet-ui/shared'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import { valueWords } from './format.ts'

  /**
   * Start and stop the schedule (SET-4): Ratchet's own timer, through the queue like every action. While the
   * project has a schedule unit only Stop is offered; without one, Start with the time between cycles
   * (Ratchet's default when left empty). Both ask for confirmation with their consequence; the page follows
   * once the unit files change.
   */
  let {
    projectId,
    unit,
    start,
    stop,
    onchanged,
  }: {
    projectId: string
    /** The project's schedule unit, null when it has none. */
    unit: string | null
    start: ActionSpec | undefined
    stop: ActionSpec | undefined
    /** The schedule was started or stopped: read the settings again. */
    onchanged: () => void
  } = $props()

  let interval = $state('')
  const seconds = $derived(interval.trim() === '' ? undefined : Number(interval))
  const problem = $derived(
    seconds === undefined || (Number.isInteger(seconds) && seconds >= SCHEDULE_MIN_SEC && seconds <= SCHEDULE_MAX_SEC)
      ? null
      : `Choose whole seconds from ${SCHEDULE_MIN_SEC} to ${SCHEDULE_MAX_SEC.toLocaleString('en')} (a day).`,
  )
</script>

{#if start?.unavailableReason === 'sandbox' || stop?.unavailableReason === 'sandbox'}
  <p class="note" data-testid="schedule-sandbox">
    This is a sandbox project: its cycles are run by its test or demo, never by a timer, so the schedule is not
    offered here.
  </p>
{:else if unit !== null}
  {#if stop?.available}
    <div class="controls">
      <CommandButton {projectId} action="schedule.stop" params={{}} spec={stop}
        label="Stop the schedule"
        onresult={(command) => {
          if (command.state === 'done') onchanged()
        }}
        testid="schedule-stop"
      />
    </div>
  {/if}
{:else if start?.available}
  <div class="controls">
    <label for="schedule-interval">Start a cycle every</label>
    <input
      id="schedule-interval"
      type="number"
      inputmode="numeric"
      min={SCHEDULE_MIN_SEC}
      max={SCHEDULE_MAX_SEC}
      step="1"
      placeholder="60"
      bind:value={() => interval, (next) => (interval = String(next ?? ''))}
      aria-invalid={problem !== null}
      aria-describedby="schedule-interval-note"
      data-testid="schedule-interval"
    />
    <span class="unit">seconds{seconds !== undefined && problem === null ? ` = ${valueWords('seconds', seconds)}` : ''}</span>
    <CommandButton
      {projectId}
      action="schedule.start"
      params={seconds === undefined ? {} : { intervalSec: seconds }}
      spec={start}
      label="Start the schedule"
      variant="primary"
      disabled={problem !== null}
      onresult={(command) => {
        if (command.state === 'done') onchanged()
      }}
      testid="schedule-start"
    />
  </div>
  <p class="note" id="schedule-interval-note" class:problem={problem !== null}>
    {problem ?? 'Left empty: Ratchet’s default, a cycle a minute. A cycle that finds nothing to do ends at once.'}
  </p>
{/if}

<style>
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  input {
    width: 10ch;
    font: inherit;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-1) var(--sp-2);
    min-height: 32px;
    box-sizing: border-box;
  }
  input:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  input[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .unit,
  .note {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .note {
    margin: var(--sp-1) 0 0;
  }
  .note.problem {
    color: var(--bad);
  }
</style>
