<script lang="ts">
  import {
    type ActionName,
    DECISION_KINDS,
    EXPLAINED_QUESTION_KINDS,
    type ExplainedQuestionKind,
    type ForeignWork,
    QUESTION_PAST_WORDS,
    type Question,
    QuestionIdSchema,
    questionHeading,
    type RatchetLine,
    STANDING_HOLDS_UP_WORDS,
    STANDING_WORDS,
    type Standing,
    shellQuote,
    type TaskSummary,
    withRatchetLine,
  } from '@ratchet-ui/shared'
  import * as v from 'valibot'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { questionAnchor } from '../../lib/format/standing.ts'
  import { formatDuration, timeOf } from '../../lib/format/time.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import { live } from '../../lib/live/client.svelte.ts'
  import { commandStatus, commands } from '../../lib/live/commands.svelte.ts'
  import { copyCommand } from '../../lib/standing/copy-command.ts'
  import AgentText from '../../lib/ui/AgentText.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import IconButton from '../../lib/ui/IconButton.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import { pathOf } from '../../router.ts'
  import DecisionActions from './DecisionActions.svelte'
  import { plainAdvice, readableSummary, shortHashes, withoutLabel } from './now-model.ts'
  import PlanReading from './PlanReading.svelte'
  import QuestionExplained from './QuestionExplained.svelte'
  import { settledByWork } from './set-aside.ts'

  /**
   * One question (NOW-2, NOW-3): its summary, the task, how long it has been open, the recommendation and
   * the answers Ratchet allows. Once anyone resolved it, it says who and when, and its buttons go. A question
   * the run stands on says so first, in the standing's words (ruling 39).
   */
  let {
    projectId,
    question,
    task,
    actions,
    standing = undefined,
    ratchetLine = null,
    setAside = [],
  }: {
    projectId: string
    question: Question
    task: TaskSummary | undefined
    actions: ActionsState
    /**
     * The standing that names this question as what the run waits on (ruling 39); null when the run's
     * standing is known and does not name it; undefined when no standing is known (a view from before RS-1).
     */
    standing?: Standing | null | undefined
    /** The project's own Ratchet line, which the commands given to copy start with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
    /** Set-aside work that waits for a person (lane F's `runState.foreign`, ruling 40): FL-20's way to settle. */
    setAside?: readonly ForeignWork[]
  } = $props()

  let expanded = $state(false)
  let answering = $state(false)
  let answer = $state('')

  const open = $derived(question.status === 'open')
  /** Open in Ratchet's records, but the stop that asked it is over: shown as past, never as waiting (ruling 39). */
  const past = $derived(open && question.causeEnded ? question.causeEnded : null)
  const openedMs = $derived(timeOf(question.createdAt))
  /** The server's summary, or Ratchet's own first sentence when the summary says nothing that can be acted on. */
  const summary = $derived.by(() => {
    const label = questionHeading(question)
    const own = question.summary.trim() !== '' ? readableSummary(withoutLabel(question.summary, label)) : ''
    return own !== '' ? own : withoutLabel(firstSentence(shortHashes(question.question)), label)
  })
  /**
   * Ratchet's own decisions (a product question, the plan, a preview) are not escalations: `decide` cannot
   * answer them and this interface has no action for them yet, so their cards say what to do instead.
   */
  const decision = $derived((DECISION_KINDS as readonly string[]).includes(question.kind))
  /**
   * The flow packages' kinds explain themselves, with their facts and what ends them (RS-3); Ratchet's own
   * suggestion, which names commands with placeholders, stays in the details.
   */
  const explained = $derived(
    (EXPLAINED_QUESTION_KINDS as readonly string[]).includes(question.kind)
      ? (question.kind as ExplainedQuestionKind)
      : null,
  )
  const answerable = $derived(!decision && v.is(QuestionIdSchema, question.id))
  /** FL-20: settled by what happens to its set-aside work, never by an answer (Ratchet refuses `decide`). */
  const pieces = $derived(settledByWork(question, setAside))
  const answerSpec = $derived(
    answerable && pieces.length === 0 ? actions.available('question.answer' as ActionName) : null,
  )
  /** A product question of discovery (`discovery:<id>`) is answered with `discovery answer` (lane D). */
  const productQuestion = $derived(question.kind === 'client-question' && question.id.startsWith('discovery:'))
  const discoverySpec = $derived(productQuestion ? actions.available('discovery.answer' as ActionName) : null)
  const canAnswer = $derived(answerSpec !== null || discoverySpec !== null)
  /** The plan or preview this card decides on, as the server read it (lane A), when it can be decided here. */
  const clientDecision = $derived(question.clientDecision ?? null)
  const decisionActionable = $derived(
    clientDecision !== null &&
      (clientDecision.kind === 'plan'
        ? actions.available('discovery.approve' as ActionName) !== null
        : actions.available('discovery.accept' as ActionName) !== null ||
          actions.available('discovery.feedback' as ActionName) !== null),
  )
  /** The plan revision the user opened and read on this card: approving is offered for exactly that one. */
  let readRevision = $state<string | null>(null)
  const planRead = $derived(clientDecision?.kind === 'plan' && readRevision === clientDecision.revision)
  /** Review at the version the preview was made on, with that presentation open (lane E's link form). */
  const previewHref = $derived.by(() => {
    if (clientDecision?.kind !== 'element') return pathOf('p', projectId, 'review')
    const base = clientDecision.commit
      ? pathOf('p', projectId, 'review', clientDecision.commit)
      : pathOf('p', projectId, 'review')
    return `${base}?presentation=${encodeURIComponent(clientDecision.presentation)}`
  })
  /** A command already issued for this question (also after leaving and coming back to the page). */
  const pending = $derived(commands.pendingFor(projectId, { kind: 'question', id: question.id })[0] ?? null)
  const advice = $derived(question.recommendation ? plainAdvice(question.recommendation) : '')
  /**
   * What to do instead, where the page cannot act on the decision (observe-only, or a release without the
   * action): a sentence and the commands, each started with this project's own Ratchet line (RS-CMD) and given
   * to copy whole. A bare `ratchet` would run whatever release a terminal knows by that name.
   */
  const decisionHelp = $derived.by(
    (): { lead: string; steps: { words: string; command: string }[]; tail: string | null } | null => {
      const id = shellQuote(question.id.replace(/^discovery:/, ''))
      const run = (command: string) => withRatchetLine(command, ratchetLine)
      switch (question.kind) {
        case 'client-question':
          return discoverySpec !== null
            ? null
            : {
                lead: 'Answering product questions from this page is not available yet. Tell your planning agent, or run this:',
                steps: [{ words: 'Answer it', command: run(`ratchet discovery answer ${id} "your answer"`) }],
                tail: null,
              }
        case 'plan-review':
          if (decisionActionable) return null
          return {
            lead: 'Approving the product plan from this page is not available yet.',
            steps: [
              { words: 'Read the plan', command: run('ratchet discovery show') },
              { words: 'Then approve it', command: run('ratchet discovery approve') },
            ],
            tail: 'Or tell your planning agent what to change.',
          }
        case 'element-review':
          if (decisionActionable) return null
          return {
            lead: 'Reviewing a preview from this page is not available yet.',
            steps: [
              { words: 'Look at it', command: run('ratchet discovery show') },
              { words: 'Then accept it', command: run(`ratchet discovery accept ${id}`) },
              { words: 'Or ask for changes', command: run(`ratchet discovery feedback ${id}`) },
            ],
            tail: null,
          }
        default:
          return null
      }
    },
  )

  const seen = $derived<Record<string, string>>({
    [`question:${question.id}`]: 'open',
    ...(task?.updatedAt ? { [`task:${task.id}`]: task.updatedAt } : {}),
  })
  const canRetry = $derived(task !== undefined && (task.status === 'blocked' || task.status === 'failed'))

  function firstSentence(text: string): string {
    const match = /^(.{20,280}?[.?!])(\s|$)/s.exec(text.trim())
    return match?.[1] ?? (text.length > 280 ? `${text.slice(0, 277)}…` : text)
  }

  function who(actor: string | null): string {
    if (actor === null) return 'someone'
    // Ratchet closes some questions itself (`by: "ratchet"`): a halt's once it ends, a refused plan's.
    if (actor === 'supervisor' || actor === 'ratchet') return 'Ratchet itself'
    if (actor === 'human') return 'an operator outside this interface'
    if (actor.startsWith('ui:'))
      return actor === `ui:${live.socket.user}` ? 'you' : `${actor.slice(3)} (in this interface)`
    return actor
  }

  function startAnswer(prefill: boolean): void {
    answer = prefill ? advice : ''
    answering = true
  }
