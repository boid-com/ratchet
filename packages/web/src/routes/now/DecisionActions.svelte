<script lang="ts">
  import type { ActionName, ClientDecision } from '@ratchet-ui/shared'
  import type { ActionsState } from '../../lib/live/actions.svelte.ts'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Button from '../../lib/ui/Button.svelte'

  /**
   * The buttons of Ratchet's own decisions for the user (ruling 14, NOW-2): approve the product plan, or
   * accept a preview / ask for changes to it. Each names the exact revision or preview the user saw
   * (`clientDecision`, lane A), so a newer one is refused as stale instead of being approved unseen.
   */
  let {
    projectId,
    questionId,
    decision,
    actions,
    read = false,
  }: {
    projectId: string
    /** The card's id, `discovery:plan` or `discovery:<element>`. */
    questionId: string
    decision: ClientDecision
    actions: ActionsState
    /** For the plan: the user has read exactly this revision on the card (approving is offered only then). */
    read?: boolean
  } = $props()

  let mode = $state<'approve' | 'accept' | 'change' | null>(null)
  let words = $state('')
  /** The one box of a server that does not send the criteria's texts. */
  let checked = $state(false)
  /** One box per numbered review criterion: Ratchet records that the user confirmed each (lane R, NOW-2). */
  let ticked = $state<boolean[]>([])

  const criteriaTexts = $derived(decision.kind === 'element' ? (decision.reviewCriteria ?? []) : [])
  const steps = $derived(decision.kind === 'element' ? (decision.reviewSteps ?? []) : [])
  const confirmed = $derived(criteriaTexts.length > 0 ? criteriaTexts.every((_, i) => ticked[i] === true) : checked)
  /** The numbers sent with the acceptance: exactly the ones ticked (all of them, or the button is not offered). */
  const confirmedNumbers = $derived(
    decision.kind !== 'element'
      ? []
      : criteriaTexts.length > 0
        ? criteriaTexts.flatMap((_, i) => (ticked[i] === true ? [i + 1] : []))
        : Array.from({ length: decision.criteria }, (_, i) => i + 1),
  )

  const approveSpec = $derived(decision.kind === 'plan' ? actions.available('discovery.approve' as ActionName) : null)
  const acceptSpec = $derived(decision.kind === 'element' ? actions.available('discovery.accept' as ActionName) : null)
  const changeSpec = $derived(
    decision.kind === 'element' ? actions.available('discovery.feedback' as ActionName) : null,
  )
  const seen = $derived<Record<string, string>>({
    [`question:${questionId}`]: decision.kind === 'plan' ? decision.revision : decision.presentation,
  })

  function begin(next: 'approve' | 'accept' | 'change'): void {
    mode = next
    words = ''
    checked = false
    ticked = criteriaTexts.map(() => false)
  }
</script>

