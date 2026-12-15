<script lang="ts">
  import {
    type ForeignWork,
    heldForYouWords,
    SET_ASIDE_LINK_PLURAL_WORDS,
    SET_ASIDE_LINK_WORDS,
    setAsideForYouWords,
    type TaskSummary,
  } from '@ratchet-ui/shared'
  import { pathOf } from '../../router.ts'

  /**
   * Ruling 40: what waits for the owner while the run may move, one line per kind with its number, each leading
   * to where the items are shown (the task; Review's set-aside section). Counted, not promoted: no card per item.
   */
  let {
    projectId,
    held,
    setAside,
    shown = new Set(),
  }: {
    projectId: string
    held: readonly TaskSummary[]
    setAside: readonly ForeignWork[]
    /** Questions already shown first and open (ruling 39): a task held on one is counted, not named again. */
    shown?: ReadonlySet<string>
  } = $props()

  /** Tasks named by title before the rest are counted. */
  const NAMED = 3
  const named = $derived(held.filter((task) => !shown.has(task.held?.question ?? '')))
  const unnamed = $derived(held.length - Math.min(named.length, NAMED))
</script>

{#if held.length > 0}
  <span class="line" data-testid="waiting-held"
    >{heldForYouWords(held.length)}{#if named.length > 0}: {#each named.slice(0, NAMED) as task, i (task.id)}{#if i > 0}{', '}{/if}<a
          href={pathOf('p', projectId, 'tasks', task.id)}>{task.title}</a
        >{/each}{#if unnamed > 0}{' '}and {unnamed} more{/if}{/if}.</span
  >
{/if}
{#if setAside.length > 0}
  <span class="line" data-testid="waiting-set-aside"
    >{setAsideForYouWords(setAside.length)}. <a href={`${pathOf('p', projectId, 'review')}#set-aside`}
      >{setAside.length === 1 ? SET_ASIDE_LINK_WORDS : SET_ASIDE_LINK_PLURAL_WORDS}</a
    ></span
  >
{/if}

<style>
  .line {
    display: block;
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  .line a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