</script>

<article
  class="card"
  class:resolved={!open}
  class:past={past !== null}
  id={questionAnchor(question.id)}
  data-testid={`question-${question.id}`}
  data-status={question.status}
>
  <header>
    <span class="kind">{questionHeading(question)}</span>
    <span class="age">
      {#if past}past{:else if open && openedMs !== null}open {formatDuration(clock.now - openedMs)}{/if}
    </span>
  </header>

  {#if past}
    <p class="past-note" data-testid="question-past">
      {QUESTION_PAST_WORDS.lead} <LocalTime at={past.at} />{QUESTION_PAST_WORDS.rest}
    </p>
  {/if}

  {#if open && standing}
    <p class="stands" data-testid="question-stood-on">
      <strong>{STANDING_WORDS[standing.kind]}</strong>{#if standing.since}{' since '}<LocalTime at={standing.since} />{/if}.
      {STANDING_HOLDS_UP_WORDS[standing.kind]}
    </p>
  {/if}

  <p class="summary">{summary}</p>

  <div class="facts">
    {#if task}
      <a class="chip" href={pathOf('p', projectId, 'tasks', task.id)}><code>{task.id}</code> {task.title}</a>
    {:else if question.taskId}
      <a class="chip" href={pathOf('p', projectId, 'tasks', question.taskId)}><code>{question.taskId}</code></a>
    {:else if decision}
      <span class="chip plain" data-testid="decision-subject"
        >{question.kind === 'plan-review'
          ? 'The product plan'
          : question.kind === 'element-review'
            ? `Element ${question.id.replace(/^discovery:/, '')}`
            : 'Product discovery'}</span
      >
    {:else}
      <span class="chip plain">The whole run</span>
    {/if}
    {#if !decision}<code class="id" title="The question's id in Ratchet">{question.id}</code>{/if}
  </div>

  {#if explained !== null}
    <QuestionExplained
      {projectId}
      {question}
      kind={explained}
      stoodOn={standing === undefined ? null : standing !== null}
      {ratchetLine}
      settledBy={pieces}
    />
  {:else if open && past === null && question.recommendation}
    <p class="recommendation" data-testid="question-advice"><span class="dim">Suggested:</span> {advice}</p>
  {/if}

  {#if !open}
    <p class="handled" data-testid="question-handled">
      Handled by {who(question.resolvedBy)}{#if question.resolvedAt}{' at '}<LocalTime at={question.resolvedAt} />{/if}.
      {#if question.answer}<span class="dim">The answer: “{question.answer}”</span>{/if}
    </p>
  {/if}

  {#if expanded}
    <div class="details" data-testid="question-details">
      <AgentText text={question.question} author="The question as Ratchet wrote it:" maxChars={4000} />
      {#if question.recommendation && (explained !== null || past !== null || advice !== question.recommendation.trim())}
        <p class="full-advice"><span class="dim">Ratchet's full suggestion, with its commands:</span> {question.recommendation}</p>
      {/if}
      {#if question.taskId}
        <p><a href={pathOf('p', projectId, 'tasks', question.taskId)}>Open the task, its tries and their evidence</a></p>
      {/if}
    </div>
  {/if}

  {#if open && decisionHelp}
    <div class="how" data-testid="decision-help">
      <p>{decisionHelp.lead}</p>
      <ol class="help-steps">
        {#each decisionHelp.steps as step (step.command)}
          <li>
            <span>{step.words}:</span>
            <span class="help-command">
              <code data-testid="decision-help-command">{step.command}</code>
              <IconButton icon="copy" size="sm" label="Copy the command" onclick={() => copyCommand(step.command)} />
            </span>
          </li>
        {/each}
      </ol>
      {#if decisionHelp.tail}<p>{decisionHelp.tail}</p>{/if}
    </div>
  {/if}
  {#if open && (question.kind === 'plan-review' || question.kind === 'element-review')}
    {#if question.kind === 'plan-review'}
      <PlanReading
        {projectId}
        revision={clientDecision?.kind === 'plan' ? clientDecision.revision : null}
        onread={(revision) => (readRevision = revision)}
      />
    {:else}
      <p class="look">
        <a href={previewHref} data-testid="decision-look">Look at the preview in Review</a>
      </p>
    {/if}
    {#if decisionActionable && clientDecision !== null && !pending}
      <DecisionActions {projectId} questionId={question.id} decision={clientDecision} {actions} read={planRead} />
    {/if}
  {/if}

  {#if open && pending && !answering}
    {@const status = commandStatus(pending)}
    <p class="pending" data-tone={status.tone} data-testid="question-pending">Your answer: {status.text}</p>
  {/if}

  {#if open && answering && canAnswer}
    <div class="answer">
      <label for={`answer-${question.id}`}>Your answer</label>
      <textarea
        id={`answer-${question.id}`}
        bind:value={answer}
        rows="3"
        maxlength="8000"
        data-testid="answer-text"
        placeholder="What should happen, in your words. It is recorded with the question."></textarea>
      {#if answer.trim() === ''}
        <p class="dim">Write an answer to send it.</p>
      {:else if productQuestion && discoverySpec}
        <div class="buttons">
          <CommandButton
            {projectId}
            action="discovery.answer"
            params={{ questionId: question.id.replace(/^discovery:/, ''), answer: answer.trim() }}
            spec={discoverySpec}
            seen={{ [`question:${question.id}`]: 'open' }}
            label="Answer"
            variant="primary"
            testid="answer-discovery"
          />
        </div>
      {:else if answerSpec}
        <div class="buttons">
          {#if canRetry}
            <CommandButton
              {projectId}
              action="question.answer"
              params={{ questionId: question.id, answer: answer.trim(), follow: 'retry' }}
              spec={answerSpec}
              {seen}
              label="Answer and retry"
              variant="primary"
              testid="answer-retry"
            />
          {/if}
          <CommandButton
            {projectId}
            action="question.answer"
            params={{ questionId: question.id, answer: answer.trim(), follow: 'none' }}
            spec={answerSpec}
            {seen}
            label="Answer"
            variant={canRetry ? 'default' : 'primary'}
            testid="answer-only"
          />
          {#if question.kind === 'test-fix'}
            <CommandButton
              {projectId}
              action="question.answer"
              params={{ questionId: question.id, answer: answer.trim(), follow: 'apply-fix' }}
              spec={answerSpec}
              {seen}
              label="Apply the proposed test fix"
              testid="answer-apply-fix"
            />
          {/if}
          {#if task}
            <CommandButton
              {projectId}
              action="question.answer"
              params={{ questionId: question.id, answer: answer.trim(), follow: 'withdraw' }}
              spec={{
                ...answerSpec,
                confirm: true,
                consequence: `Records your answer and withdraws ${task.id}: it will not be tried again. Work that depends on it waits until it is replaced.`,
              }}
              {seen}
              label="Answer and withdraw the task"
              variant="quiet"
              testid="answer-withdraw"
            />
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <footer>
    <Button variant="quiet" size="sm" onclick={() => (expanded = !expanded)} aria-expanded={expanded}
      >{expanded ? 'Hide details' : 'Details'}</Button
    >
    {#if open && canAnswer && !answering && !pending}
      <span class="actions">
        {#if question.recommendation && explained === null && past === null}
          <Button size="sm" onclick={() => startAnswer(true)} data-testid="use-recommendation">Use the suggestion…</Button>
        {/if}
        <Button size="sm" variant="primary" onclick={() => startAnswer(false)} data-testid="answer-open">Answer…</Button>
      </span>
    {:else if open && answering}
      <Button variant="quiet" size="sm" onclick={() => (answering = false)}>Cancel</Button>
    {/if}
  </footer>
</article>

<style>
  .card {
    scroll-margin-top: calc(var(--topbar-h) + var(--sp-3));
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--warn);
    border-radius: var(--panel-radius);
    background: var(--surface);
  }
  .card.resolved {
    border-color: var(--border);
    background: var(--bg);
  }
  .card.past {
    border-color: var(--border);
  }
  .past-note {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .stands {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--warn);
  }
  header {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-2);
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .age {
    white-space: nowrap;
  }
  .summary {
    font-size: var(--fs-16);
    line-height: 1.4;
  }
  .resolved .summary {
    color: var(--text-dim);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .chip {
    display: inline-flex;
    gap: 6px;
    max-width: 100%;
    padding: 1px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    color: var(--text);
    font-size: var(--fs-13);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chip.plain {
    color: var(--text-dim);
  }
  .chip code,
  .id {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .look {
    font-size: var(--fs-13);
  }
  .recommendation,
  .full-advice {
    font-size: var(--fs-13);
  }
  .full-advice {
    overflow-wrap: anywhere;
  }
  .dim {
    color: var(--text-dim);
  }
  .handled {
    color: var(--ok);
    font-size: var(--fs-13);
  }
  .details {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border-radius: var(--radius);
    background: var(--bg);
    font-size: var(--fs-13);
  }
  .answer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .answer label {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  textarea {
    width: 100%;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    resize: vertical;
  }
  textarea:focus-visible {
    outline-offset: 0;
    border-color: var(--focus);
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .how {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .help-steps {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin: 0;
    padding-left: 1.25rem;
  }
  .help-command {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }
  .help-command code {
    min-width: 0;
    padding: 2px var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg);
    font-size: var(--fs-12);
  }
  .pending {
    font-size: var(--fs-13);
    color: var(--wait);
  }
  .pending[data-tone='bad'] {
    color: var(--bad);
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--sp-2);
  }
  .actions {
    display: flex;
    gap: var(--sp-2);
    margin-left: auto;
  }
</style>
