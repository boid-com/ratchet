<script lang="ts">
  import { clock } from '../format/clock.svelte.ts'
  import { formatAbsolute, formatWhen, timeOf } from '../format/time.ts'

  /** A clock time with its day when that is not today; the full time and zone on hover (PRODUCT §4, §7.9). */
  let { at, fallback = 'unknown time' }: { at: string | number | null | undefined; fallback?: string | undefined } =
    $props()

  const ms = $derived(timeOf(at))
  // The day changes rarely; read the clock at minute grain so this does not redraw every second. "Today" is
  // the real one, also on a past page (whose clock stands still at the moment shown).
  const today = $derived(Math.floor(clock.present / 60_000) * 60_000)
</script>

{#if ms === null}
  <span>{fallback}</span>
{:else}
  <time datetime={new Date(ms).toISOString()} title={formatAbsolute(ms)}>{formatWhen(ms, today)}</time>
{/if}

<style>
  time {
    white-space: nowrap;
  }
</style>
