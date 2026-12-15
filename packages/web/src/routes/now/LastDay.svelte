<script lang="ts">
  import { SeriesSchema } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatClock } from '../../lib/format/time.ts'
  import { ApiError, api } from '../../lib/live/api.ts'
  import Panel from '../../lib/ui/Panel.svelte'
  import { daySummary, type HourBar, hourBars } from './last-day.ts'

  /**
   * Last 24 hours (UX §5.2): one column per hour, the tries that ended in it by how they ended. Read from the
   * server's history every minute; `ended` (how many tries have ended, from the live view) reads it again
   * at once when one more ends.
   */
  let { projectId, ended }: { projectId: string; ended: number } = $props()

  const REFRESH_MS = 60_000
  let bars = $state.raw<HourBar[] | null>(null)
  let missing = $state<string | null>(null)

  async function load(signal: AbortSignal): Promise<void> {
    const now = Date.now()
    const from = new Date(now - 24 * 3_600_000).toISOString()
    try {
      const series = await api.get(
        `/api/projects/${encodeURIComponent(projectId)}/series?from=${encodeURIComponent(from)}&to=${encodeURIComponent(new Date(now).toISOString())}`,
        SeriesSchema,
        signal,
      )
      bars = hourBars(series, now)
      missing = null
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      missing =
        error instanceof ApiError && error.code === 'not_found'
          ? 'This server keeps no history of this project yet.'
          : 'The history could not be read just now.'
    }
  }

  $effect(() => {
    void ended
    const controller = new AbortController()
    void load(controller.signal)
    const timer = setInterval(() => void load(controller.signal), REFRESH_MS)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  })

  const top = $derived(Math.max(1, ...(bars ?? []).map((bar) => bar.kept + bar.notKept + bar.stopped)))
  const summary = $derived(bars === null ? '' : daySummary(bars))
  const tries = $derived((bars ?? []).reduce((sum, bar) => sum + bar.kept + bar.notKept + bar.stopped, 0))
  const W = 240
  const H = 48
  const step = W / 24
  const height = (count: number) => (count / top) * (H - 2)
</script>

<Panel title="Tries in the last 24 hours" testid="last-day">
  {#if missing !== null}
    <p class="dim">{missing}</p>
  {:else if bars === null}
    <p class="dim">Reading the history…</p>
  {:else if tries === 0}
    <p class="summary quiet" data-testid="last-day-summary">{summary}</p>
  {:else}
    <svg viewBox="0 0 {W} {H}" role="img" aria-label={summary} preserveAspectRatio="none" data-testid="last-day-chart">
      {#each bars as bar (bar.at)}
        {@const x = bars.indexOf(bar) * step + 1}
        {@const kept = height(bar.kept)}
        {@const notKept = height(bar.notKept)}
        {@const stopped = height(bar.stopped)}
        <rect class="base" class:unknown={!bar.known} {x} y={H - 1} width={step - 2} height="1" />
        {#if kept > 0}<rect class="kept" {x} y={H - kept} width={step - 2} height={kept} />{/if}
        {#if notKept > 0}<rect class="not-kept" {x} y={H - kept - notKept} width={step - 2} height={notKept} />{/if}
        {#if stopped > 0}<rect class="stopped" {x} y={H - kept - notKept - stopped} width={step - 2} height={stopped} />{/if}
      {/each}
    </svg>
    <div class="axis" aria-hidden="true">
      <span>{formatClock(bars[0]?.at ?? clock.now)}</span><span>{formatClock(bars[12]?.at ?? clock.now)}</span><span
        >now</span
      >
    </div>
    <p class="summary" data-testid="last-day-summary">{summary}</p>
    <p class="legend" aria-hidden="true">
      <span><i class="kept"></i>kept</span><span><i class="not-kept"></i>not kept</span><span
        ><i class="stopped"></i>interrupted</span
      >
    </p>
  {/if}
</Panel>

<style>
  svg {
    display: block;
    width: 100%;
    height: 56px;
  }
  .base {
    fill: var(--border);
  }
  .base.unknown {
    fill: transparent;
  }
  .kept {
    fill: var(--ok);
    background: var(--ok);
  }
  .not-kept {
    fill: var(--bad);
    background: var(--bad);
  }
  .stopped {
    fill: var(--text-faint);
    background: var(--text-faint);
  }
  .axis {
    display: flex;
    justify-content: space-between;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .summary,
  .legend,
  .dim {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .summary {
    margin-top: var(--sp-2);
    color: var(--text);
  }
  .summary.quiet {
    margin-top: 0;
    color: var(--text-dim);
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-3);
    font-size: var(--fs-12);
  }
  .legend i {
    display: inline-block;
    width: 8px;
    height: 8px;
    margin-right: 4px;
    border-radius: 2px;
  }
</style>
