<script lang="ts">
  import { clock } from '../format/clock.svelte.ts'
  import { formatAbsolute, formatAgo, timeOf } from '../format/time.ts'

  /** "12 min ago", updating itself; the absolute local time with its zone on hover. */
  let {
    at,
    prefix = '',
    fallback = 'unknown time',
  }: {
    at: string | number | null | undefined
    prefix?: string | undefined
    fallback?: string | undefined
  } = $props()

  const ms = $derived(timeOf(at))
</script>

{#if ms === null}
  <span class="time">{fallback}</span>
{:else}
  <time class="time" datetime={new Date(ms).toISOString()} title={formatAbsolute(ms)}
    >{prefix}{formatAgo(ms, clock.now)}</time
  >
{/if}

<style>
  .time {
    white-space: nowrap;
  }
</style>
