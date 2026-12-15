<script lang="ts">
  import type { ActionName, ActionSpec, ConsoleMessage } from '@ratchet-ui/shared'
  import { tick } from 'svelte'
  import { clock } from '../../../lib/format/clock.svelte.ts'
  import { formatDuration } from '../../../lib/format/time.ts'
  import { errorWords } from '../../../lib/live/api.ts'
  import AgentText from '../../../lib/ui/AgentText.svelte'
  import Button from '../../../lib/ui/Button.svelte'
  import ErrorState from '../../../lib/ui/ErrorState.svelte'
  import { sendShortcut } from '../../../lib/ui/focus.ts'
  import Skeleton from '../../../lib/ui/Skeleton.svelte'
  import { authorWords } from '../words.ts'
  import { type ConversationStore, consoleApi } from './console.svelte.ts'
  import ProposalCard from './ProposalCard.svelte'

  /**
   * One conversation with the operator console (UX §5.7): the user's messages, the console's answers
   * (agent text, attributed), what it looked at, its proposed actions as cards, and a composer. Replies
   * stream in through the topic; the view keeps to the newest unless the user has scrolled up.
   */
  let {
    store,
    specs,
    onretry,
  }: {
    store: ConversationStore
    specs: Partial<Record<ActionName, ActionSpec>>
    /** Ask for the conversation again after it could not be read. */
    onretry?: (() => void) | undefined
  } = $props()

  let text = $state('')
  let sending = $state(false)
  let problem = $state<string | null>(null)
  let list = $state<HTMLElement | null>(null)
  let pinned = true

  const thinking = $derived(store.session?.state === 'thinking')
  const since = $derived(store.session === null ? null : Date.parse(store.session.updatedAt))

  function onscroll(): void {
    if (list === null) return
    pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 48
  }

  // Keep the newest message in view while the user has not scrolled away from it.
  $effect(() => {
    void store.messages.length
    void thinking
    if (!pinned || list === null) return
    void tick().then(() => list?.scrollTo({ top: list.scrollHeight }))
  })

  async function send(): Promise<void> {
    const message = text.trim()
    if (message === '' || thinking || sending) return
    sending = true
    problem = null
    try {
      await consoleApi.say(store.projectId, store.sessionId, message)
      text = ''
      pinned = true
    } catch (error) {
      problem = errorWords(error)
    } finally {
      sending = false
    }
  }

  async function stop(): Promise<void> {
    try {
      await consoleApi.stop(store.projectId, store.sessionId)
    } catch (error) {
      problem = errorWords(error)
    }
  }

  const readWords = (message: Extract<ConsoleMessage, { kind: 'read' }>) => {
    const what = message.path === '' || message.path === '/' ? 'the project as it is now' : message.path
    return message.ok ? `Looked at ${what}` : `Could not look at ${what}: ${message.note ?? 'refused'}`
  }
</script>

<section class="conversation" aria-label="Conversation with the console" data-testid="conversation">
  {#if store.status === 'loading'}
    <Skeleton lines={6} label="Reading the conversation" />
  {:else if store.status === 'error' || store.status === 'gone'}
    <ErrorState
      title="The conversation could not be read"
      message={store.problem ?? undefined}
      onretry={store.status === 'error' ? onretry : undefined}
    />
  {:else}
    <ol class="messages" bind:this={list} {onscroll} aria-live="polite" data-testid="console-messages">
      {#each store.messages as message (message.id)}
        <li class="message {message.kind}" data-kind={message.kind} data-testid="console-message">
          {#if message.kind === 'user'}
            <span class="who">{authorWords(message.author)}</span>
            <p class="user-text">{message.text}</p>
          {:else if message.kind === 'assistant'}
            <span class="who">The console</span>
            <AgentText text={message.text} markdown />
          {:else if message.kind === 'read'}
            <span class="looked" class:failed={!message.ok}>{readWords(message)}</span>
          {:else if message.kind === 'proposal'}
            <ProposalCard projectId={store.projectId} sessionId={store.sessionId} proposal={message} spec={specs[message.action]} />
          {:else}
            <p class="notice" data-tone={message.tone} role={message.tone === 'bad' ? 'alert' : undefined}>{message.text}</p>
          {/if}
        </li>
      {/each}
      {#if thinking}
        <li class="message thinking" data-testid="console-thinking">
          The console is thinking… {since === null ? '' : formatDuration(Math.max(0, clock.now - since), { seconds: true })}
        </li>
      {/if}
    </ol>
    {#if store.session?.state === 'failed'}
      <p class="notice" data-tone="bad" role="alert" data-testid="console-failed">
        {store.session.problem ?? 'The console stopped.'} Send a message to start it again.
      </p>
    {/if}

    <form class="composer" onsubmit={(event) => { event.preventDefault(); void send() }}>
      <label for="console-text" class="sr-only">Message to the console</label>
      <textarea
        id="console-text"
        bind:value={text}
        rows="2"
        placeholder="Ask about the run, or what to do next…"
        onkeydown={(event)=>sendShortcut(event,send)}
        disabled={sending}
        data-testid="console-text"
      ></textarea>
      <div class="actions">
        <span class="hint">Ctrl Enter sends. The console reads this project and proposes actions; it changes nothing itself.</span>
        {#if thinking}
          <Button variant="quiet" onclick={() => void stop()} data-testid="console-stop">Stop</Button>
        {/if}
        <Button type="submit" variant="primary" busy={sending} disabled={thinking || text.trim() === ''} data-testid="console-send">
          Send
        </Button>
      </div>
      {#if problem !== null}<p class="notice" data-tone="bad" role="alert">{problem}</p>{/if}
    </form>
  {/if}
</section>

<style>
  .conversation {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    min-width: 0;
    min-height: 0;
  }
  .messages {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    max-height: min(62vh, 720px);
    overflow-y: auto;
    padding-right: var(--sp-1);
  }
  .message {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    min-width: 0;
  }
  .who {
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    color: var(--text-faint);
  }
  .user .who {
    color: var(--accent);
  }
  .user-text {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface-2);
    border-radius: var(--radius);
    align-self: flex-start;
    max-width: 100%;
  }
  .looked {
    font-size: var(--fs-12);
    color: var(--text-faint);
    font-family: var(--mono);
  }
  .looked::before {
    content: '↳ ';
  }
  .looked.failed {
    color: var(--warn);
  }
  .thinking {
    color: var(--run);
    font-size: var(--fs-13);
  }
  .notice {
    margin: 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .notice[data-tone='warn'] {
    color: var(--warn);
  }
  .notice[data-tone='bad'] {
    color: var(--bad);
  }
  .composer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    border-top: 1px solid var(--border);
    padding-top: var(--sp-3);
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
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sp-2);
  }
  .hint {
    flex: 1 1 240px;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  /* On a phone the page scrolls, not a box inside it. */
  @media (max-width: 699px) {
    .messages {
      max-height: none;
      overflow-y: visible;
      padding-right: 0;
    }
  }
</style>
