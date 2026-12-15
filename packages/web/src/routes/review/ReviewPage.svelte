<script lang="ts">
  import { useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import type { ViewProps } from '../../router.ts'
  import { projectHref } from '../../router.ts'
  import { useCatalogue } from '../work/catalogue.svelte.ts'
  import { useReview } from '../work/review.svelte.ts'
  import CaptureRecipePanel from './CaptureRecipePanel.svelte'
  import EntryView from './EntryView.svelte'
  import { entriesBetween, entryWords, taskTitles } from './entries.ts'
  import { countWithSomething, newestWithSomething, ONLY_PREVIEWS, openingVersion } from './opening.ts'
  import PreviewReachNotice from './PreviewReachNotice.svelte'
  import { usePastTimeline } from './past-timeline.svelte.ts'
  import SetAsideWork from './SetAsideWork.svelte'
  import VersionStrip from './VersionStrip.svelte'
  import VersionView from './VersionView.svelte'

  /**
   * Review (PRODUCT §6.7, UX §5.6): the timeline of the finished-work branch, one entry per move, with a
   * scrubber; the selected entry's previews and acknowledgement; compare two entries side by side. Opened
   * without a version, it shows the newest version with something to look at (F-FU1).
   */
  let { params }: ViewProps = $props()

  const project = $derived(params.project ?? '')
  const review = useReview(() => project || null)
  const catalogue = useCatalogue(() => project || null)
  const live = useProject(() => project || null)
  const store = $derived(review.current)
  // In history mode (`?at=`) the timeline as it was at that moment: later versions, suite results and
  // take-backs had not happened (REV-8).
  const past = usePastTimeline(
    () => project || null,
    () => nav.at,
  )
  const entries = $derived(
    nav.at === null ? (store?.data?.timeline.entries ?? []) : (past.current.timeline?.entries ?? []),
  )
  const tasks = $derived(taskTitles(store?.data?.graph ?? null))
  /** RS-4, S7: work no task made, set aside on its branch (at the moment looked at, in history mode). */
  const foreign = $derived(live.current?.runState?.foreign ?? [])

  const find = (commit: string | null | undefined) =>
    commit ? entries.findIndex((e) => e.to === commit || (commit.length >= 7 && e.to.startsWith(commit))) : -1
  // Opened without a version: the newest with something to look at (in the past, the newest then).
  const opening = $derived(openingVersion(entries))
  const selected = $derived.by(() => {
    const at = find(params.commit ?? pinned?.commit)
    return at >= 0 ? at : opening.index
  })
  const compared = $derived(find(nav.query.get('compare')))

  /**
   * A link may name a version that is not a move of the finished work (the starting point a preview was made
   * on), a preview to open (`?preview=`) or a presentation for review (`?presentation=`, NOW-2): those open in
   * a version view of their own.
   */
  const presentation = $derived(nav.query.get('presentation'))
  const wantedPreview = $derived(nav.query.get('preview'))
  const offTimeline = $derived(
    (params.commit !== undefined && find(params.commit) < 0) || (params.commit === undefined && presentation !== null),
  )

  // Opened without a version, the page shows the version it opened on and stays on it: a version that arrives
  // later is a new mark on the strip, not a change of what is being looked at (and acknowledged) under the
  // pointer. The pin is held here, not written into the address: changing route re-creates the page and loses
  // what was being typed on it (lane F's recipe draft).
  let pinned = $state<{ key: string; commit: string } | null>(null)
  $effect(() => {
    const first = entries[opening.index]?.to
    const key = `${project}|${nav.at ?? ''}`
    if (params.commit || !first || pinned?.key === key) return
    pinned = { key, commit: first }
  })

  // What the opening passed over (F-FU1): the versions newer than the one shown when the address names none.
  const newer = $derived(params.commit === undefined && selected >= 0 ? entries.slice(selected + 1) : [])
  const newerWithSomething = $derived(countWithSomething(newer))
  // For a version with nothing to look at: the newest one that has something.
  const newestToLook = $derived.by(() => {
    const index = newestWithSomething(entries)
    const entry = entries[index]
    if (!entry || index === selected) return null
    return { href: href(index, null), title: entryWords(entry, tasks).title, taskId: entry.taskId }
  })

  // Links keep the moment being looked at (`?at=`), the comparison and the choice of versions on the strip.
  const href = (index: number, compare: number | null = compared >= 0 ? compared : null) => {
    const entry = entries[index]
    const query = new URLSearchParams()
    if (nav.at) query.set('at', nav.at)
    const other = compare !== null ? entries[compare]?.to : undefined
    if (other) query.set('compare', other)
    if (nav.query.get('only') === ONLY_PREVIEWS) query.set('only', ONLY_PREVIEWS)
    return `${projectHref(project, `review/${entry?.to ?? ''}`)}${query.size ? `?${query}` : ''}`
  }
  function go(index: number, compare?: number | null): void {
    if (index >= 0 && index < entries.length) nav.navigate(href(index, compare), { replace: true })
  }
</script>

<div class="review" data-testid="review-page">
  <header>
    <h1>Review</h1>
    <!-- Keep the opening notice in the header so dismissing it does not
         move the selected version under a reader's pointer. -->
    {#if newer.length > 0 && !offTimeline}
      <p class="skipped" data-testid="review-skipped">
        {#if newerWithSomething === 0}
          {newer.length} newer {newer.length === 1 ? 'version has' : 'versions have'} nothing to look at.
        {:else}
          {newer.length} newer {newer.length === 1 ? 'version' : 'versions'}, {newerWithSomething} with something to look at.
        {/if}
        <a href={href(entries.length - 1)} data-testid="review-skipped-newest">Show the newest</a>
      </p>
    {:else if entries.length > 0}
      <p class="sub">{entries.length} {entries.length === 1 ? 'version' : 'versions'} · Newest on the right</p>
    {/if}
  </header>

  <PreviewReachNotice />
  {#if foreign.length > 0}<SetAsideWork {foreign} {project} />{/if}

  {#if store === null || (store.status === 'loading' && store.data === null) || (nav.at !== null && past.current.status === 'loading')}
    <div class="pad"><Skeleton lines={6} label="Loading the timeline" /></div>
  {:else if nav.at !== null && past.current.status === 'error'}
    <div class="pad">
      <ErrorState title="The timeline of that moment could not be loaded" message={past.current.error ?? 'Unknown error'} />
    </div>
  {:else if store.status === 'error' && store.data === null}
    <div class="pad">
      <ErrorState title="The timeline could not be loaded" message={store.error ?? 'Unknown error'} hint="The page keeps listening." />
    </div>
  {:else if offTimeline}
    <VersionView
      {project}
      commit={params.commit ?? null}
      {presentation}
      wanted={wantedPreview}
      catalogue={catalogue.current}
      onTimeline={entries.length > 0}
    />
  {:else if entries.length === 0}
    <div class="pad">
      {#if nav.at !== null}
        <EmptyState title="Nothing finished at this moment" icon="review">
          <p>Ratchet had not yet accepted a task or merged your main branch in at the moment you are looking at.</p>
        </EmptyState>
      {:else}
        <EmptyState title="Nothing finished yet" icon="review">
          <p>Accepted work and updates from the main branch will appear here for review.</p>
        </EmptyState>
      {/if}
    </div>
  {:else}
    {#if nav.at !== null}
      <!-- The timeline of that moment (REV-8); previews are read as they are now. The moment is kept in every link. -->
      <p class="notice present" data-testid="review-shows-present">
        The finished work as it was at this moment: later versions, suite results and take-backs are not shown. Previews are as they are now.
      </p>
    {/if}
    <VersionStrip {entries} {tasks} {selected} {compared} {href} {go} />
    {#if compared >= 0 && compared !== selected}
      {@const between = entriesBetween(entries, selected, compared)}
      <div class="compare" data-testid="review-compare">
        <div class="side"><EntryView {project} {entries} index={Math.min(selected, compared)} {tasks} compact /></div>
        <div class="side"><EntryView {project} {entries} index={Math.max(selected, compared)} {tasks} compact /></div>
      </div>
      <section class="between" data-testid="compare-between">
        <h2>Between these versions</h2>
        <ol>
          {#each between as entry (entry.seq)}
            <li>{entryWords(entry, tasks).title} <span class="dim">({entryWords(entry, tasks).detail})</span></li>
          {/each}
        </ol>
      </section>
    {:else}
      <div class="single">
        <!-- One view per version: what was opened, typed or about to be confirmed on one stays with it. -->
        {#key entries[selected]?.to}
          <EntryView
            {project}
            {entries}
            index={selected}
            {tasks}
            catalogue={catalogue.current}
            wanted={{ preview: wantedPreview, presentation }}
            look={{ any: opening.any, newest: newestToLook }}
          />
        {/key}
      </div>
    {/if}
  {/if}
  {#if store?.data && nav.at === null}
    <!-- The capture recipe (lane F, E8): previews of each new version made on this machine. -->
    <CaptureRecipePanel
      {project}
      operate={live.current?.project?.mode === 'operate'}
      version={entries.map((entry) => `${entry.to}:${entry.capture?.state ?? ''}`).join(',')}
    />
  {/if}
</div>

<style>
  .review {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    padding: var(--sp-6);
    max-width: var(--content-max);
    margin-inline: auto;
    min-width: 0;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2) var(--sp-4);
    align-items: baseline;
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
    font-weight: var(--fw-strong);
  }
  h2 {
    margin: 0 0 var(--sp-2);
    font-size: var(--fs-14);
  }
  .sub,
  .dim {
    color: var(--text-dim);
    margin: 0;
  }
  .pad {
    max-width: 720px;
  }
  .compare {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-4);
  }
  .side,
  .single {
    min-width: 0;
  }
  .between ol {
    margin: 0;
    list-style: decimal;
    padding-left: var(--sp-6);
  }
  @media (max-width: 700px) {
    .review { padding: var(--sp-3); }
    .compare {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .notice {
    margin: var(--sp-3) var(--sp-4) 0;
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .notice.present {
    color: var(--text-dim);
  }
  .skipped {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .skipped a {
    text-decoration: underline;
  }
</style>
