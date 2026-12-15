<script lang="ts">
  import {
    type ExplainedQuestionKind,
    type ForeignWork,
    QUESTION_EXPLAIN_WORDS,
    QUESTION_NO_LONGER_WAITS_WORDS,
    QUESTION_REMEDY_WORDS,
    QUESTION_WAITS_WORDS,
    type Question,
    type RatchetLine,
    REMEDY_WORDS,
    type RemedyStep,
    SET_ASIDE_PIECE_WORDS,
    SET_ASIDE_SETTLES_WORDS,
    withRatchetLine,
  } from '@ratchet-ui/shared'
  import { shellLine } from '../../lib/standing/command.ts'
  import { copyCommand } from '../../lib/standing/copy-command.ts'
  import IconButton from '../../lib/ui/IconButton.svelte'
  import { pathOf } from '../../router.ts'

  /**
   * What a question of the flow packages' kinds means, the facts behind it, who must act and what ends it
   * (RS-3): no such question shows as a bare question. Answering is the card's own; every other remedy is a
   * command shown to copy, never run here (round RS: show, do not act).
   */
  let {
    projectId,
    question,
    kind,
    stoodOn = null,
    ratchetLine = null,
    settledBy = [],
  }: {
    projectId: string
    question: Question
    kind: ExplainedQuestionKind
    /** Whether the run's current standing names this question (ruling 39); null where no standing is known. */
    stoodOn?: boolean | null
    /** The project's own Ratchet line, which every command to copy starts with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
    /**
     * FL-20: the waiting pieces of set-aside work that settle this question (`set-aside.ts`): then what ends it is
     * what happens to each piece, with the commands lane F's remedies give; empty: answering, as before.
     */
    settledBy?: readonly ForeignWork[]
  } = $props()

  const facts = $derived(question.facts?.kind === kind ? question.facts : null)
  const open = $derived(question.status === 'open')
  /** A kind that makes planning wait says so only while the run stands on it (ruling 39, point 3). */
  const waits = $derived(
    QUESTION_WAITS_WORDS[kind].waits && stoodOn === false
      ? { waits: false, words: QUESTION_NO_LONGER_WAITS_WORDS }
      : QUESTION_WAITS_WORDS[kind],
  )
  const short = (commit: string) => commit.slice(0, 12)
  const taskHref = (taskId: string) => pathOf('p', projectId, 'tasks', taskId)

  /**
   * The remedy's commands, each starting with the project's own Ratchet line (RS-CMD): one per commit set aside
   * where a command names `<commit>`.
   */
  const remedy = $derived(
    QUESTION_REMEDY_WORDS[kind].map((step) => {
      if (step.command === undefined) return { words: step.words, commands: [] }
      const command = withRatchetLine(step.command, ratchetLine)
      if (!command.includes('<commit>') || facts?.kind !== 'foreign-set-aside' || facts.setAside.length === 0)
        return { words: step.words, commands: [command] }
      return { words: step.words, commands: facts.setAside.map((entry) => command.replace('<commit>', entry.commit)) }
    }),
  )

  /** Giving a piece's test files to their task, between bringing it back and saying it is not wanted. */
  const CONTRACT = QUESTION_REMEDY_WORDS['foreign-set-aside'][1]
  /** One piece's ways out, in Ratchet's own order (E_USAGE_SET_ASIDE): adopt, give to a task, discard. */
  function piecesSteps(work: ForeignWork): { words: string; command: string }[] {
    const of = (step: RemedyStep) =>
      step.command === null ? [] : [{ words: `${REMEDY_WORDS[step.action]}:`, command: shellLine(step.command) }]
    const adopt = work.remedy.filter((step) => step.action === 'integration-adopt').flatMap(of)
    const rest = work.remedy.filter((step) => step.action !== 'integration-adopt').flatMap(of)
    const contract =
      CONTRACT?.command === undefined
        ? []
        : [
            {
              words: CONTRACT.words,
              command: withRatchetLine(CONTRACT.command, ratchetLine).replace('<commit>', work.commit),
            },
          ]
    return [...adopt, ...contract, ...rest]
  }
</script>

