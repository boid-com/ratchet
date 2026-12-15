<script lang="ts">
  import {
    type Question,
    type RatchetLine,
    STANDING_WORDS,
    type Standing,
    standingNeedsWords,
    type TaskSummary,
  } from '@ratchet-ui/shared'
  import { tick } from 'svelte'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { questionAnchor, type WaitingForYouItems } from '../../lib/format/standing.ts'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import Icon from '../../lib/ui/Icon.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import { questionCards } from './now-model.ts'
  import QuestionCard from './QuestionCard.svelte'
  import { stoodOn } from './stood-on.ts'
  import WaitingForYou from './WaitingForYou.svelte'

  /** NOW-2: questions in two lanes; technical issues are collapsed by default with their count. */
  let {
    projectId,
    questions,
    tasks,
    actions,
    standing,
    ratchetLine = null,
    waiting = { held: [], setAside: [] },
  }: {
    projectId: string
    /** An array, not an iterator: both lanes read it, and again whenever the clock moves on. */
    questions: readonly Question[]
    tasks: Map<string, TaskSummary>
    actions: ActionsState
    /**
     * The run's current standing (RS-1): the questions it names come first and open (ruling 39). Undefined in
     * a view from before RS-1, which knows nothing of what the run stands on.
     */
    standing?: readonly Standing[] | undefined
    /** The project's own Ratchet line, which the cards' commands start with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
    /** Ruling 40: held tasks and set-aside work that wait for the owner, counted at the top of the lane. */
    waiting?: WaitingForYouItems
  } = $props()

  // Resolved cards stay a while so a person sees who handled them; the minute clock is enough for that.
  const now = $derived(Math.floor(clock.now / 30_000) * 30_000)
  // Ruling 39: what the run waits on is shown open and first, whatever its lane; the rest stay in their lanes.
  const waitedOn = $derived(stoodOn(questions, standing ?? []))
  /** What a card in a lane is told: the standing does not name it, or nothing is known of the standing. */
  const notNamed = $derived(standing === undefined ? undefined : null)
  const others = $derived.by(() => {
    const first = new Set(waitedOn.map(({ question }) => question.id))
    return questions.filter((question) => !first.has(question.id))
  })
  const forYou = $derived(questionCards(others, 'you', now))
  const technical = $derived(questionCards(others, 'operator', now))
  const decisions = $derived(waitedOn.length + forYou.filter((q) => q.status === 'open').length)
  const technicalOpen = $derived(technical.filter((q) => q.status === 'open').length)
  const counted = $derived(waiting.held.length + waiting.setAside.length > 0)
  /**
   * Ruling 40 (3): the run waits for a person and no card above says so (a stand with no question: paused, a
   * person's halt, not scheduled, a hold): the lane says it, as the statement does, never "No decisions needed".
   */
  const standingWait = $derived(
    waitedOn.length === 0 ? (standing?.find((entry) => entry.actor.who === 'person') ?? null) : null,
  )
  /** A task held on a question shown first and open (ruling 39) is counted there, not named again. */
  const shownFirst = $derived(new Set(waitedOn.map(({ question }) => question.id)))
  let technicalCollapsed = $state(true)

  // RS-2: an address that names one question (`#question-<id>`, a record of the run's standing) opens it,
  // also when it is a technical issue, which is collapsed by default; a question the run stands on is shown
  // open already (ruling 39), and the address scrolls to it below the standing.
  let named = $state(typeof location === 'undefined' ? '' : location.hash)
  $effect(() => {
    const follow = () => (named = location.hash)
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  })
  /** The address acted on: once opened, the owner may collapse the lane again. */
  let opened = ''
  $effect(() => {
    const id = decodeURIComponent(named.replace(/^#/, ''))
    const isNamed = (question: Question) => questionAnchor(question.id) === id
    const inTechnical = technical.some(isNamed)
    if (id === opened || !(inTechnical || waitedOn.some(({ question }) => isNamed(question)))) return
    opened = id
    if (inTechnical) technicalCollapsed = false
    void tick().then(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }))
  })
</script>


{#snippet card(question: Question, by: Standing | undefined | null)}
  <QuestionCard
    {projectId}
    {question}
    task={question.taskId ? tasks.get(question.taskId) : undefined}
    {actions}
    standing={by}
    {ratchetLine}
    setAside={waiting.setAside}
  />
{/snippet}

<section class="needs" id="needs-you" aria-label="Needs you" data-testid="needs-you">
  {#if waitedOn.length > 0}
    <div class="lane" data-testid="lane-waited-on">
      {#each waitedOn as { question, standing: by } (question.id)}
        {@render card(question, by)}
      {/each}
    </div>
  {/if}
  <div class="lane" data-testid="lane-you">
    <div class="summary" data-testid="statement-needs">
      {#if decisions}
        <h2><Icon name="question" size={18}/>{decisions} {decisions===1 ? 'question' : 'questions'} for you</h2>
      {/if}
      {#if counted || standingWait}
        <p class="waiting" data-testid="needs-you-waiting">
          {#if standingWait && decisions===0}
            <a class="standing-line" href="#standing" data-testid="needs-you-standing"
              >{standingNeedsWords(STANDING_WORDS[standingWait.kind])}</a>
          {/if}
          <WaitingForYou {projectId} held={waiting.held} setAside={waiting.setAside} shown={shownFirst} />
        </p>
      {:else if decisions===0}
        <p class="clear"><Icon name="check" size={16}/><span>No decisions needed</span></p>
      {/if}
      {#if decisions===0 && technicalOpen>0}
        <p class="technical">{technicalOpen} {technicalOpen===1 ? 'technical issue is' : 'technical issues are'} open for the run operator.</p>
      {/if}
    </div>
    {#each forYou as question (question.id)}
      {@render card(question, notNamed)}
    {/each}
  </div>
  {#if technical.length > 0}
    <Panel
      title={technicalOpen ? 'Technical issues' : 'Recently resolved issues'}
      count={technicalOpen || undefined}
      collapsible
      bind:collapsed={technicalCollapsed}
      level={3}
      testid="lane-technical"
    >
      <div class="lane">
        {#each technical as question (question.id)}
          {@render card(question, notNamed)}
        {/each}
      </div>
    </Panel>
  {/if}
</section>

<style>
  .needs, .lane {
    display: grid;
    gap: var(--sp-2);
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    align-items: center;
    overflow-wrap: anywhere;
  }
  .clear, .technical {
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .clear :global(svg) {
    color: var(--ok);
    margin-right: var(--sp-1);
  }
  .standing-line, h2 {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .standing-line { text-decoration: underline; }
  .waiting {
    display: grid;
    gap: var(--sp-1);
  }
</style>
