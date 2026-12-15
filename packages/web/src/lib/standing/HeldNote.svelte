<script lang="ts">
  import { STANDING_ACTOR_WORDS, type TaskHeld } from '@ratchet-ui/shared'
  import RelativeTime from '../ui/RelativeTime.svelte'
  import { heldSentence } from './held.ts'
  import { questionHref as questionOf } from './question.ts'
  import RemedySteps from './RemedySteps.svelte'

  /**
   * RS-4: one task held while the rest of the run goes on (S5: its test file exists nowhere; S6: the supervisor was
   * killed each time it ran): why, since when, Ratchet's own words, that it waits for a person, and what ends
   * it. On the work map's panel, the board's panel and the task page.
   */
  let {
    held,
    project,
    testid = 'task-held',
  }: {
    held: TaskHeld
    project: string
    testid?: string
  } = $props()

  const why = $derived(heldSentence(held.reason))
  const waitsForPerson = $derived(held.remedy.some((step) => step.action !== 'wait'))
  const questionHref = (id: string) => questionOf(project, id)
</script>

<section class="held" data-testid={testid} data-reason={held.reason} aria-label="Held task">
  <p class="head">
    <strong>{why}</strong>{#if held.since}<span class="since">{' · since '}<RelativeTime at={held.since} /></span>{/if}
  </p>
  <p class="who" data-testid="task-held-who">
    {waitsForPerson ? STANDING_ACTOR_WORDS.person : STANDING_ACTOR_WORDS.ratchet}. The rest of the run goes on.
  </p>
  {#if held.detail}<p class="detail" data-testid="task-held-detail">{held.detail}</p>{/if}
  {#if held.question}
    <p class="question">Its question: <a href={questionHref(held.question)} data-testid="task-held-question">{held.question}</a></p>
  {/if}
  {#if held.remedy.length > 0}
    <p class="ends">What ends it:</p>
    <RemedySteps steps={held.remedy} {questionHref} testid="task-held-remedy" />
  {/if}
</section>

<style>
  .held {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border: 1px solid var(--warn);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--text);
    min-width: 0;
  }
  p {
    margin: 0;
  }
  .head strong {
    color: var(--warn);
  }
  .since,
  .detail {
    color: var(--text-dim);
  }
  .detail {
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .who {
    font-weight: var(--fw-strong);
  }
  .ends {
    font-weight: var(--fw-strong);
  }
</style>
