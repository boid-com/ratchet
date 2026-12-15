<script lang="ts">
  import type { Preview } from '@ratchet-ui/shared'
  import { projectHref } from '../../router.ts'
  import PreviewTile from './PreviewTile.svelte'
  import { PreviewsStore } from './previews.svelte.ts'
  import PreviewViewer from './viewers/PreviewViewer.svelte'

  /**
   * What there is to look at from one task, or one try of it (REV-2). Previews of work that joined the branch
   * are on that version's Review entry; previews of a try whose work never joined (a withdrawn task's
   * recorded clips) have no entry, so they open here.
   */
  let { project, taskId, attempt = null }: { project: string; taskId: string; attempt?: number | null } = $props()

  const store = $derived(new PreviewsStore(project))
  let open = $state<Preview | null>(null)
  $effect(() => {
    const s = store
    open = null
    void s.load(null, taskId)
  })
  const mine = $derived(store.previews.filter((p) => attempt === null || p.attempt === attempt))
  const loose = $derived(mine.filter((p) => p.commit === null))
  const versions = $derived.by(() => {
    const counts = new Map<string, number>()
    for (const p of mine) if (p.commit) counts.set(p.commit, (counts.get(p.commit) ?? 0) + 1)
    return [...counts]
  })
</script>

{#if mine.length > 0}
  <section class="previews" aria-label="Previews" data-testid="task-previews">
    <h4>To look at</h4>
    {#each versions as [commit, count] (commit)}
      <p>
        <a href={projectHref(project, `review/${commit}`)} data-testid="task-previews-version"
          >{count} {count === 1 ? 'preview' : 'previews'} on version {commit.slice(0, 8)}</a
        >
      </p>
    {/each}
    {#if loose.length > 0}
      <p class="dim">From work that never joined the finished branch:</p>
      <div class="tiles">
        {#each loose as preview (preview.id)}
          <PreviewTile {preview} {store} selected={open?.id === preview.id} onopen={() => (open = preview)} />
        {/each}
      </div>
      {#if open}{#key open.id}<PreviewViewer preview={open} {store} />{/key}{/if}
    {/if}
  </section>
{/if}

<style>
  .previews {
    display: grid;
    gap: var(--sp-2);
    margin-top: var(--sp-3);
  }
  h4 {
    margin: 0;
    font-size: var(--fs-14);
  }
  p {
    margin: 0;
  }
  .dim {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: var(--sp-2);
  }
</style>
