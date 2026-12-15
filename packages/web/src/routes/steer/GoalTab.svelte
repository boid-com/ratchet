<script lang="ts">
  import {
    type ActionSpec,
    type GoalState,
    goalProblems,
    type RatchetLine,
    REDACTED_TEXT,
    withRatchetLine,
  } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Banner from '../../lib/ui/Banner.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import DiffView from '../../lib/ui/DiffView.svelte'
  import { showRange } from '../../lib/ui/focus.ts'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Meter from '../../lib/ui/Meter.svelte'

  /**
   * The project's goal (CORE-5, `goal set --file --approve`): the text every brief, plan and review works
   * toward, changed here as one catalogue command. What changes is shown as a diff before anything is sent,
   * and the command asks for confirmation. Offered only where the project's Ratchet can set a goal and the
   * project is operated from here; otherwise the goal is shown read only, with why.
   */
  let {
    projectId,
    goal,
    paths,
    spellings,
    spec,
    onchanged,
    ratchetLine = null,
  }: {
    projectId: string
    /** The goal as Ratchet holds it now. */
    goal: GoalState
    paths: { repo: string; stateDir: string }
    spellings: { repo: string[]; stateDir: string[] }
    /** The catalogue's `goal.set`; absent or unavailable: read only. */
    spec: ActionSpec | undefined
    onchanged: () => void
    /** The project's own Ratchet line, which a command named here starts with (RS-CMD); null: unknown. */
    ratchetLine?: RatchetLine | null
  } = $props()

  /** The text in force: the approved goal, else what GOAL.md holds (a goal never approved). */
  const inForce = $derived(goal.approved?.text ?? goal.pending?.text ?? '')
  let draft = $state(untrack(() => inForce))
  let base = $state(untrack(() => inForce))
  /** GOAL.md's revision when the edit started: the command sends it, so a goal changed meanwhile is refused. */
  let baseRevision = $state(untrack(() => goal.revision))
  let textarea = $state<HTMLTextAreaElement | null>(null)

  const editable = $derived(spec?.available === true)
  /** The goal holds something this page hides as a secret: a change made here would have to replace it. */
  const masked = $derived(inForce.includes(REDACTED_TEXT))
  const dirty = $derived(draft !== base)
  /** Someone set the goal (or wrote GOAL.md) while this text was being edited. */
  const conflict = $derived(dirty && goal.revision !== baseRevision)
  const chars = $derived(draft.length)
  const problems = $derived(dirty ? goalProblems(draft, paths, goal.limit, spellings) : [])
  const canSend = $derived(editable && dirty && !conflict && problems.length === 0)

  // Follow Ratchet's goal while nothing is being edited; adopt it when it equals the draft (our own change).
  $effect(() => {
    const text = inForce
    const revision = goal.revision
    untrack(() => {
      if (!dirty || draft === text) {
        draft = text
        base = text
        baseRevision = revision
      }
    })
  })

  /** Keep my text: what changes is now shown against the goal set meanwhile, and sending replaces it. */
  function keepMine(): void {
    base = inForce
    baseRevision = goal.revision
  }

  function discard(): void {
    draft = inForce
    base = inForce
    baseRevision = goal.revision
  }

  /** Start from the text GOAL.md holds but nobody approved. */
  function editPending(): void {
    if (goal.pending === null) return
    base = inForce
    baseRevision = goal.revision
    draft = goal.pending.text
    textarea?.focus()
  }
</script>

