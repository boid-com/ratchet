<script lang="ts">
  import type { Command, IntegrationEntry, Preview, TaskNode } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import { formatClock } from '../../lib/format/time.ts'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import { AFTER_CHANGE_MS, historyStart } from '../../lib/live/past.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import { projectHref } from '../../router.ts'
  import type { Catalogue } from '../work/catalogue.svelte.ts'
  import { ackTargets, entryWords, failingSince, SUITE_SHORT, suiteWords } from './entries.ts'
  import FeedbackPanel from './FeedbackPanel.svelte'
  import { FeedbackStore, followFeedback } from './feedback.svelte.ts'
  import PreviewTile from './PreviewTile.svelte'
  import { PreviewsStore } from './previews.svelte.ts'
  import PreviewViewer from './viewers/PreviewViewer.svelte'

  /**
   * One move of the finished-work branch (REV-1, REV-2, REV-7): what it added, the full suite on it, what
   * there is to look at, and acknowledging the finished work it holds.
   */
  let {
    project,
    entries,
    index,
    tasks,
    catalogue = null,
    compact = false,
    wanted = { preview: null, presentation: null },
    look = null,
  }: {
    project: string
    entries: readonly IntegrationEntry[]
    index: number
    tasks: ReadonlyMap<string, TaskNode>
    catalogue?: Catalogue | null
    /** In compare mode: no acknowledge section. */
    compact?: boolean
    /** A preview a link asked to open: by id, or the first of a presentation for review. */
    wanted?: { preview: string | null; presentation: string | null }
    /**
     * Whether any version has something to look at, and the newest that has (when it is not this one): what
     * an empty version points to (F-FU1).
     */
    look?: { any: boolean; newest: { href: string; title: string; taskId: string | null } | null } | null
  } = $props()

  const entry = $derived(entries[index] as IntegrationEntry)
  const words = $derived(entryWords(entry, tasks))
  const suite = $derived(suiteWords(entry, entries))
  // RS38-M2: a failure that came with an earlier version (work no task made, say) is not read as this one's.
  const since = $derived(failingSince(entry, entries))
  const versionHref = (commit: string) =>
    `${projectHref(project, `review/${commit}`)}${nav.at ? `?at=${encodeURIComponent(nav.at)}` : ''}`
  const store = $derived(new PreviewsStore(project))
  let open = $state<Preview | null>(null)
  let reopened = $state(0)
  let acked = $state<string | null>(null)
  /** The tasks as they were when the person pressed Acknowledge: what is confirmed is what was seen. */
  let frozen = $state.raw<string[] | null>(null)

  // What the effects below follow: the version and how many previews it has. Not the entry object: a live
  // update of the timeline (a new version) gives every entry a new one, and the preview open here, with a
  // comment being written on it, must stay.
  const commit = $derived(entry.to)
  const previewCount = $derived(entry.previews)
  let loadedFor: string | null = null

  $effect(() => {
    const s = store
    const version = commit
    void previewCount // look again when the number of previews changes
    if (version !== loadedFor) {
      loadedFor = version
      open = null
    }
    const shown = untrack(() => open?.id ?? null)
    void s.load(version).then(() => {
      if (s !== store) return
      if (shown !== null && s.previews.some((p) => p.id === shown)) return // still listed: it stays as it is
      open =
        s.previews.find((p) => p.id === wanted.preview) ??
        s.previews.find((p) => wanted.presentation !== null && p.discovery?.presentation === wanted.presentation) ??
        // What there is to see first (a picture, a clip, a page), then anything but a download.
        s.previews.find((p) => p.kind === 'image' || p.kind === 'video' || p.kind === 'site') ??
        s.previews.find((p) => p.kind !== 'build') ??
        s.previews[0] ??
        null
    })
  })

  // Feedback on this version's previews; items still on their way are read again while the page is open.
  const feedback = $derived(new FeedbackStore(project, { commit }))
  followFeedback(() => (compact ? null : feedback))

  /** The capture recipe's run in words (lane F, E8). */
  function captureWords(capture: NonNullable<IntegrationEntry['capture']>): string {
    if (capture.state === 'queued') return 'The capture recipe will run on this version.'
    if (capture.state === 'running') return 'The capture recipe is running on this version…'
    if (capture.state === 'done')
      return `The capture recipe made ${capture.files} ${capture.files === 1 ? 'file' : 'files'} of this version.`
    return `The capture recipe failed on this version: ${capture.message ?? 'no reason given'}. Nothing waits for it.`
  }

  // The whole project just after this change, when the server's history reaches back to it (lane F, REV-8).
  let historyFrom = $state<number | null>(null)
  $effect(() => {
    void historyStart(project).then((ms) => {
      historyFrom = ms
    })
  })
  const thenHref = $derived.by(() => {
    const at = Math.min(Date.parse(entry.at) + AFTER_CHANGE_MS, Date.now())
    if (historyFrom === null || !Number.isFinite(at) || at < historyFrom) return null
    return projectHref(project, 'now', new Date(at).toISOString())
  })

  const targets = $derived(ackTargets(entries, index, tasks))
  const ackSpec = $derived(catalogue?.spec('review.acknowledge'))
  // Without a full suite there is nothing that could have passed: no warning about it.
  const unpassed = $derived(targets.filter((t) => t.suite !== 'passed' && t.suite !== 'none'))

  function done(command: Command): void {
    const ids = frozen ?? []
    acked =
      command.state === 'done' && command.result?.outcome === 'ok'
        ? `Acknowledged at ${command.finishedAt ? formatClock(Date.parse(command.finishedAt)) : 'now'}: ${ids.join(', ')}.`
        : `Not acknowledged: ${command.result?.message ?? command.state}.`
    frozen = null
  }
