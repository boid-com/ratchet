<script lang="ts">
  import { REMEDY_NOTE_WORDS, REMEDY_WORDS, type RemedyStep } from '@ratchet-ui/shared'
  import CodeBlock from '../ui/CodeBlock.svelte'
  import { shellLine } from './command.ts'

  /**
   * What ends a standing, in order (RS brief, sections 1 and 4): each step in words, and its command as text to
   * copy. Nothing here acts on the run: the person runs the command, or follows the link a step names.
   */
  let {
    steps,
    questionHref = null,
    testid = 'remedy',
  }: {
    steps: readonly RemedyStep[]
    /** Where a question a step names is answered, when the page knows. */
    questionHref?: ((question: string) => string) | null
    testid?: string
  } = $props()

  /** Steps whose targets are questions: each links to where it is answered. */
  const ANSWERED: ReadonlySet<RemedyStep['action']> = new Set(['answer', 'decline'])
</script>

{#if steps.length > 0}
  <ol class="steps" data-testid={testid}>
    {#each steps as step, i (i)}
      <li data-testid="remedy-step" data-action={step.action}>
        <span class="words">{REMEDY_WORDS[step.action]}</span>
        {#if ANSWERED.has(step.action) && questionHref !== null}
          {#each step.targets as question (question)}
            <a class="question" href={questionHref(question)}>question {question}</a>
          {/each}
        {/if}
        {#if step.command !== null}
          <!-- The whole command, with the project's own Ratchet line (RS-CMD): what is copied runs as given anywhere. -->
          <CodeBlock code={shellLine(step.command)} label="command" maxLines={0} wrap testid="remedy-command" />
        {/if}
        {#if step.note}<span class="words note" data-testid="remedy-note">{REMEDY_NOTE_WORDS[step.note]}.</span>{/if}
      </li>
    {/each}
  </ol>
{/if}

<style>
  .steps {
    margin: 0;
    padding-left: 1.4em;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .words {
    display: block;
  }

  .question {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
</style>
