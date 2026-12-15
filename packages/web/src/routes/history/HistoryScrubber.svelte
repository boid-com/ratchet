<script lang="ts">
  import { type HistoryInfo, HistoryInfoSchema } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatAbsolute, formatDuration, formatWhen, timeOf } from '../../lib/format/time.ts'
  import { api } from '../../lib/live/api.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { projectHref } from '../../router.ts'
  import { gapAt } from './watch.ts'

  /**
   * The history control (PRODUCT REV-8, UX §5.6; lane F): pick a moment between where this server's history
   * of the project starts and now, and view every page of the project as it was then. In the past it starts at
   * the moment shown and still reaches to the real present (the page's own clock stands still there).
   */
  let { projectId }: { projectId: string } = $props()

  let info = $state.raw<HistoryInfo | null>(null)
  /** The chosen moment (epoch ms), or null until the slider is moved: the moment shown, or now. */
  let chosenMs = $state<number | null>(null)
  /** The slider was moved to its far end: the moment is now, and stays now as the clock moves. */
  let atEnd = $state(false)
  const shownMs = $derived(timeOf(nav.at))

  $effect(() => {
    const controller = new AbortController()
    info = null
    api
      .get(`/api/projects/${encodeURIComponent(projectId)}/history`, HistoryInfoSchema, controller.signal)
      .then((answer) => {
        info = answer
      })
      .catch(() => {
        // No history on this server: the control is not shown.
      })
    return () => controller.abort()
  })

  const startsMs = $derived(info?.startsAt ? Date.parse(info.startsAt) : null)
  /** How far back history reaches, in whole seconds; the slider counts seconds from where it starts. */
  const span = $derived(startsMs === null ? 0 : Math.max(0, Math.floor((clock.present - startsMs) / 1000)))
  /**
   * About 720 slider positions over the whole history, never finer than a second: an arrow key moves 30 s
   * over six hours of history, 2 min over a day (with 1-second steps it moved nothing anyone could see).
   */
  const step = $derived(Math.max(1, Math.round(span / 720)))
  /** The far end, a whole number of steps from the start (the browser rounds down to one), is now. */
  const max = $derived(Math.ceil(span / step) * step)
  /** Now: the far end of the slider, or nothing chosen in the present. The button then goes to the present. */
  const isNow = $derived(atEnd || (chosenMs === null && shownMs === null))
  const moment = $derived(isNow ? clock.present : (chosenMs ?? shownMs ?? clock.present))
  const before = $derived(Math.max(0, clock.present - moment))
  const href = $derived(projectHref(projectId, 'now', isNow ? null : new Date(moment).toISOString()))
  const gap = $derived(isNow || chosenMs === null || info === null ? null : gapAt(info.watched, chosenMs))
  // Times in the words of the rest of the interface, their day judged against the real today.
  const when = (ms: number) => formatWhen(ms, clock.present)
  const ago = $derived(isNow ? 'now' : `${formatDuration(before, { seconds: before < 600_000 })} ago`)
</script>

{#if info && startsMs !== null}
  <Panel title="Look back" subtitle={`history from ${when(startsMs)}`} testid="history-scrubber">
    {#if span < 5}
      <p class="dim">History of this project starts now; come back later to look at an earlier moment.</p>
    {:else}
      <label class="moment">
        <span class="when" data-testid="history-moment" title={formatAbsolute(moment)}>{when(moment)} · {ago}</span>
        <input
          type="range"
          min="0"
          {max}
          {step}
          value={isNow || startsMs === null ? max : Math.min(max, Math.round((moment - startsMs) / 1000 / step) * step)}
          oninput={(event) => {
            const value = Number((event.currentTarget as HTMLInputElement).value)
            atEnd = value >= max
            if (startsMs !== null) chosenMs = Math.min(clock.present, startsMs + value * 1000)
          }}
          aria-label="The moment to look at"
          aria-valuetext={`${when(moment)}, ${ago}`}
          data-testid="history-range"
        />
      </label>
      {#if gap}
        <p class="dim" data-testid="history-gap">
          This server was not running at that moment (no record between {when(gap.lastSeen)} and
          {when(gap.resumed)}); the pages show the last state it saw.
        </p>
      {/if}
      <Button href={href} variant="primary" data-testid="history-go"
        >{isNow ? 'View the project now' : 'View the project at this moment'}</Button
      >
    {/if}
  </Panel>
{/if}

<style>
  .moment {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .when {
    font-variant-numeric: tabular-nums;
  }
  input[type='range'] {
    width: 100%;
  }
  .dim {
    color: var(--text-dim);
    margin: 0 0 var(--sp-3);
  }
</style>
