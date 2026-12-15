<script lang="ts">
  import type { RunHealth } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatAbsolute, formatDollars, formatDuration, formatWhen, timeOf } from '../../lib/format/time.ts'
  import Meter from '../../lib/ui/Meter.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'

  /** NOW-10: how well the run works, over the last 24 hours and overall. */
  let {
    health,
    running = [],
  }: {
    health: RunHealth
    /** When the tries running now started: the window counts them among its tries (the chart beside does not). */
    running?: readonly (string | null)[]
  } = $props()

  let window = $state<'last24h' | 'allTime'>('last24h')
  const w = $derived(health[window])
  const DAY_MS = 24 * 60 * 60 * 1000
  /** Tries running now that the window counts (`windowCounts`: a try without an end counts by its start). */
  const stillRunning = $derived(
    window === 'allTime'
      ? running.length
      : running.filter((at) => {
          const started = timeOf(at)
          return started !== null && clock.now - started < DAY_MS
        }).length,
  )
  const today = $derived(health.frontierToday)
  const suiteSince = $derived(timeOf(health.suite.since))

  const suiteWords = $derived.by(() => {
    if (health.suite.state === 'unknown') return 'not run yet'
    const since = suiteSince === null ? '' : ` since ${formatWhen(suiteSince, clock.present)}`
    return `${health.suite.state}${since}`
  })
  const count = (n: number) => n.toLocaleString('en-US')
  /**
   * Ratchet charges every call of a runner marked "frontier" and prices it as a cloud call; a scripted or a
   * local agent marked so costs nothing, and is never shown as money (F-FU2 item 4).
   */
  const priced = $derived(today.pricing.priced !== 'none')
  const others = $derived(
    today.pricing.notCloud
      .map(({ runner, kind }) => `${runner} (${kind === 'local' ? 'a local agent' : 'a scripted agent'})`)
      .join(', '),
  )
  const callsWords = $derived(
    `${count(today.calls)}${today.maxCalls !== null ? ` of ${count(today.maxCalls)}` : ''} calls${
      priced && today.usdPerHour !== null && today.usdPerHour >= 0.01
        ? ` · about ${formatDollars(Math.round(today.usdPerHour * 100) / 100)} an hour`
        : ''
    }`,
  )

  const pct = (x: number | null) => (x === null ? '–' : `${Math.round(x * 100)} %`)
  /**
   * The rate is Ratchet's (kept tries of tries a worker ran); `accepted` counts finished *tasks*, so the two
   * numbers beside it are words for what they are, never "accepted of attempts" (lane R audit NOW-10).
   */
  const finishedIn = (tasks: number, tries: number, running: number) =>
    `${tasks} ${tasks === 1 ? 'task' : 'tasks'} finished in ${tries} ${tries === 1 ? 'try' : 'tries'}${
      running > 0 ? `, ${running} still running` : ''
    }`
  const num = (x: number | null, digits = 1) => (x === null ? '–' : x.toFixed(digits))
</script>

<Panel title="Health" testid="health-stats">
  <Tabs
    tabs={[
      { id: 'last24h', label: 'Last 24 hours' },
      { id: 'allTime', label: 'Overall' },
    ]}
    bind:selected={window as string}
    label="Window"
  >
    {#snippet panel()}
      <dl class="numbers">
        <div>
          <dt>A local worker was writing code</dt>
          <dd data-testid="health-busy">
            {#if w.localBusyShare === null}<span class="unit">not measured: no local worker</span>{:else}{pct(
                w.localBusyShare,
              )}
              <span class="unit">of the time</span>{/if}
          </dd>
        </div>
        <div>
          <dt>Tries kept</dt>
          <dd data-testid="health-accept">
            {#if w.attempts === 0}<span class="unit">no tries yet</span>{:else}{pct(w.acceptRate)}
              <span class="unit">· {finishedIn(w.accepted, w.attempts, stillRunning)}</span>{/if}
          </dd>
        </div>
        <div>
          <dt>"Done" that was not</dt>
          <dd data-testid="health-false-done">{pct(w.falseDoneRate)} <span class="unit">of claims</span></dd>
        </div>
        <div>
          <dt>Tries per finished task</dt>
          <dd>{num(w.triesPerAccepted)}</dd>
        </div>
        <div>
          <dt>Stood still for a person</dt>
          <dd data-testid="health-stopped">{w.stoppedForPersonMs === 0 ? 'never' : formatDuration(w.stoppedForPersonMs)}</dd>
        </div>
        <div>
          <dt>Full test suite</dt>
          <dd data-testid="health-suite" data-state={health.suite.state}>
            <span class={health.suite.state === 'passing' ? 'ok' : health.suite.state === 'failing' ? 'bad' : 'unit'}
              title={suiteSince === null ? undefined : formatAbsolute(suiteSince)}>{suiteWords}</span
            >
          </dd>
        </div>
      </dl>
    {/snippet}
  </Tabs>
  <div class="spend" data-testid="health-spend" data-priced={today.pricing.priced}>
    {#if priced}
      <p class="label">Cloud models today <span class="unit">(estimated)</span></p>
      {#if today.maxUsd !== null}
        <Meter
          value={Math.round(today.usd * 100) / 100}
          max={today.maxUsd}
          label="Spend of today's cap"
          text={`${formatDollars(today.usd)} of ${formatDollars(today.maxUsd)}`}
        />
      {:else}
        <p>{formatDollars(today.usd)}</p>
      {/if}
      <p class="unit">{callsWords}</p>
      {#if today.pricing.priced === 'mixed'}
        <p class="unit" data-testid="health-not-cloud">
          Ratchet's estimate also prices the calls of {others} as cloud calls; they cost nothing.
        </p>
      {/if}
    {:else}
      <p class="label">Calls Ratchet counts today</p>
      {#if today.maxCalls !== null}
        <Meter
          value={today.calls}
          max={today.maxCalls}
          label="Calls of today's limit"
          text={`${count(today.calls)} of ${count(today.maxCalls)} calls`}
        />
      {:else}
        <p>{count(today.calls)} calls</p>
      {/if}
      <p class="unit" data-testid="health-not-cloud">
        By {others}: no cloud model, so they cost nothing. Ratchet counts them against its daily limit all the same.
      </p>
    {/if}
  </div>
</Panel>

<style>
  .numbers {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-3);
    margin: 0;
  }
  dt {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  dd {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  .unit {
    color: var(--text-dim);
    font-size: var(--fs-12);
    font-weight: var(--fw);
  }
  .ok {
    color: var(--ok);
  }
  .bad {
    color: var(--bad);
  }
  .spend {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: var(--sp-4);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
  }
  .label {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
</style>
