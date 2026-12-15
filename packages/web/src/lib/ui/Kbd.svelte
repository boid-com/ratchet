<script lang="ts">
  /** A keyboard shortcut: `<Kbd keys={['Ctrl', 'K']} />`. */
  let { keys }: { keys: string[] } = $props()
</script>

<span class="combo">
  {#each keys as key, i (i)}<kbd>{key}</kbd>{/each}
</span>

<style>
  .combo {
    display: inline-flex;
    gap: 2px;
  }
  kbd {
    display: inline-block;
    min-width: 20px;
    padding: 0 5px;
    border: 1px solid var(--border-strong);
    border-bottom-width: 2px;
    border-radius: 4px;
    background: var(--surface-2);
    color: var(--text-dim);
    font-family: var(--font);
    font-size: var(--fs-12);
    line-height: 18px;
    text-align: center;
  }
</style>
