<script lang="ts">
  import { MESSAGE_ORIGIN_WORDS } from '@ratchet-ui/shared'
  import AgentText from '../ui/AgentText.svelte'
  import CodeBlock from '../ui/CodeBlock.svelte'
  import { count, size, usageLine } from './format.ts'
  import type { Row } from './rows.ts'
  import ToolRow from './ToolRow.svelte'
  import { clockTime, timeTitle } from './time.ts'

  /**
   * One row of the transcript viewer (UX §5.5). Agent-written text goes through `AgentText` only.
   * `open` expands what is collapsed (a fixed block, reasoning, arguments, an error's raw text).
   */
  let {
    row,
    open,
    ontoggle,
    active = false,
    running = false,
  }: {
    row: Row
    open: boolean
    ontoggle: () => void
    /** The current search match. */
    active?: boolean | undefined
    running?: boolean | undefined
  } = $props()

  const FIXED_WORDS: Record<string, string> = {
    brief: 'The brief',
    prompt: 'The prompt',
    'system-prompt': 'System prompt',
    'agent-instructions': 'Workspace instructions',
    'skill-catalog': 'Skill catalogue',
    'tool-schemas': 'Tool definitions',
    'runtime-context': 'Session context',
  }
</script>

<div class="row {row.kind}" class:active data-testid="transcript-row" data-kind={row.kind}>
  {#if row.kind === 'tool'}
    <ToolRow {row} {open} {ontoggle} {running} />
  {:else if row.kind === 'message'}
    {@const event = row.event}
    {#if event.fixed !== null}
      <button type="button" class="fixed" aria-expanded={open} onclick={ontoggle} data-testid="transcript-fixed">
        <span class="who">{FIXED_WORDS[event.fixed] ?? 'Context'}</span>
        <span class="size">{size(event.chars)}</span>
        <span class="hint">{open ? 'Hide' : 'Show'}</span>
        <time class="time" title={timeTitle(event)}>{clockTime(event)}</time>
      </button>
      {#if open}
        <div class="body"><AgentText text={event.text} markdown={event.origin === 'brief'} maxChars={0} /></div>
      {/if}
    {:else}
      <div class="message {event.origin}" data-testid={event.origin === 'operator' ? 'transcript-operator' : undefined}>
        <p class="head">
          <span class="who">{MESSAGE_ORIGIN_WORDS[event.origin]}</span>
          <time class="time" title={timeTitle(event)}>{clockTime(event)}</time>
        </p>
        <AgentText text={event.text} markdown={event.origin === 'model'} maxChars={open ? 0 : 4000} />
        {#if event.cut > 0}<p class="note">{count(event.cut)} more characters are in the source file.</p>{/if}
      </div>
    {/if}
  {:else if row.kind === 'reasoning'}
    {#if row.event.hidden || row.event.text === null}
      <p class="dim">Reasoning (the runtime keeps no text of it)</p>
    {:else}
      <button type="button" class="reasoning" aria-expanded={open} onclick={ontoggle} title="Reasoning">
        <span class="text" class:clamped={!open}>{row.event.text}</span>
      </button>
    {/if}
  {:else if row.kind === 'usage'}
    {@const line = usageLine(row.event)}
    {#if line !== null}<p class="usage">{line}</p>{/if}
  {:else if row.kind === 'turn'}
    <p class="turn">
      {#if row.event.name === 'turn.start'}
        Turn {row.event.turn ?? ''} started
      {:else}
        Turn {row.event.turn ?? ''} ended{row.event.reason ? ` · ${row.event.reason}` : ''}
      {/if}
      <time class="time" title={timeTitle(row.event)}>{clockTime(row.event)}</time>
    </p>
  {:else if row.kind === 'start'}
    <p class="dim">
      Session started{row.event.model ? ` · ${row.event.model}` : ''}{row.event.version ? ` · ${row.event.version}` : ''}
      <time class="time" title={timeTitle(row.event)}>{clockTime(row.event)}</time>
    </p>
  {:else if row.kind === 'end'}
    <div class="end" data-testid="transcript-end">
      <p class="head">
        <span class="who">Ended</span>
        {#if row.event.reason !== null}<span>{row.event.reason}</span>{/if}
        <time class="time" title={timeTitle(row.event)}>{clockTime(row.event)}</time>
      </p>
      {#if row.event.finalText}
        <AgentText text={row.event.finalText} markdown maxChars={open ? 0 : 600} author="Its last words:" />
      {/if}
    </div>
  {:else if row.kind === 'todo'}
    <div class="todo">
      <p class="head"><span class="who">Its task list</span></p>
      <ul>
        {#each row.event.items as item, index (index)}
          <li class={item.status}>
            <span class="box" aria-hidden="true">{item.status === 'completed' ? '☑' : item.status === 'in_progress' ? '◧' : '☐'}</span>
            <AgentText text={item.text} maxChars={300} />
            <span class="status">{item.status.replace('_', ' ')}</span>
          </li>
        {/each}
      </ul>
    </div>
  {:else if row.kind === 'compaction'}
    {@const event = row.event}
    <div class="compaction">
      <p class="dim">
        {#if event.phase === 'prune'}
          Context shortened: {count(event.prunedSeqs.length)} earlier {event.prunedSeqs.length === 1 ? 'result' : 'results'} no longer shown to the agent{event.prunedTokens !== null ? ` (${count(event.prunedTokens)} tokens)` : ''}. The transcript keeps them.
        {:else if event.phase === 'summary'}
          Context summarised: earlier turns were replaced by a summary for the agent.
        {:else if event.phase === 'start'}
          Summarising the context…
        {:else}
          Context summary done.
        {/if}
      </p>
      {#if event.text}
        <button type="button" class="link" aria-expanded={open} onclick={ontoggle}>{open ? 'Hide the summary' : 'Show the summary'}</button>
        {#if open}<AgentText text={event.text} markdown maxChars={0} />{/if}
      {/if}
    </div>
  {:else if row.kind === 'approval'}
    <p class="dim">
      {row.event.phase === 'asked' ? `Asked to approve ${row.event.toolName ?? 'a tool'}` : `Approval: ${row.event.detail ?? ''}`}{row.event.phase === 'asked' && row.event.detail ? ` — ${row.event.detail}` : ''}
    </p>
  {:else if row.kind === 'meta'}
    <p class="meta"><span class="name">{row.event.name}</span> {row.event.detail}</p>
  {:else if row.kind === 'error'}
    <div class="error" data-testid="transcript-error">
      <p class="head"><span class="who">Problem</span> {row.event.message}</p>
      {#if row.event.raw}
        <button type="button" class="link" aria-expanded={open} onclick={ontoggle}>{open ? 'Hide the raw text' : 'Show the raw text'}</button>
        {#if open}<CodeBlock code={row.event.raw} label="raw text" wrap tone="bad" />{/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .row {
    padding: 2px 0;
    border-radius: var(--radius);
  }
  .row.active {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .head {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    margin: 0 0 var(--sp-1);
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .who {
    font-weight: var(--fw-strong);
    color: var(--text);
  }
  .time {
    margin-left: auto;
    color: var(--text-faint);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .message {
    padding: var(--sp-2) var(--sp-3);
  }
  .message.operator {
    background: var(--wait-bg);
    border-left: 3px solid var(--wait);
    border-radius: var(--radius);
  }
  .message.steer {
    background: var(--warn-bg);
    border-radius: var(--radius);
  }
  .message.harness .who,
  .message.brief .who {
    color: var(--text-dim);
  }
  .fixed {
    all: unset;
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    width: calc(100% - 2 * var(--sp-3));
    margin: 0 var(--sp-3);
    padding: var(--sp-1) var(--sp-2);
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius);
    cursor: pointer;
    font-size: var(--fs-13);
  }
  .fixed:hover {
    background: var(--surface-2);
  }
  .fixed:focus-visible,
  .reasoning:focus-visible,
  .link:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .size,
  .hint {
    color: var(--text-faint);
  }
  .body {
    margin: var(--sp-2) var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface-2);
    border-radius: var(--radius);
  }
  .reasoning {
    all: unset;
    display: block;
    width: calc(100% - 2 * var(--sp-3));
    padding: var(--sp-1) var(--sp-3);
    color: var(--text-dim);
    font-style: italic;
    cursor: pointer;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .clamped {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .dim,
  .meta,
  .usage,
  .turn {
    margin: 0;
    padding: 0 var(--sp-3);
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .meta .name {
    color: var(--text-dim);
  }
  .usage {
    border-bottom: 1px solid var(--border);
    padding-bottom: var(--sp-1);
  }
  .turn {
    display: flex;
    gap: var(--sp-2);
    padding-top: var(--sp-2);
    color: var(--text-dim);
    font-weight: var(--fw-strong);
  }
  .end,
  .todo,
  .error,
  .compaction {
    padding: var(--sp-2) var(--sp-3);
  }
  .error {
    background: var(--bad-bg);
    border-left: 3px solid var(--bad);
    border-radius: var(--radius);
  }
  .error .who {
    color: var(--bad);
  }
  .todo ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .todo li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: var(--sp-2);
    align-items: baseline;
  }
  .todo li.completed {
    color: var(--text-dim);
  }
  .todo .status {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .link {
    all: unset;
    color: var(--accent);
    cursor: pointer;
    font-size: var(--fs-12);
    text-decoration: underline;
  }
  .note {
    margin: var(--sp-1) 0 0;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
</style>
