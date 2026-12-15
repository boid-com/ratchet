<script lang="ts">
  import { BaseEdge, type EdgeProps } from '@xyflow/svelte'

  /**
   * A line between two tasks: from the right of the one waited for to the left of the one waiting (or, dotted,
   * from a withdrawn task to its replacement). It leaves and arrives level, so lines into one card stay apart.
   * A line that would run along a row of cards rises over them instead, so it is not mistaken for a chain.
   */
  let { id, sourceX, sourceY, targetX, targetY, data }: EdgeProps = $props()

  const ROW = 110
  const path = $derived.by(() => {
    const dx = targetX - sourceX
    const pull = Math.max(36, Math.abs(dx) / 2)
    const level = Math.abs(targetY - sourceY) < ROW / 2 && dx > 300
    const lift = level ? Math.min(ROW * 0.9, 30 + dx * 0.04) : 0
    return `M ${sourceX} ${sourceY} C ${sourceX + pull} ${sourceY - lift}, ${targetX - pull} ${targetY - lift}, ${targetX} ${targetY}`
  })
  const kind = $derived((data as { kind?: string } | undefined)?.kind ?? 'depends-on')
</script>

<BaseEdge {id} {path} class="line {kind}" interactionWidth={0} />
