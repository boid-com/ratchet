<script lang="ts">
  import type { TaskView } from '@ratchet-ui/shared'
  import { useActions } from '../../../lib/live/actions.svelte.ts'
  import CommandButton from '../../../lib/live/CommandButton.svelte'
  import { commands } from '../../../lib/live/commands.svelte.ts'
  import { useJournal, useProject } from '../../../lib/live/use.svelte.ts'
  import Panel from '../../../lib/ui/Panel.svelte'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import { pathOf, projectHref } from '../../../router.ts'
  import { authorWords } from '../../steer/words.ts'
  import GuidanceComposer from './GuidanceComposer.svelte'
  import { finished, showsGuidance, TaskGuidance } from './guidance.svelte.ts'
  import { lifeOf, tryAfter } from './life.ts'
  import { WorkerWords, workerRun } from './words.svelte.ts'

  /**
   * Guidance for one task (UX §5.4: above the try panes; PRODUCT GDN-1…3): the messages sent to it with their
   * life, and the composer. Not shown on an observe-only project with no messages; on a project whose Ratchet
   * cannot take guidance for one task, it points to the standing decisions instead (ARCHITECTURE §14).
   */
  let { projectId, view }: { projectId: string; view: TaskView } = $props()

  /** How often a thread with a message waiting for a running worker is read again. */
  const RECEIPT_REFRESH_MS = 3000
  /** How often a running try's words about its messages are read again. */
  const WORDS_REFRESH_MS = 5000

  const project = useProject(() => projectId || null)
  const journal = useJournal(() => projectId || null)
  // Ask for the catalogue once the project is read: before, its mode is unknown and a second fetch would follow.
  const actions = useActions(
    () => (project.current?.project ? projectId || null : null),
    () => project.current?.project?.mode ?? null,
  )

  const taskId = $derived(view.task.id)
  let data = $state.raw<TaskGuidance | null>(null)
  $effect.pre(() => {
    const store = new TaskGuidance(projectId, taskId)
    data = store
    void store.load()
  })
  $effect(() => {
    const events = journal.current?.events
    if (events !== undefined) data?.observe(events)
  })

  // A message waiting for a running worker turns "read" from the runner's receipt, which no journal event
  // announces: while one waits, read the thread again every few seconds (and only then).
  const awaitingWorker = $derived(
    data?.list.status === 'ready' &&
      data.list.value.some((message) => message.state === 'pending' && message.live === true),
  )
  $effect(() => {
    if (!awaitingWorker) return
    const timer = setInterval(() => void data?.load(), RECEIPT_REFRESH_MS)
    return () => clearInterval(timer)
  })

  // Follow-up item 4: under each message delivered during a try, the worker's own words about it. Read when the
  // thread or the tries change (a try that ends brings Ratchet's record of what it was given), and every few
  // seconds while such a try runs.
  const words = $derived(new WorkerWords(projectId))
  const deliveredTries = $derived([
    ...new Set(
      (data?.list.status === 'ready' ? data.list.value : []).flatMap((message) =>
        message.state === 'delivered' && message.attempt !== null ? [message.attempt] : [],
      ),
    ),
  ])
  $effect(() => {
    view.attempts
    for (const attempt of deliveredTries) void words.load(workerRun(taskId, attempt))
  })
  const wordsRunning = $derived(
    deliveredTries.filter((n) => view.attempts.some((a) => a.n === n && a.outcome === null)),
  )
  $effect(() => {
    const running = wordsRunning
    if (running.length === 0) return
    const timer = setInterval(() => {
      for (const attempt of running) void words.load(workerRun(taskId, attempt))
    }, WORDS_REFRESH_MS)
    return () => clearInterval(timer)
  })

  const tell = $derived(actions.catalogue['task.tell'])
  const clear = $derived(actions.available('task.tell.clear'))
  const list = $derived(data?.list.status === 'ready' ? data.list.value : [])
  const done = $derived(finished(view.task.status))
  const showPanel = $derived(showsGuidance(list.length, tell, done))
</script>

