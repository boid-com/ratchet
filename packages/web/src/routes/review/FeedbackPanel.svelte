<script lang="ts">
  import type { FeedbackAnchor } from '@ratchet-ui/shared'
  import Button from '../../lib/ui/Button.svelte'
  import type { Catalogue } from '../work/catalogue.svelte.ts'
  import FeedbackComposer from './FeedbackComposer.svelte'
  import FeedbackItems from './FeedbackItems.svelte'
  import { FeedbackStore, followFeedback } from './feedback.svelte.ts'

  /**
   * Feedback about a task or a requirement (REV-5): what was said about it, where each item has got to, and
   * a way to say more. Items still on their way are read again while the panel is open.
   */
  let {
    project,
    shared,
    anchor,
    catalogue,
    label = 'Comment',
  }: {
    project: string
    shared?: FeedbackStore
    anchor: Extract<FeedbackAnchor, { kind: 'task' | 'requirement' | 'commit' }>
    /** The button's words. */
    label?: string
    catalogue: Catalogue | null
  } = $props()

  // The store follows what the feedback is about as plain values: a live update gives the task (or the version)
  // a new object, and that is no reason to read its feedback again.
  const taskId = $derived(anchor.kind === 'task' ? anchor.taskId : null)
  const commit = $derived(anchor.kind === 'commit' ? anchor.commit : null)
  const store = $derived(shared ?? new FeedbackStore(project, taskId ? { taskId } : commit ? { commit } : {}))
  const items = $derived(
    store.items.filter((i) =>
      anchor.kind === 'task'
        ? i.anchor.kind === 'task' && i.anchor.taskId === anchor.taskId
        : anchor.kind === 'commit'
          ? i.anchor.kind === 'commit' && i.anchor.commit === anchor.commit
          : i.anchor.kind === 'requirement' && i.anchor.requirementId === anchor.requirementId,
    ),
  )
  let open = $state(false)

  followFeedback(() => (shared ? null : store))
</script>

<section class="feedback" aria-label="Feedback" data-testid="feedback-panel">
  <Button
    size="sm"
    icon="message"
    aria-expanded={open}
    onclick={() => (open = !open)}
    data-testid="feedback-open">{open ? 'Close feedback' : label}</Button
  >
  {#if open}
    <!-- Selecting another task or requirement must not send the first one's draft there. -->
    {#key project + JSON.stringify(anchor)}
      <FeedbackComposer {store} {anchor} {catalogue} onsent={() => void store.load()} />
    {/key}
  {/if}
  <FeedbackItems {items} />
</section>

<style>
  .feedback {
    display: grid;
    gap: var(--sp-2);
  }
  .feedback > :global(button) {
    justify-self: start;
  }
</style>