</script>

<section class="entry" data-testid="review-entry" data-commit={entry.to} aria-label="Version {entry.to.slice(0, 8)}">
  <header>
    <h2>{words.title}</h2>
    <p class="meta">
      {words.detail} · <RelativeTime at={entry.at} /> · <span class="mono">{entry.to.slice(0, 8)}</span>
      {#if entry.changed}· {entry.changed.files} {entry.changed.files === 1 ? 'file' : 'files'}, +{entry.changed.insertions} −{entry.changed.deletions}{/if}
      {#if entry.taskId}· <a href={projectHref(project, `tasks/${encodeURIComponent(entry.taskId)}${entry.attempt ? `?try=${entry.attempt}` : ''}`)}>open the task</a>{/if}
      {#if thenHref}· <a href={thenHref} data-testid="entry-then">the project then</a>{/if}
    </p>
    <p class="suite">
      <StatePill tone={suite.tone} label={suite.label} size="sm" /> <span data-testid="entry-suite">{suite.words}</span>
      {#if since?.entry}<a href={versionHref(since.entry.to)} data-testid="entry-suite-since">See that version</a>{/if}
    </p>
    {#if entry.kind === 'outside' && entry.outside}
      <!-- RS38-M2: work no task made, inside the finished work, as what it is. -->
      <div class="outside" role="note" data-testid="entry-outside">
        <p>
          Work no task made, {entry.outside.by === 'trust' ? 'taken onto the branch as it is by ratchet trust' : `taken onto the branch as it is (${entry.outside.by})`}:
          no task’s check and no review ran on it.
        </p>
        <ul>
          {#each entry.outside.commits as item (item.commit)}
            <li data-testid="entry-outside-commit" data-commit={item.commit}>
              <span class="mono">{item.commit.slice(0, 8)}</span>{#if item.subject}{` “${item.subject}”`}{/if}{#if item.author}{` by ${item.author}`}{/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
    {#if entry.capture}
      <!-- The capture recipe's run on this commit (lane F, E8); it never holds anything up. -->
      <p class="capture" data-testid="entry-capture" data-state={entry.capture.state}>{captureWords(entry.capture)}</p>
    {/if}
    {#if entry.takenOut}
      <p class="out" role="note" data-testid="entry-taken-out">
        Taken back out later by the full-suite run{entry.takenOut.batch !== null ? ` ${entry.takenOut.batch}` : ''}, <RelativeTime at={entry.takenOut.at} />. It will be done again.
      </p>
    {/if}
  </header>

  <div class="gallery">
    {#if store.status === 'loading' && store.previews.length === 0}
      <p class="dim">Looking for previews…</p>
    {:else if store.status === 'error'}
      <p class="error" role="alert">{store.error}</p>
    {:else if store.previews.length === 0}
      <div class="nothing" data-testid="no-previews">
        {#if look && !look.any}
          <p><strong>No previews yet.</strong></p>
          <p class="dim">
            Open the task to inspect its changes. Previews come from task evidence, a registered folder or a capture recipe.
          </p>
        {:else}
          <p><strong>No previews for this version.</strong></p>
          {#if look?.newest}
            <p>
              The newest version with something to look at:
              <a href={look.newest.href} data-testid="no-previews-newest"
                >{look.newest.title}{look.newest.taskId ? ` (${look.newest.taskId})` : ''}</a
              >
            </p>
          {:else}
            <p class="dim">
              Screenshots, clips, logs and builds appear here when a check, a capture recipe or a registered folder produces them.
            </p>
          {/if}
        {/if}
      </div>
    {:else}
      <div class="tiles" data-testid="preview-tiles">
        {#each store.previews as preview (preview.id)}
          <PreviewTile
            {preview}
            {store}
            selected={open?.id === preview.id}
            onopen={() => {
              // Choosing the open preview again reopens it, with a working address.
              if (open?.id === preview.id) reopened++
              open = preview
            }}
          />
        {/each}
      </div>
      {#if open}
        {#key `${open.id}/${reopened}`}<PreviewViewer preview={open} {store} feedback={compact ? null : feedback} {catalogue} />{/key}
      {/if}
    {/if}
  </div>

  {#if !compact && ackSpec && (frozen !== null || (ackSpec.available && targets.length > 0))}
    <div class="ack" data-testid="entry-ack">
      <h3>Ready for your review</h3>
      <ul data-testid="ack-targets">
        {#each targets as t (t.taskId)}
          <li>
            <span class="mono">{t.taskId}</span> {t.title}
            <span class="suite-state {t.suite}">{SUITE_SHORT[t.suite]}</span>
          </li>
        {/each}
      </ul>
      {#if unpassed.length > 0}
        <p class="warn" data-testid="ack-warning">
          The full suite has not passed on {unpassed.map((t) => t.taskId).join(', ')}. If it fails later, Ratchet keeps work you acknowledged.
        </p>
      {/if}
      {#if frozen === null}
        <Button
          onclick={() => {
            acked = null
            frozen = targets.map((t) => t.taskId)
          }}
          data-testid="ack-button">Acknowledge {targets.length} {targets.length === 1 ? 'task' : 'tasks'}</Button
        >
      {:else}
        <div class="confirm" role="group" aria-label="Confirm the acknowledgement" data-testid="ack-confirm">
          <p>
            Acknowledge exactly {frozen.join(', ')}? {ackSpec.consequence}
          </p>
          <CommandButton
            projectId={project}
            action="review.acknowledge"
            params={{ taskIds: frozen }}
            spec={ackSpec}
            label="Acknowledge"
            variant="primary"
            onresult={done}
            testid="ack-confirm-button"
          />
          <Button onclick={() => (frozen = null)} data-testid="ack-cancel">Cancel</Button>
        </div>
      {/if}
    </div>
  {/if}
  {#if !compact && acked}<p class="done" role="status" data-testid="ack-done">{acked}</p>{/if}
  {#if !compact}
    <div class="version-feedback">
      <FeedbackPanel {project} shared={feedback} anchor={{ kind: 'commit', commit }} {catalogue} label="Give feedback on this version" />
    </div>
  {/if}
</section>

<style>
  .entry {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-14);
  }
  p {
    margin: 0;
  }
  .meta {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  /* A link in running text is told apart by more than its colour (WCAG 1.4.1). */
  .meta a {
    text-decoration: underline;
  }
  .suite {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    font-size: var(--fs-13);
  }
  .out {
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .outside {
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--warn);
    border-radius: var(--radius);
    background: var(--warn-bg);
    font-size: var(--fs-13);
  }
  .outside p {
    margin: 0;
  }
  .outside ul {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-4);
    overflow-wrap: anywhere;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .ack {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  ul {
    margin: 0;
    padding-left: var(--sp-4);
  }
  .suite-state {
    margin-left: 6px;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .suite-state.passed {
    color: var(--ok);
  }
  .suite-state.failed {
    color: var(--bad);
  }
  .warn {
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .confirm p {
    flex-basis: 100%;
    margin: 0;
  }
  .done {
    color: var(--ok);
    font-size: var(--fs-13);
  }
  .dim {
    color: var(--text-dim);
  }
  .nothing {
    display: grid;
    gap: var(--sp-1);
    font-size: var(--fs-14);
  }
  .nothing a {
    text-decoration: underline;
  }
  .error {
    color: var(--bad);
  }
  .mono {
    font-family: var(--mono);
  }
  .capture {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .capture[data-state='failed'] {
    color: var(--warn);
  }
  .version-feedback {
    margin-top: var(--sp-2);
    max-width: 72ch;
  }
  .ack :global(button) { align-self: flex-start; }
  .gallery { max-width: 100%; }
  .nothing { max-width: 70ch; }
</style>
