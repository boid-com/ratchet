<script lang="ts">
  import AgentText from '../../lib/ui/AgentText.svelte'
  import Button from '../../lib/ui/Button.svelte'

  /**
   * A note's text, cut at a few lines while it is long, with a button that shows the rest and hides it again.
   * Whether the cut hides anything is measured, not guessed: how much fits in those lines depends on the width.
   */
  let { text, lines = 8 }: { text: string; lines?: number } = $props()

  let open = $state(false)
  let cut = $state(false)
  let box = $state<HTMLElement | null>(null)

  $effect(() => {
    if (box === null || open) return
    void text
    const inner = box.querySelector<HTMLElement>('.plain, .md')
    if (inner === null) return
    const measure = () => {
      cut = inner.scrollHeight > inner.clientHeight + 1
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  })
</script>

<div class="note-text" bind:this={box}>
  <AgentText {text} markdown clamp={open ? undefined : lines} />
  {#if cut || open}
    <Button size="sm" variant="quiet" aria-expanded={open} onclick={() => (open = !open)} data-testid="note-more">
      {open ? 'Show less' : 'Show the whole note'}
    </Button>
  {/if}
</div>

<style>
  .note-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--sp-1);
    min-width: 0;
    width: 100%;
  }
</style>
