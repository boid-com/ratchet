<script lang="ts">
  import { FOREIGN_HOW_WORDS, type ForeignWork, QUESTION_KIND_WORDS, STANDING_ACTOR_WORDS } from '@ratchet-ui/shared'
  import { questionHref } from '../../lib/standing/question.ts'
  import RemedySteps from '../../lib/standing/RemedySteps.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'

  /**
   * RS-4, S7: work no task made, which Ratchet took out of the finished work and keeps on a branch of its own
   * (`ratchet/foreign/<stamp>`). Shown beside the finished work as what it is: which commit, by whom, when, why
   * it was set aside, on which branch, and what brings it back through the same checks (the server's remedy,
   * as a command to copy), and the question Ratchet asked about it, where a person answers it (on a release that
   * cannot say "not wanted" by a command, the answer is how). Work brought back says when; work that no longer
   * waits by Ratchet's records (ruling 40) says why. Nothing here acts on the run.
   */
  let { foreign, project }: { foreign: readonly ForeignWork[]; project: string } = $props()

  /** How many are shown before the rest fold away. */
  const SHOWN = 5

  /** Whether it still waits for a person, by Ratchet's records (ruling 40; before it: until it is adopted). */
  const waits = (work: ForeignWork) => work.waits ?? work.adoptedAt === null
  // What still waits on its branch first, then the rest.
  const ordered = $derived([...foreign.filter(waits), ...foreign.filter((work) => !waits(work))])
  const waiting = $derived(foreign.some(waits))
  const answer = (id: string) => questionHref(project, id)
</script>

{#snippet item(work: ForeignWork)}
  <li data-testid="set-aside-item" data-commit={work.commit} data-how={work.how}>
    <!-- Its subject, author and time are null when not known (yet): the commit then names it. -->
    <p class="subject">{#if work.subject}{work.subject}{:else}Commit <span class="mono">{work.commit.slice(0, 8)}</span>{/if}</p>
    {#if work.subject || work.author || work.at}
      <!-- The commit is named once: in the heading when its subject is not known. -->
      <p class="meta">
        {#if work.subject}<span class="mono">{work.commit.slice(0, 8)}</span>{/if}{#if work.author}{`${work.subject ? ' · ' : ''}by ${work.author}`}{/if}{#if work.at}{work.subject || work.author ? ' · ' : ''}<RelativeTime
            at={work.at}
          />{/if}
      </p>
    {/if}
    <p class="meta">{FOREIGN_HOW_WORDS[work.how]}, on the branch <code data-testid="set-aside-ref">{work.ref}</code></p>
    {#if work.question}
      <p class="meta">Its question: <a href={answer(work.question)} data-testid="set-aside-question">{work.question}</a></p>
    {/if}
    {#if work.adoptedAt !== null}
      <p class="adopted" data-testid="set-aside-adopted">
        <span class="tick" aria-hidden="true">✓</span> Brought back through the same checks <RelativeTime at={work.adoptedAt} />
      </p>
    {:else if !waits(work)}
      <p class="adopted" data-testid="set-aside-settled">
        {work.state === 'dismissed' ? 'Said not to be wanted: it stays on its branch.' : 'Its question was answered: nothing waits for it.'}
      </p>
    {:else}
      <RemedySteps steps={work.remedy} questionHref={answer} testid="set-aside-remedy" />
    {/if}
  </li>
{/snippet}

<section class="aside" class:waiting id="set-aside" data-testid="set-aside" aria-labelledby="set-aside-h">
  <h2 id="set-aside-h">Work no task made</h2>
  <p class="lead">
    {QUESTION_KIND_WORDS['foreign-set-aside']}. It is kept on its branch, apart from the finished work.{#if waiting}{` ${STANDING_ACTOR_WORDS.person}.`}{/if}
  </p>
  <ul>
    {#each ordered.slice(0, SHOWN) as work (work.ref)}{@render item(work)}{/each}
  </ul>
  {#if ordered.length > SHOWN}
    <details>
      <summary data-testid="set-aside-more">{ordered.length - SHOWN} more</summary>
      <ul>
        {#each ordered.slice(SHOWN) as work (work.ref)}{@render item(work)}{/each}
      </ul>
    </details>
  {/if}
</section>

<style>
  .aside {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--surface);
    min-width: 0;
  }
  /* While some of it waits on its branch, it waits for a person. */
  .aside.waiting {
    border-color: var(--warn);
    background: var(--warn-bg);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-14);
  }
  .waiting h2 {
    color: var(--warn);
  }
  .adopted {
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .tick {
    color: var(--ok);
  }
  p {
    margin: 0;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-top: var(--sp-2);
    border-top: 1px solid var(--border);
    min-width: 0;
  }
  .subject {
    font-weight: var(--fw-strong);
    overflow-wrap: anywhere;
  }
  .meta {
    font-size: var(--fs-13);
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .mono,
  code {
    font-family: var(--mono);
  }
  details ul {
    margin-top: var(--sp-2);
  }
  summary {
    cursor: pointer;
    font-size: var(--fs-13);
  }
</style>