<section class="goal" data-testid="goal-tab" aria-labelledby="goal-title">
  <header>
    <div class="title">
      <h2 id="goal-title">Goal</h2>
      <p class="purpose">
        What the whole project works toward. It goes whole into every brief, plan and review, and the run checks
        whether the work meets it.
      </p>
    </div>
    <div class="size" data-testid="goal-size">
      <Meter
        value={chars}
        max={goal.limit}
        warnAt={0.9}
        label="Size against the most a goal may have"
        text="{chars.toLocaleString('en')} of {goal.limit.toLocaleString('en')} characters"
      />
    </div>
  </header>

  <p class="version" data-testid="goal-approved">
    {#if goal.approved !== null}
      Approved{#if goal.approved.approvedAt !== null}&nbsp;<LocalTime at={goal.approved.approvedAt} />{/if}.
    {:else}
      No goal is approved: Ratchet starts no work until one is.
    {/if}
    {#if dirty}<span class="edited" data-testid="goal-edited">· edited, not sent</span>{/if}
  </p>

  {#if masked && editable}
    <Banner tone="warn" testid="goal-masked">
      Part of the goal looks like a secret, so this page shows it as “{REDACTED_TEXT}”. A change sent from here
      would replace the hidden text, so it is refused until that marker is gone: rewrite that part, or change the
      goal with <code data-testid="goal-masked-command">{withRatchetLine('ratchet goal set', ratchetLine)}</code>
      instead.
    </Banner>
  {/if}

  {#if conflict}
    <Banner tone="warn" testid="goal-conflict">
      The goal changed while you were editing. Changing it now would replace that text.
      {#snippet actions()}
        <Button size="sm" onclick={keepMine} data-testid="goal-keep-mine">Keep my text</Button>
        <Button size="sm" variant="quiet" onclick={discard} data-testid="goal-take-theirs">Take theirs</Button>
      {/snippet}
    </Banner>
  {/if}

  {#if goal.pending !== null && goal.approved !== null}
    <Banner tone="warn" testid="goal-pending">
      GOAL.md holds another text that nobody approved; work goes on under the approved goal until it is.
      {#snippet actions()}
        {#if editable}<Button size="sm" onclick={editPending} data-testid="goal-edit-pending">Start from it</Button>{/if}
      {/snippet}
    </Banner>
  {/if}

  <label class="sr-only" for="goal-text">Goal</label>
  <textarea
    id="goal-text"
    bind:this={textarea}
    bind:value={draft}
    readonly={!editable}
    spellcheck="true"
    rows="14"
    aria-describedby={problems.length > 0 ? 'goal-problems' : undefined}
    aria-invalid={problems.length > 0}
    data-testid="goal-text"
  ></textarea>

  {#if problems.length > 0}
    <ul class="problems" id="goal-problems" data-testid="goal-problems">
      {#each problems as problem, i (i)}
        <li data-code={problem.code}>
          <span>{problem.message}</span>
          {#if problem.span !== null}
            {@const span = problem.span}
            <Button size="sm" variant="quiet" onclick={() => showRange(textarea,span)}>Show</Button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if canSend}
    <div class="change" data-testid="goal-change">
      <h3>What changes</h3>
      <DiffView
        before={base}
        after={draft}
        beforeLabel={goal.approved === null ? 'GOAL.md now' : 'The goal now'}
        afterLabel="After the change"
        testid="goal-diff"
      />
    </div>
  {/if}

  <footer>
    {#if editable && spec !== undefined}
      <span class="hint" data-testid="goal-hint">
        {!dirty
          ? 'Edit the text to change the goal.'
          : conflict
            ? 'Choose which text to keep before changing the goal.'
            : problems.length > 0
            ? 'Resolve the problems above to change the goal.'
            : 'Read what changes above, then change the goal.'}
      </span>
      <span class="buttons">
        {#if dirty}<Button variant="quiet" onclick={discard} data-testid="goal-discard">Discard changes</Button>{/if}
        <CommandButton
          {projectId}
          action="goal.set"
          params={{ text: draft }}
          seen={{ 'goal:goal': baseRevision }}
          {spec}
          label="Change the goal"
          variant="primary"
          disabled={!canSend}
          onresult={(command) => {
            if (command.state === 'done') onchanged()
          }}
          testid="goal-set"
        />
      </span>
    {:else}
      <span class="hint" data-testid="goal-read-only">
        {spec === undefined
          ? 'Reading what this project allows…'
          : spec.unavailableReason === 'missing-capability'
            ? `This project’s Ratchet cannot set a goal from here (it has no “goal set”): change GOAL.md and run “${withRatchetLine('ratchet goal approve', ratchetLine)}”.`
            : 'This project is observed only: its goal is changed with Ratchet’s own commands.'}
      </span>
    {/if}
  </footer>
</section>

<style>
  .goal {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    min-width: 0;
    max-width: 960px;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .title {
    min-width: 0;
    flex: 1 1 320px;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  h3 {
    margin: 0 0 var(--sp-2);
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
  }
  .purpose {
    margin: var(--sp-1) 0 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .size {
    flex: 0 1 300px;
    display: flex;
    min-width: 200px;
  }
  .size :global(.meter) {
    flex: 1;
  }
  .version {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .edited {
    color: var(--warn);
  }
  textarea {
    width: 100%;
    min-height: 200px;
    resize: vertical;
    box-sizing: border-box;
    padding: var(--sp-3);
    font: inherit;
    font-family: var(--mono);
    font-size: var(--fs-13);
    line-height: 1.5;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  textarea[readonly] {
    color: var(--text-dim);
  }
  textarea[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .problems {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .problems li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    color: var(--bad);
    background: var(--bad-bg);
    border-radius: var(--radius);
    font-size: var(--fs-13);
  }
  .change {
    min-width: 0;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .hint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .buttons {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  @media (max-width: 699px) {
    .goal {
      padding: var(--sp-3);
    }
    .size {
      flex-basis: 100%;
    }
  }
</style>
