<script lang="ts">
  import type { ActionSpec, JournalEvent } from '@ratchet-ui/shared'
  import { commands } from '../../../lib/live/commands.svelte.ts'
  import { useJournal } from '../../../lib/live/use.svelte.ts'
  import Panel from '../../../lib/ui/Panel.svelte'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../../router.ts'
  import GuidanceComposer from '../../task/guidance/GuidanceComposer.svelte'
  import { lifeOf, roleRunId } from '../../task/guidance/life.ts'
  import { JournalCue } from '../refetch.ts'
  import { authorWords } from '../words.ts'
  import { type GuidedRole, RoleGuidance } from './role-guidance.svelte.ts'

  /**
   * Guidance to the planner or the manager (PRODUCT GDN-4): a composer that runs the role now with the text,
   * and the messages sent to it, newest first, each with the plan or review it ran with (that role's next run).
   */
  let {
    projectId,
    role,
    spec,
  }: {
    projectId: string
    role: GuidedRole
    /** The catalogue's `plan.guidance` or `manager.now`; absent or unavailable: no composer. */
    spec: ActionSpec | undefined
  } = $props()

  const WORDS = {
    planner: {
      title: 'Plan with this in mind',
      subtitle: 'The planner proposes the next tasks.',
      where:
        'Sending runs the planner now; your text goes into its prompt as a hypothesis, not a change of what the project must achieve. The tasks it proposes appear on the Work page.',
      send: 'Run the planner with it',
      placeholder: 'For example: build the first level before any polish.',
      run: 'its plan',
    },
    manager: {
      title: 'Review now, considering this',
      subtitle: 'The manager reviews the whole run.',
      where:
        'Sending runs the manager’s review now, even if none is due, with your text as its note. A cloud model call.',
      send: 'Run the review with it',
      placeholder: 'For example: look at why the jungle tasks keep failing.',
      run: 'its review',
    },
  } as const
  const words = $derived(WORDS[role])

  let data = $state.raw<RoleGuidance | null>(null)
  $effect.pre(() => {
    const store = new RoleGuidance(projectId, role)
    data = store
    void store.load()
  })

  // The role's run is recorded in the journal; a message queued for the lock moves on with its command.
  const journal = useJournal(() => projectId || null)
  const RUN_EVENTS = new Set(['plan.result', 'manager.result', 'human.action'])
  const cue = new JournalCue((event: JournalEvent) => RUN_EVENTS.has(event.type))
  $effect(() => {
    const events = journal.current?.events
    if (events !== undefined && cue.look(events)) void data?.load()
  })
  const list = $derived(data?.list.status === 'ready' ? data.list.value : [])
  const moving = $derived(
    list
      .filter((message) => message.state === 'queued' && message.commandId !== null)
      .map((message) => `${message.id}:${commands.get(message.commandId as string)?.state}`)
      .join(),
  )
  $effect(() => {
    if (moving !== '') void data?.load()
  })

  const runHref = (id: string) => pathOf('p', projectId, 'runs', id)
  const show = $derived(list.length > 0 || spec?.available === true || spec?.unavailableReason === 'missing-capability')
</script>

{#if data !== null && show}
  <section class="role" data-testid="role-guidance-{role}">
    <Panel title={words.title} subtitle={words.subtitle} count={list.length || undefined}>
      {#if spec?.available}
        <GuidanceComposer
          {data}
          where={words.where}
          label="Your message"
          sendLabel={words.send}
          placeholder={words.placeholder}
          id="{role}-guidance"
        />
      {:else if spec?.unavailableReason === 'missing-capability'}
        <p class="dim" data-testid="role-guidance-unavailable">
          This project’s Ratchet cannot take a message for the {role} (it needs a newer release).
        </p>
      {/if}
      {#if list.length > 0}
        <ol class="thread" data-testid="role-guidance-thread">
          {#each list as message (message.id)}
            {@const life = lifeOf(message, message.commandId === null ? undefined : commands.get(message.commandId))}
            {@const run = roleRunId(message)}
            <li data-testid="role-guidance-message" data-state={message.state}>
              <div class="head">
                <span class="who">{authorWords(message.author)}</span>
                <span class="when"><RelativeTime at={message.createdAt} /></span>
              </div>
              <p class="text">{message.text}</p>
              <div class="life">
                <span class="state" data-tone={life.tone} data-testid="role-guidance-life">{life.text}</span>
                {#if run !== null}<a href={runHref(run)} data-testid="role-guidance-run">{words.run}</a>{/if}
              </div>
            </li>
          {/each}
        </ol>
      {/if}
    </Panel>
  </section>
{/if}

<style>
  .role {
    min-width: 0;
  }
  .thread {
    margin: var(--sp-3) 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .thread li {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-2) var(--sp-3);
    border-left: 3px solid var(--accent);
    background: var(--surface-2);
    border-radius: var(--radius);
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--sp-2);
    font-size: var(--fs-12);
  }
  .who {
    font-weight: var(--fw-strong);
    color: var(--accent);
  }
  .when {
    color: var(--text-faint);
  }
  .text {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .life {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-13);
  }
  .life a {
    text-decoration: underline;
  }
  .state[data-tone='ok'] {
    color: var(--ok);
  }
  .state[data-tone='run'] {
    color: var(--run);
  }
  .state[data-tone='wait'] {
    color: var(--wait);
  }
  .state[data-tone='mute'] {
    color: var(--text-dim);
  }
  .state[data-tone='bad'] {
    color: var(--bad);
  }
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
</style>
