<script lang="ts">
  import { clock } from '../format/clock.svelte.ts'
  import { formatDuration, timeOf } from '../format/time.ts'

  /**
   * A length of time in words. Either a fixed `ms`, or `from` (and `to`): without `to` it counts up live
   * from `from` on the shared clock.
   */
  let {
    ms,
    from,
    to,
    seconds = false,
  }: {
    ms?: number | undefined
    from?: string | number | null | undefined
    to?: string | number | null | undefined
    seconds?: boolean | undefined
  } = $props()

  const value = $derived.by(() => {
    if (ms !== undefined) return ms
    const start = timeOf(from)
    if (start === null) return null
    const end = timeOf(to) ?? clock.now
    return end - start
  })
</script>

<span class="duration">{value === null ? '–' : formatDuration(value, { seconds })}</span>

<style>
  .duration {
    white-space: nowrap;
  }
</style>
