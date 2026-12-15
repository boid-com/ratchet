<script lang="ts">
  import type { Preview } from '@ratchet-ui/shared'
  import { projectHref } from '../../router.ts'
  import type { Catalogue } from '../work/catalogue.svelte.ts'
  import { FeedbackStore, followFeedback } from './feedback.svelte.ts'
  import PreviewTile from './PreviewTile.svelte'
  import { PreviewsStore } from './previews.svelte.ts'
  import PreviewViewer from './viewers/PreviewViewer.svelte'

  /**
   * What there is to look at on a version that is not a move of the finished-work branch (REV-2), or that a
   * preview presented for review was made on (the starting point of a discovery project, NOW-2): its previews,
   * viewable and open to comment. A link may name the preview to open (`preview`) or the presentation whose
   * previews to show (`presentation`).
   */
  let {
    project,
    commit,
    presentation = null,
    wanted = null,
    catalogue = null,
    onTimeline,
  }: {
    project: string
    commit: string | null
    presentation?: string | null
    wanted?: string | null
    catalogue?: Catalogue | null
    /** The project has finished versions to go back to. */
    onTimeline: boolean
  } = $props()

  const store = $derived(new PreviewsStore(project))
  const feedback = $derived(new FeedbackStore(project, commit ? { commit } : {}))
  let open = $state<Preview | null>(null)
  const shown = $derived(
    store.previews.filter((p) => presentation === null || p.discovery?.presentation === presentation),
  )
  const element = $derived(shown.find((p) => p.discovery)?.discovery?.element ?? null)

  $effect(() => {
    const s = store
    open = null
    void s.load(commit).then(() => {
      if (s !== store) return
      const list = s.previews.filter((p) => presentation === null || p.discovery?.presentation === presentation)
      open = list.find((p) => p.id === wanted) ?? list.find((p) => p.kind !== 'build') ?? list[0] ?? null
    })
  })
  followFeedback(() => feedback)
</script>

<section class="version" data-testid="review-version" data-commit={commit ?? ''}>
  {#if store.status === 'ready' && shown.length === 0}
    <p class="notice" role="status" data-testid="review-unknown">
      {#if commit}
        This project’s finished work has no version {commit.slice(0, 12)}, and nothing to look at was made on it.
      {:else}
        Nothing to look at was presented with this link.
      {/if}
      {#if onTimeline}<a href={projectHref(project, 'review')}>See the finished work</a>{/if}
    </p>
  {:else if shown.length > 0}
    <header>
      <h2>
        {#if element}Presented for review: {element}{:else}Version {commit?.slice(0, 8)}{/if}
      </h2>
      <p class="dim">
        {#if commit}Made on version <span class="mono">{commit.slice(0, 8)}</span>, which is not a move of the
          finished work (for example the starting point).{:else}Not bound to a version.{/if}
        {#if onTimeline}<a href={projectHref(project, 'review')}>See the finished work</a>{/if}
      </p>
    </header>
    <div class="tiles" data-testid="preview-tiles">
      {#each shown as preview (preview.id)}
        <PreviewTile {preview} {store} selected={open?.id === preview.id} onopen={() => (open = preview)} />
      {/each}
    </div>
    {#if open}{#key open.id}<PreviewViewer preview={open} {store} {feedback} {catalogue} />{/key}{/if}
  {:else if store.status === 'error'}
    <p class="error" role="alert">{store.error}</p>
  {/if}
</section>

<style>
  .version {
    display: grid;
    gap: var(--sp-3);
    padding: var(--sp-4);
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
  }
  header p {
    margin: var(--sp-1) 0 0;
  }
  .dim {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .mono {
    font-family: var(--mono);
  }
  .notice {
    color: var(--warn);
    font-size: var(--fs-13);
    margin: 0;
  }
  .error {
    color: var(--bad);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--sp-2);
  }
</style>
