<script lang="ts">
  import { type DiscoveryPlan, DiscoveryResponseSchema } from '@ratchet-ui/shared'
  import { api, errorWords } from '../../lib/live/api.ts'
  import AgentText from '../../lib/ui/AgentText.svelte'

  /**
   * The product plan as Ratchet shows it (`discovery show`, lane A's `GET …/discovery`), read on the plan's
   * card before it is approved (lane R, NOW-2 high: the card showed nothing of the plan). Read when opened:
   * a plan can be long. `onread` hands the card the revision that was read, so approving approves that one.
   */
  let {
    projectId,
    revision,
    onread,
  }: {
    projectId: string
    /** The revision the card decides on; null when the server sent no decision (nothing is approved here then). */
    revision: string | null
    onread: (revision: string | null) => void
  } = $props()

  let plan = $state.raw<DiscoveryPlan | null>(null)
  let problem = $state<string | null>(null)
  let reading = $state(false)

  async function read(): Promise<void> {
    reading = true
    problem = null
    try {
      const answer = await api.get(`/api/projects/${encodeURIComponent(projectId)}/discovery`, DiscoveryResponseSchema)
      plan = answer.plan
      if (answer.plan === null) problem = 'This project has no product plan any more.'
      onread(answer.plan?.revision ?? null)
    } catch (error) {
      problem = `The plan could not be read: ${errorWords(error)}`
    } finally {
      reading = false
    }
  }

  const newer = $derived(plan !== null && revision !== null && plan.revision !== revision)
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
</script>

<details
  class="plan"
  data-testid="plan-reading"
  ontoggle={(event) => {
    if (event.currentTarget.open && plan === null && !reading) void read()
  }}
>
  <summary>Read the plan</summary>
  {#if reading}
    <p class="dim">Reading the plan…</p>
  {:else if problem !== null}
    <p class="problem" role="alert">{problem}</p>
  {:else if plan !== null}
    {#if newer}
      <p class="problem" role="alert" data-testid="plan-newer">
        The plan changed: what you read is not the version this card approves.
        <button type="button" class="again" onclick={() => void read()}>Read it again</button>
      </p>
    {/if}
    <AgentText text={plan.summary} author="The plan's summary, as the planner wrote it:" maxChars={2000} />
    <h4>{plural(plan.requirements.length, 'requirement', 'requirements')}</h4>
    <ol class="items" data-testid="plan-requirements">
      {#each plan.requirements as requirement (requirement.id)}
        <li>
          <p><code>{requirement.id}</code> <span class="dim">{requirement.disposition}</span> · “{requirement.source}”</p>
          {#if requirement.acceptance.length > 0}
            <ul class="sub">
              {#each requirement.acceptance as line, i (i)}<li>{line}</li>{/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ol>
    <h4>
      {plan.elements.length === 1 ? '1 element, reviewed on its own' : `${plan.elements.length} elements, each reviewed on its own`}
    </h4>
    <ol class="items" data-testid="plan-elements">
      {#each plan.elements as element (element.id)}
        <li>
          <p><strong>{element.title}</strong> <code>{element.id}</code></p>
          <p>{element.outcome}</p>
          {#if element.dependsOn.length > 0}<p class="dim">After {element.dependsOn.join(', ')}</p>{/if}
          {#if element.criteria.length > 0}
            <p class="dim">You will check its preview against:</p>
            <ol class="sub">
              {#each element.criteria as line, i (i)}<li>{line}</li>{/each}
            </ol>
          {:else if element.reviewBy === 'checks'}
            <p class="dim">Its technical checks decide its review.</p>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</details>

<style>
  .plan {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--sp-2) var(--sp-3);
    font-size: var(--fs-13);
  }
  summary {
    cursor: pointer;
    font-weight: var(--fw-strong);
  }
  h4 {
    margin: var(--sp-3) 0 var(--sp-1);
    font-size: var(--fs-13);
  }
  .items {
    display: grid;
    gap: var(--sp-2);
    margin: 0;
    padding-left: var(--sp-6);
  }
  .items p {
    margin: 0;
  }
  .sub {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-6);
  }
  .dim {
    color: var(--text-dim);
  }
  .problem {
    margin: var(--sp-2) 0;
    color: var(--bad);
  }
  .again {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    text-decoration: underline;
    cursor: pointer;
  }
</style>