<section class="explained" data-testid="question-explained" data-kind={kind}>
  <p class="what" data-testid="question-explain">{QUESTION_EXPLAIN_WORDS[kind]}</p>

  {#if facts?.kind === 'plan-refused'}
    <div class="facts" data-testid="question-facts">
      <p>{facts.count === 1 ? 'One plan was refused.' : `${facts.count} plans in a row were refused:`}</p>
      <ul>
        {#each facts.plans as plan (plan.n)}
          <li data-testid="refused-plan">
            <span class="dim">Plan {plan.n}:</span>
            {#each plan.roots as root, i (root.taskId)}{#if i > 0}{'; '}{/if}<a href={taskHref(root.taskId)}
                >{root.taskId}</a
              >{` “${root.title}”`}{#if root.detail}{`: ${root.detail}`}{/if}{/each}{#if plan.dependents > 0}<span
                class="dim"
                >{` (${plan.dependents === 1 ? 'one task' : `${plan.dependents} tasks`} that depended on it fell with it)`}</span
              >{/if}
          </li>
        {/each}
      </ul>
    </div>
  {:else if facts?.kind === 'foreign-set-aside'}
    <div class="facts" data-testid="question-facts">
      <p>{facts.setAside.length === 1 ? 'The commit taken out:' : 'The commits taken out:'}</p>
      <ul>
        {#each facts.setAside as entry (entry.commit)}
          <li data-testid="set-aside-commit">
            <code>{short(entry.commit)}</code>
            {entry.subject}{#if entry.author}<span class="dim">{` · by ${entry.author}`}</span>{/if}
            <span class="dim">· kept on</span>
            <code>{entry.branch}</code>
          </li>
        {/each}
      </ul>
    </div>
  {:else if facts?.kind === 'goal-claim'}
    <div class="facts" data-testid="question-facts">
      <p>
        {#if facts.plan !== null}Plan {facts.plan} proposed no task.{/if}
        {#if facts.audit === null}
          The requirement audit could not run to check the claim.
        {:else if facts.gaps.length === 0}
          The requirement audit (run {facts.audit}) found no requirement left that does not work.
        {:else}
          The requirement audit (run {facts.audit}) found {facts.gaps.length === 1 ? 'one requirement' : `${facts.gaps.length} requirements`}
          not working yet: {#each facts.gaps as gap, i (gap)}{#if i > 0}{', '}{/if}<code>{gap}</code>{/each}{#if facts.handbacks > 0}; the
            planner was shown {facts.handbacks === 1 ? 'them once' : `them ${facts.handbacks} times`} before you were asked{/if}.
        {/if}
      </p>
    </div>
  {:else if facts?.kind === 'ambiguity' && question.taskId !== null}
    <div class="facts" data-testid="question-facts">
      <p>
        Asked by the reviewer of
        <a href="{taskHref(question.taskId)}{facts.attempt === null ? '' : `?try=${facts.attempt}&tab=result`}"
          >{facts.attempt === null ? question.taskId : `try ${facts.attempt} of ${question.taskId}`}</a
        >.
      </p>
    </div>
  {/if}

  {#if open && settledBy.length > 0}
    <p class="waits" data-waits={waits.waits} data-testid="question-waits">{waits.words}</p>
    <div class="ends">
      <p class="dim">What ends it</p>
      <ul data-testid="question-remedy">
        {#each settledBy as work (work.ref)}
          <li data-testid="set-aside-piece">
            <span>
              {SET_ASIDE_PIECE_WORDS} <code>{work.ref.replace('refs/heads/', '')}</code> ·
              <code>{short(work.commit)}</code>{#if work.subject}{` ${work.subject}`}{/if}
            </span>
            {#each piecesSteps(work) as step (step.command)}
              <span class="piece-step">{step.words}</span>
              <span class="command">
                <code data-testid="question-remedy-command">{step.command}</code>
                <IconButton icon="copy" size="sm" label="Copy the command" onclick={() => copyCommand(step.command)} />
              </span>
            {/each}
          </li>
        {/each}
      </ul>
      <p class="settles" data-testid="set-aside-settles">{SET_ASIDE_SETTLES_WORDS}</p>
    </div>
  {:else if open}
    <p class="waits" data-waits={waits.waits} data-testid="question-waits">{waits.words}</p>
    <div class="ends">
      <p class="dim">What ends it</p>
      <ul data-testid="question-remedy">
        {#each remedy as step, i (i)}
          <li data-testid="question-remedy-step">
            <span>{step.words}</span>
            {#each step.commands as command (command)}
              <span class="command">
                <code data-testid="question-remedy-command">{command}</code>
                <IconButton icon="copy" size="sm" label="Copy the command" onclick={() => copyCommand(command)} />
              </span>
            {/each}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</section>

<style>
  .explained {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
    font-size: var(--fs-13);
  }
  p {
    margin: 0;
  }
  ul {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-4);
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  li {
    overflow-wrap: anywhere;
  }
  /* A link in running text is told apart by more than its colour (WCAG 1.4.1). */
  .facts a {
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .dim {
    color: var(--text-dim);
  }
  .waits {
    font-weight: var(--fw-strong);
  }
  .waits[data-waits='true'] {
    color: var(--warn);
  }
  .ends li {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .piece-step {
    color: var(--text-dim);
  }
  .settles {
    margin-top: var(--sp-2);
  }
  .command {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    max-width: 100%;
  }
  code {
    font-family: var(--mono);
    font-size: var(--fs-12);
    overflow-wrap: anywhere;
  }
  .command code {
    padding: 2px var(--sp-1);
    background: var(--surface-2);
    border-radius: var(--radius);
    min-width: 0;
  }
</style>
