<script lang="ts">
  import type { Feedback, FeedbackAnchor, Preview } from '@ratchet-ui/shared'
  import Button from '../../../lib/ui/Button.svelte'
  import type { Catalogue } from '../../work/catalogue.svelte.ts'
  import { previewWords } from '../evidence.ts'
  import FeedbackComposer from '../FeedbackComposer.svelte'
  import FeedbackItems from '../FeedbackItems.svelte'
  import type { FeedbackStore } from '../feedback.svelte.ts'
  import { stateWords } from '../feedback-words.ts'
  import type { PreviewsStore } from '../previews.svelte.ts'
  import { previewReach } from '../reach.svelte.ts'
  import ImageViewer from './ImageViewer.svelte'
  import type { Marker, Pin, Region } from './marks.ts'
  import SiteViewer from './SiteViewer.svelte'
  import TextViewer from './TextViewer.svelte'
  import VideoViewer from './VideoViewer.svelte'

  /**
   * Opens one preview in the viewer its kind needs (UX §5.6); anything else is offered as a download. With a
   * feedback store, the preview can be commented on (an area of an image, a moment of a video) and shows
   * what was said about it and where each item has got to (REV-5, REV-6).
   */
  let {
    preview,
    store,
    feedback = null,
    catalogue = null,
  }: {
    preview: Preview
    store: PreviewsStore
    feedback?: FeedbackStore | null
    catalogue?: Catalogue | null
  } = $props()

  const evidence = $derived(previewWords(preview))
  // Addresses live ten minutes (ruling 19). A site is given a new one before its address expires; a video
  // or a sound asks for one when loading fails and carries on from where it was.
  let renewals = $state(0)
  let resumeAt = $state(0)
  // By id: the same preview listed again (a new list object) is not a reason to load it again.
  const previewId = $derived(preview.id)
  const address = $derived(store.access(previewId, Date.now(), renewals > 0))
  $effect(() => {
    if (preview.kind !== 'site') return
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    void address
      .then((access) => {
        if (stopped) return
        const left = Date.parse(access.expiresAt) - Date.now() - 60_000
        timer = setTimeout(() => renewals++, Math.max(10_000, left))
      })
      .catch(() => {})
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  })
  let errorRenewals = 0
  function expired(at: number): void {
    // Twice at most: a file that is gone stays an error rather than a loop.
    if (errorRenewals++ >= 2) return
    resumeAt = at
    renewals++
  }

  let commenting = $state(false)
  let region = $state.raw<Region | null>(null)
  let videoTime = $state(0)
  let atTime = $state(true)
  let composerKey = $state(0)

  const items = $derived<Feedback[]>(
    (feedback?.items ?? []).filter((i) => i.anchor.kind === 'preview' && i.anchor.previewId === preview.id),
  )
  const pins = $derived<Pin[]>(
    items.flatMap((item) =>
      item.anchor.kind === 'preview' && item.anchor.region
        ? [{ id: item.id, region: item.anchor.region, ...stateWords(item) }]
        : [],
    ),
  )
  const markers = $derived<Marker[]>(
    items.flatMap((item) =>
      item.anchor.kind === 'preview' && item.anchor.time !== null
        ? [{ id: item.id, time: item.anchor.time, ...stateWords(item) }]
        : [],
    ),
  )
  const timed = $derived(preview.kind === 'video' || preview.kind === 'audio')
  const anchor = $derived<FeedbackAnchor>({
    kind: 'preview',
    previewId: preview.id,
    commit: preview.commit,
    region: preview.kind === 'image' ? region : null,
    time: timed && atTime ? Math.round(videoTime * 10) / 10 : null,
  })

  function startComment(): void {
    commenting = !commenting
    region = null
    composerKey++
  }
</script>

<figure class="viewer" data-testid="preview-viewer" data-preview={preview.id}>
  <figcaption>
    <strong>{preview.label}</strong>
    <span class="evidence {evidence.tone}" title={evidence.words} data-testid="viewer-evidence">{evidence.label}</span>
  </figcaption>
  {#if preview.kind === 'text'}
    <!-- From the interface's own origin, masked: it shows while the preview port is out of reach. -->
    <TextViewer {preview} {store} />
  {:else if previewReach.state === 'unreachable'}
    <p class="dim" data-testid="viewer-unreachable">
      This preview is served from the preview port, which this browser cannot reach now. It opens here by itself when the port
      answers.
    </p>
  {:else}
  {#key previewReach.generation}
  {#await address}
    <p class="dim">Opening…</p>
  {:then access}
    {#if preview.kind === 'image'}
      <ImageViewer
        url={access.url}
        label={preview.label}
        {pins}
        marking={commenting}
        onregion={(r) => (region = r)}
      />
    {:else if preview.kind === 'video'}
      <VideoViewer
        url={access.url}
        label={preview.label}
        bind:time={videoTime}
        {markers}
        start={resumeAt}
        onexpired={expired}
      />
    {:else if preview.kind === 'site'}
      <SiteViewer url={access.url} label={preview.label} />
    {:else if preview.kind === 'audio'}
      <audio controls src={access.url} aria-label={preview.label}></audio>
    {:else}
      <p>
        <a href={access.url} download data-testid="preview-download">Download {preview.name?.split('/').at(-1) ?? preview.label}</a>
        {#if preview.bytes !== null}<span class="dim">({Math.max(1, Math.round(preview.bytes / 1024))} KB)</span>{/if}
      </p>
    {/if}
  {:catch error}
    <p class="error" role="alert">This preview cannot be opened: {error instanceof Error ? error.message : String(error)}</p>
  {/await}
  {/key}
  {/if}
  <p class="dim small">{evidence.words}</p>
  {#if feedback}
    <div class="feedback">
      <Button size="sm" onclick={startComment} data-testid="preview-comment">
        {commenting ? 'Close the comment' : 'Comment on this preview'}
      </Button>
      {#if commenting}
        {#if preview.kind === 'image'}
          <p class="dim small" data-testid="comment-where">
            {region ? 'About the marked area.' : 'About the whole image; drag on it to mark an area.'}
          </p>
        {:else if timed}
          <label class="small"><input type="checkbox" bind:checked={atTime} data-testid="comment-at-time" /> At the moment shown ({videoTime.toFixed(1)} s)</label>
        {/if}
        {#key composerKey}
          <FeedbackComposer
            store={feedback}
            {anchor}
            previewLabel={preview.label}
            discovery={preview.discovery}
            {catalogue}
            onsent={() => void feedback?.load()}
          />
        {/key}
      {/if}
      <FeedbackItems {items} previewLabels={new Map([[preview.id, preview.label]])} />
    </div>
  {/if}
</figure>

<style>
  .viewer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    min-width: 0;
  }
  figcaption {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    align-items: center;
  }
  .evidence {
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
  }
  .dim {
    color: var(--text-dim);
  }
  .feedback {
    display: grid;
    gap: var(--sp-2);
    justify-items: start;
  }
  .feedback > :global(*) {
    justify-self: stretch;
  }
  .feedback > :global(button) {
    justify-self: start;
  }
  .small {
    font-size: var(--fs-12);
    margin: 0;
  }
  .error {
    color: var(--bad);
  }
</style>
