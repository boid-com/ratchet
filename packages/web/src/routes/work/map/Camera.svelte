<script lang="ts">
  import { useSvelteFlow, type Viewport } from '@xyflow/svelte'

  /**
   * Moves the map's view through the canvas's own pan and zoom. Writing the bound viewport only redraws: the
   * canvas's gesture handling keeps its own idea of the view, so the next drag or wheel would jump back.
   */
  const flow = useSvelteFlow()

  export function go(next: Viewport): void {
    void flow.setViewport(next)
  }
</script>