{#if mode === null}
  <div class="buttons">
    {#if decision.kind === 'plan' && approveSpec && read}
      <Button size="sm" variant="primary" onclick={() => begin('approve')} data-testid="decision-approve-open"
        >Approve the plan…</Button
      >
    {:else if decision.kind === 'plan' && approveSpec}
      <p class="dim" data-testid="decision-read-first">Read the plan first: approving approves exactly the plan you read.</p>
    {:else if decision.kind === 'element'}
      {#if acceptSpec}
        <Button size="sm" variant="primary" onclick={() => begin('accept')} data-testid="decision-accept-open"
          >Accept the preview…</Button
        >
      {/if}
      {#if changeSpec}
        <Button size="sm" onclick={() => begin('change')} data-testid="decision-change-open">Request changes…</Button>
      {/if}
    {/if}
  </div>
{:else}
  <div class="form" data-testid="decision-form">
    {#if mode === 'approve' && decision.kind === 'plan' && approveSpec}
      <label for="{questionId}-words">Your confirmation, in your own words</label>
      <textarea
        id="{questionId}-words"
        bind:value={words}
        rows="2"
        maxlength="2000"
        placeholder="I have read the plan and approve it."
        data-testid="decision-words"></textarea>
      <p class="dim">Ratchet records these words with the approval of exactly the plan you were shown.</p>
      <div class="buttons">
        {#if words.trim() !== ''}
        <CommandButton
          {projectId}
          action="discovery.approve"
          params={{ revision: decision.revision, confirmation: words.trim() }}
          spec={approveSpec}
          {seen}
          label="Approve this plan"
          variant="primary"
          testid="decision-approve"
        />
      {/if}
        <Button variant="quiet" size="sm" onclick={() => (mode = null)}>Cancel</Button>
      </div>
    {:else if mode === 'accept' && decision.kind === 'element' && acceptSpec}
      {#if steps.length > 0}
        <p class="label">How to check the preview</p>
        <ol class="steps" data-testid="decision-steps">
          {#each steps as step, i (i)}<li>{step}</li>{/each}
        </ol>
      {/if}
      {#if criteriaTexts.length > 0}
        <fieldset class="criteria" data-testid="decision-criteria-list">
          <legend>Tick each review criterion the preview meets</legend>
          {#each criteriaTexts as text, i (i)}
            <label class="check">
              <input type="checkbox" bind:checked={ticked[i]} data-testid={`decision-criterion-${i + 1}`} />
              <span><span class="n">{i + 1}.</span> {text}</span>
            </label>
          {/each}
        </fieldset>
        {#if !confirmed}
          <p class="dim">Accepting needs every criterion. If one does not hold, request changes instead.</p>
        {/if}
      {:else}
        <label class="check">
          <input type="checkbox" bind:checked data-testid="decision-criteria" />
          I checked the preview against all {decision.criteria}
          {decision.criteria === 1 ? 'review criterion' : 'review criteria'}
        </label>
      {/if}
      <label for="{questionId}-words">What you think of it</label>
      <textarea id="{questionId}-words" bind:value={words} rows="2" maxlength="8000" data-testid="decision-words"
      ></textarea>
      <div class="buttons">
        {#if confirmed && words.trim() !== ''}
        <CommandButton
          {projectId}
          action="discovery.accept"
          params={{
            elementId: decision.element,
            presentation: decision.presentation,
            criteria: confirmedNumbers,
            feedback: words.trim(),
          }}
          spec={acceptSpec}
          {seen}
          label="Accept this preview"
          variant="primary"
          testid="decision-accept"
        />
      {/if}
        <Button variant="quiet" size="sm" onclick={() => (mode = null)}>Cancel</Button>
      </div>
    {:else if mode === 'change' && decision.kind === 'element' && changeSpec}
      <label for="{questionId}-words">What should change</label>
      <textarea id="{questionId}-words" bind:value={words} rows="3" maxlength="8000" data-testid="decision-words"
      ></textarea>
      <div class="buttons">
        {#if words.trim() !== ''}
        <CommandButton
          {projectId}
          action="discovery.feedback"
          params={{ elementId: decision.element, presentation: decision.presentation, feedback: words.trim() }}
          spec={changeSpec}
          {seen}
          label="Send the change request"
          testid="decision-change"
        />
      {/if}
        <Button variant="quiet" size="sm" onclick={() => (mode = null)}>Cancel</Button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .form {
    display: grid;
    gap: var(--sp-2);
  }
  label {
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
  }
  .check {
    display: flex;
    gap: var(--sp-2);
    align-items: baseline;
    font-weight: var(--fw);
  }
  .label {
    margin: 0;
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
  }
  .steps {
    margin: 0;
    padding-left: var(--sp-6);
    font-size: var(--fs-13);
  }
  .criteria {
    display: grid;
    gap: var(--sp-1);
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .criteria legend {
    padding: 0 var(--sp-1);
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
  }
  .n {
    color: var(--text-dim);
  }
  textarea {
    width: 100%;
    padding: var(--sp-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
</style>