{#if data !== null && showPanel}
  <section class="guidance" data-testid="guidance-panel">
    <Panel title="Guidance" count={list.length || undefined}>
      {#if list.length > 0}
        <ol class="thread" data-testid="guidance-thread">
          {#each list as message (message.id)}
            {@const life = lifeOf(
              message,
              message.commandId === null ? undefined : commands.get(message.commandId),
              view.attempts,
            )}
            {@const after =
              message.state === 'delivered' || message.state === 'briefed' ? tryAfter(view.attempts, message.attempt) : null}
            <li data-testid="guidance-message" data-state={message.state}>
              <div class="head">
                <span class="who">
                  {#if message.ratchetId !== null}<span class="id" data-testid="guidance-id">{message.ratchetId}</span>{/if}
                  {authorWords(message.author)}
                </span>
                <span class="when"><RelativeTime at={message.createdAt} /></span>
              </div>
              <p class="text">{message.text}</p>
              <div class="life">
                <span class="state" data-tone={life.tone} data-testid="guidance-life">
                  {life.text}{#if life.at}, <RelativeTime at={life.at} />{/if}
                </span>
                {#if after !== null}<span class="after" data-testid="guidance-after">→ {after}</span>{/if}
                {#if message.state === 'pending' && message.ratchetId !== null && clear !== null}
                  <CommandButton
                    {projectId}
                    action="task.tell.clear"
                    params={{ taskId, guidanceId: message.ratchetId }}
                    spec={clear}
                    label="Withdraw"
                    size="sm"
                    variant="quiet"
                    testid="guidance-withdraw"
                  />
                {/if}
              </div>
              {#if message.state === 'delivered' && message.attempt !== null && message.ratchetId !== null}
                {@const run = workerRun(taskId, message.attempt)}
                {@const said = words.about(run, message.ratchetId)}
                {#if said !== null && said.quotes.length > 0}
                  <div class="words" data-testid="guidance-words">
                    <span class="words-head">What the worker wrote about it:</span>
                    {#each said.quotes as quote, i (i)}
                      <blockquote>
                        <p>“{quote.text}”</p>
                        <a href={words.href(run, quote.eventId)} data-testid="guidance-words-link">In the transcript</a>
                      </blockquote>
                    {/each}
                    {#if said.more > 0}
                      <span class="words-more">{said.more === 1 ? 'One more sentence names' : `${said.more} more sentences name`} it in the
                        <a href={pathOf('p', projectId, 'runs', run)}>transcript</a>.</span>
                    {/if}
                  </div>
                {/if}
              {/if}
            </li>
          {/each}
        </ol>
      {/if}

      {#if tell?.available && !done}
        <GuidanceComposer {data} attempts={view.attempts} />
      {:else if tell?.unavailableReason === 'missing-capability' && !done}
        <p class="dim" data-testid="guidance-unavailable">
          This project's Ratchet cannot take a message for one task. Put it in the
          <a href={projectHref(projectId, 'steer')}>standing decisions</a> instead: every brief includes them.
        </p>
      {:else if done}
        <p class="dim" data-testid="guidance-finished">This task is finished: guidance can no longer reach it.</p>
      {/if}
    </Panel>
  </section>
{/if}

<style>
  .thread {
    margin: 0 0 var(--sp-3);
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
  .id {
    margin-right: var(--sp-1);
    font-family: var(--mono);
    color: var(--text-dim);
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
  .after {
    color: var(--text-dim);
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
  .words {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin-top: var(--sp-1);
    font-size: var(--fs-13);
  }
  .words-head,
  .words-more {
    color: var(--text-dim);
  }
  blockquote {
    margin: 0;
    padding: var(--sp-1) var(--sp-2);
    border-left: 2px solid var(--border-strong);
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-1) var(--sp-2);
  }
  blockquote p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .words a {
    text-decoration: underline;
    white-space: nowrap;
  }
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  /* A link in running text is told apart by more than its colour (WCAG 1.4.1). */
  .dim a {
    text-decoration: underline;
  }
</style>
