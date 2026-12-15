<script lang="ts">
  import { type OtherLimit, type RatchetLine, READONLY_LIMIT_WORDS, withRatchetLine } from '@ratchet-ui/shared'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../router.ts'
  import { valueWords } from './format.ts'
  import Histogram from './Histogram.svelte'

  /**
   * The time limits shown but not changed here (F27, SET-1), each with what was observed against it: the
   * reviews from the journal, the runs of the full suite this server timed, the workers the run monitor
   * stopped. Where nothing was observed, it says why.
   */
  let {
    limits,
    projectId,
    ratchetLine = null,
  }: {
    limits: readonly OtherLimit[]
    projectId: string
    /** The project's own Ratchet line, which the command to copy starts with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
  } = $props()

  /** Why the full suite's times come from this server: Ratchet keeps none for these runs. */
  const SUITE_UNRECORDED =
    'Ratchet records no length for a baseline or batched run, so only the runs this server saw running are timed.'
</script>

<Panel
  title="Other time limits"
  subtitle="Shown, not changed here: they bound what a check or the run monitor may do."
  testid="other-limits"
>
  <ul class="limits">
    {#each limits as limit (limit.key)}
      {@const testid = `limit-${limit.key.replaceAll('.', '-')}`}
      <li data-testid={testid}>
        <div class="name">
          <span class="label">{READONLY_LIMIT_WORDS[limit.key]}</span>
          <code class="key">{limit.key}</code>
        </div>
        <div class="body">
          <span>In force: {valueWords('seconds', limit.seconds)}</span>
          {#if limit.observed !== null}
            <Histogram distribution={limit.observed} limit={limit.seconds} testid="{testid}-observed" />
          {/if}
          {#if limit.key === 'project.regression.timeoutSec'}
            <span class="dim" data-testid="limit-suite-times">
              {#if limit.observed !== null && limit.timedSince !== null}
                Timed by this server, which has watched since <LocalTime at={limit.timedSince} />. {SUITE_UNRECORDED}
              {:else if limit.timedSince !== null}
                No run of the full suite has ended since <LocalTime at={limit.timedSince} />, when this server began
                watching. {SUITE_UNRECORDED}
              {:else}
                This server keeps no history of this project, so it has timed no run of the full suite. {SUITE_UNRECORDED}
              {/if}
            </span>
          {:else if limit.observed === null && limit.stopped !== null}
            <span class="dim" data-testid="{testid}-stopped">
              {#if limit.stopped.count === 0}
                No worker was stopped for this in the journal read here.
              {:else}
                Stopped {limit.stopped.count === 1 ? 'one worker' : `${limit.stopped.count} workers`} for this{#if limit.stopped.last}; the last:
                  <a href={pathOf('p', projectId, 'tasks', limit.stopped.last.taskId)}>{limit.stopped.last.taskId}</a>
                  try {limit.stopped.last.attempt}, <RelativeTime at={limit.stopped.last.at} />{/if}.
              {/if}
            </span>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
  <p class="dim" data-testid="other-limits-command">
    Change them with <code>{withRatchetLine('ratchet config set <key> <seconds>', ratchetLine)}</code>.
  </p>
</Panel>

<style>
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  code {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .limits {
    margin: 0 0 var(--sp-2);
    padding: 0;
    list-style: none;
  }
  .limits li {
    display: grid;
    grid-template-columns: minmax(200px, 1fr) minmax(0, 2fr);
    gap: var(--sp-2) var(--sp-4);
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  .limits li:first-child {
    border-top: 0;
  }
  .limits .name,
  .limits .body {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    min-width: 0;
    font-size: var(--fs-13);
  }
  .limits .label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-14);
  }
  .limits .key {
    color: var(--text-faint);
  }
  @media (max-width: 699px) {
    .limits li {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
