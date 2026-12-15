<script lang="ts">
  import { type AgentRun, SOURCE_KIND_WORDS } from '@ratchet-ui/shared'
  import Duration from '../ui/Duration.svelte'
  import RelativeTime from '../ui/RelativeTime.svelte'
  import StatePill from '../ui/StatePill.svelte'
  import { count, outcomeWords, runTitle, runtimeWords, sourceNote, usageLine } from './format.ts'

  /** The facts of a run above its transcript (AGT-1, AGT-5). */
  let {
    run,
    compact = false,
    lastSeen = null,
    unpaired = null,
  }: {
    run: AgentRun
    compact?: boolean | undefined
    /** The time of the newest event shown (its own, or when this server first saw it). */
    lastSeen?: string | null | undefined
    /** Of the command outputs shown, how many the log does not pair with their command (a Codex log). */
    unpaired?: { count: number; of: number } | null | undefined
  } = $props()

  const outcome = $derived(outcomeWords(run))
  /** In, cached and out separately: a sum would count the context re-read at every step again. */
  const tokens = $derived(usageLine(run.usage))
  const others = $derived(run.sources.filter((source) => !source.primary))
</script>

<header class="header" class:compact data-testid="transcript-header">
  <div class="title">
    <h2>{runTitle(run)}</h2>
    <StatePill tone={outcome.tone} label={outcome.label} pulse={run.status === 'running'} size="sm" testid="transcript-status" />
    {#if run.steered}<span class="steered">guided by the operator</span>{/if}
  </div>
  <dl class="facts">
    {#if runtimeWords(run) !== ''}<div><dt>Runtime</dt><dd>{runtimeWords(run)}</dd></div>{/if}
    <div><dt>Started</dt><dd><RelativeTime at={run.startedAt} fallback="not recorded" /></dd></div>
    {#if run.status === 'unknown'}
      <!-- Nobody runs it and Ratchet recorded no end: how long it took is not known; its last sign of life is. -->
      <div>
        <dt>Last sign of life</dt>
        <dd data-testid="transcript-last-seen"><RelativeTime at={lastSeen} fallback="not recorded" /></dd>
      </div>
    {:else}
      <div>
        <dt>{run.status === 'running' ? 'Running for' : 'Took'}</dt>
        <dd>
          <Duration from={run.startedAt} to={run.endedAt} seconds />
          {#if run.status === 'running' && run.limitSeconds !== null}
            <span class="faint">{`of ${Math.round(run.limitSeconds / 60)} min`}</span>
          {/if}
        </dd>
      </div>
    {/if}
    <div><dt>Tool calls</dt><dd>{run.usage.toolCalls === null ? 'not reported' : count(run.usage.toolCalls)}</dd></div>
    <div>
      <dt>Tokens</dt>
      <dd data-testid="transcript-tokens">{tokens ?? 'not reported'}</dd>
    </div>
  </dl>
  <p class="source" data-testid="transcript-source">
    {`${run.sources.some((source) => source.primary) ? 'From the ' : ''}${sourceNote(run)}`}
    {#if others.length > 0}
      <span class="faint">{`· also kept: ${others.map((source) => SOURCE_KIND_WORDS[source.kind]).join(', ')}`}</span>
    {/if}
  </p>
  {#if unpaired !== null}
    <p class="source" data-testid="transcript-unpaired-count">
      {`${unpaired.count.toLocaleString('en-US')} of the ${unpaired.of.toLocaleString('en-US')} command outputs shown are not paired with their command. Several commands ran at once, and this log says when one ends but not which: each such output lists the commands that were running.`}
    </p>
  {/if}
</header>

<style>
  .header {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  .title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
  }
  .compact h2 {
    font-size: var(--fs-14);
  }
  .steered {
    color: var(--wait);
    font-size: var(--fs-12);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-4);
    margin: 0;
    font-size: var(--fs-13);
  }
  .facts div {
    display: flex;
    gap: var(--sp-1);
  }
  dt {
    color: var(--text-faint);
  }
  dd {
    margin: 0;
  }
  .source {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .faint {
    color: var(--text-faint);
  }
</style>
