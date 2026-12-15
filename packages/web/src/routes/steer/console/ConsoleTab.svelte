<script lang="ts">
  import type { ActionName, ActionSpec, ConsoleSession } from '@ratchet-ui/shared'
  import { errorWords } from '../../../lib/live/api.ts'
  import Button from '../../../lib/ui/Button.svelte'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import Conversation from './Conversation.svelte'
  import { consoleApi, useConversation } from './console.svelte.ts'

  /**
   * The Console tab (GDN-6, UX §5.7): earlier conversations, newest first, and the open one; a new
   * conversation starts with its first message. The open conversation is in the URL (`?session=`).
   */
  let {
    projectId,
    session,
    onsession,
    specs,
    observeOnly,
  }: {
    projectId: string
    session: string | null
    onsession: (id: string | null) => void
    specs: Partial<Record<ActionName, ActionSpec>>
    observeOnly: boolean
  } = $props()

  let sessions = $state<ConsoleSession[]>([])
  let listProblem = $state<string | null>(null)
  let first = $state('')
  let starting = $state(false)
  let startProblem = $state<string | null>(null)

  async function refresh(): Promise<void> {
    try {
      sessions = (await consoleApi.list(projectId)).sessions
      listProblem = null
    } catch (error) {
      listProblem = errorWords(error)
    }
  }

  $effect(() => {
    void projectId
    void session
    void refresh()
  })

  const conversation = useConversation(() => (session === null ? null : { project: projectId, session }))

  async function start(): Promise<void> {
    const text = first.trim()
    if (text === '' || starting) return
    starting = true
    startProblem = null
    try {
      const created = await consoleApi.create(projectId, text)
      first = ''
      onsession(created.session.id)
    } catch (error) {
      startProblem = errorWords(error)
    } finally {
      starting = false
    }
  }
</script>

<div class="console" data-testid="console-tab">
  <nav class="sessions" aria-label="Conversations">
    <!-- With no conversation yet, the Ask form below is the new one: a button that switches to it would do nothing. -->
    {#if sessions.length > 0 || session !== null}
      <Button
        size="sm"
        variant={session === null ? 'primary' : 'default'}
        aria-current={session === null ? 'true' : undefined}
        onclick={() => onsession(null)}
        data-testid="console-new"
      >
        New conversation
      </Button>
    {/if}
    {#if listProblem !== null}<p class="problem">The conversations could not be listed: {listProblem}</p>{/if}
    <ul>
      {#each sessions as item (item.id)}
        <li>
          <button
            type="button"
            class="session"
            aria-current={item.id === session ? 'true' : undefined}
            onclick={() => onsession(item.id)}
            data-testid="console-session"
          >
            <span class="title">{item.title}</span>
            <span class="when"><RelativeTime at={item.updatedAt} /></span>
          </button>
        </li>
      {/each}
    </ul>
  </nav>

  <div class="main">
    {#if session === null}
      <form class="start" onsubmit={(event) => { event.preventDefault(); void start() }} data-testid="console-start">
        <h2>Ask the console</h2>
        <p class="intro">
          A cloud model that reads what this page shows — tasks, tries, questions, the journal, settings — and
          answers in plain words.
          {observeOnly
            ? 'This project is observed only, so it can explain but not propose actions.'
            : 'It can propose actions; each one waits for you to confirm it.'}
        </p>
        <label for="console-first" class="sr-only">First message</label>
        <textarea
          id="console-first"
          bind:value={first}
          rows="3"
          placeholder="What is running right now? Why is it idle?"
          onkeydown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              void start()
            }
          }}
          data-testid="console-first"
        ></textarea>
        <div class="row">
          <span class="hint">Each conversation is kept; it costs cloud model calls while it answers.</span>
          <Button type="submit" variant="primary" busy={starting} disabled={first.trim() === ''} data-testid="console-start-send">
            Ask
          </Button>
        </div>
        {#if startProblem !== null}<p class="problem" role="alert">{startProblem}</p>{/if}
      </form>
    {:else if conversation.current !== null}
      <Conversation store={conversation.current} {specs} onretry={() => conversation.retry()} />
    {/if}
  </div>
</div>

<style>
  .console {
    display: grid;
    grid-template-columns: minmax(180px, 240px) minmax(0, 1fr);
    gap: var(--sp-4);
    align-items: start;
  }
  .sessions {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .session {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: var(--sp-2);
    font: inherit;
    text-align: left;
    color: var(--text);
    background: transparent;
    border: 0;
    border-radius: var(--radius);
    cursor: pointer;
  }
  .session:hover,
  .session[aria-current='true'] {
    background: var(--surface-2);
  }
  .session:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .title {
    font-size: var(--fs-13);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }
  .when {
    font-size: var(--fs-12);
    color: var(--text-faint);
  }
  .main {
    min-width: 0;
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .start {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  .intro {
    margin: 0;
    color: var(--text-dim);
    max-width: 72ch;
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: var(--sp-2) var(--sp-3);
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .row {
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
  .problem {
    margin: 0;
    color: var(--bad);
    font-size: var(--fs-13);
  }
  @media (max-width: 899px) {
    .console {
      grid-template-columns: minmax(0, 1fr);
    }
    .main {
      padding: var(--sp-3);
    }
  }
</style>
