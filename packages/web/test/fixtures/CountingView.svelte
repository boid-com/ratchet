<script lang="ts">
  import { onMount } from 'svelte'

  /** A page that counts how often it was mounted (RouteView's tests). */
  let { params }: { params: Record<string, string> } = $props()
  onMount(() => {
    const counter = globalThis as { routeViewMounts?: number }
    counter.routeViewMounts = (counter.routeViewMounts ?? 0) + 1
  })
</script>

<p data-testid="counting">{params.commit ?? 'none'}</p>
