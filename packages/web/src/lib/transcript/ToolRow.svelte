<script lang="ts">
  import { formatDuration } from '../format/time.ts'
  import CodeBlock from '../ui/CodeBlock.svelte'
  import Duration from '../ui/Duration.svelte'
  import type { Row } from './rows.ts'
  import { clockTime } from './time.ts'

  /**
   * One tool call and its result (UX §5.5): `→ bash  npm test`, the full arguments when opened, the result
   * beneath collapsed to six lines, errors in the bad state.
   */
  let {
    row,
    open,
    ontoggle,
    running = false,
  }: {
    row: Extract<Row, { kind: 'tool' }>
    open: boolean
    ontoggle: () => void
    /** The run is still going, so a call without a result is in progress, not lost. */
    running?: boolean | undefined
  } = $props()

  const call = $derived(row.call)
  const result = $derived(row.result)
  const name = $derived(call?.name ?? result?.name ?? 'tool')
  const failed = $derived(result?.isError === true)
  const argumentsText = $derived(
    call === null ? '' : typeof call.input === 'string' ? call.input : JSON.stringify(call.input, null, 2),
  )
  const status = $derived.by(() => {
    if (result === null && row.unmatched) return 'output not paired'
    if (result === null) return running ? 'running' : 'no result kept'
    if (result.lost) return 'no result kept'
    const parts: string[] = []
    if (result.exitCode !== null && result.exitCode !== 0) parts.push(`exit ${result.exitCode}`)
    else if (failed) parts.push(result.error?.code ?? 'error')
    if (result.durationMs !== null) parts.push(formatDuration(result.durationMs, { seconds: true }))
    return parts.join(' · ')
  })
  const resultText = $derived(result === null ? '' : result.text !== '' ? result.text : (result.error?.reason ?? ''))
</script>

<div class="tool" class:bad={failed} data-testid="transcript-tool" data-failed={failed}>
  <button type="button" class="line" aria-expanded={open} onclick={ontoggle}>
    <span class="arrow" aria-hidden="true">→</span>
    <span class="name">{name}</span>
    <span class="summary">
      {call?.summary ?? (row.candidates.length > 0 ? `output of one of ${row.candidates.length} commands running then` : '')}
    </span>
    <span class="status" class:bad={failed}>
      {#if failed}<span class="mark" aria-hidden="true">✗</span>{/if}
      {#if result === null && running && call !== null && call.ts !== null}
        running · <Duration from={call.ts} seconds />
      {:else}
        {status}
      {/if}
    </span>
    {#if call !== null}<time class="time">{clockTime(call)}</time>{/if}
  </button>
  {#if open && call !== null}
    <CodeBlock code={argumentsText} label="arguments" maxLines={0} wrap />
  {/if}
  {#if resultText !== ''}
    <CodeBlock
      code={resultText}
      label={failed ? 'error' : 'result'}
      maxLines={open ? 0 : 6}
      wrap
      copy={open}
      tone={failed ? 'bad' : undefined}
    />
  {/if}
  {#if row.candidates.length > 0}
    <div class="note" data-testid="transcript-unpaired">
      The log does not say which command this is the output of. Running then:
      <ul>
        {#each row.candidates as candidate (candidate.id)}<li><code>{candidate.summary}</code></li>{/each}
      </ul>
    </div>
  {:else if row.unmatched}
    <p class="note">Its output is one of the outputs further down that the log does not pair with a command.</p>
  {/if}
  {#if result?.truncated || call?.truncated}
    <p class="note">The runtime cut this record; the rest is not in the stream.</p>
  {/if}
</div>

<style>
  .tool {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-1) var(--sp-3);
    border-left: 2px solid transparent;
  }
  .tool.bad {
    border-left-color: var(--bad);
  }
  .line {
    all: unset;
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr) auto auto;
    align-items: baseline;
    gap: var(--sp-2);
    cursor: pointer;
    font-family: var(--mono);
    font-size: var(--fs-13);
    border-radius: var(--radius);
    padding: 2px var(--sp-1);
  }
  .line:hover {
    background: var(--surface-2);
  }
  .line:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .arrow {
    color: var(--text-faint);
  }
  .name {
    font-weight: var(--fw-strong);
  }
  .summary {
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status {
    color: var(--text-faint);
    font-family: var(--font);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .status.bad {
    color: var(--bad);
  }
  .mark {
    margin-right: 2px;
  }
  .time {
    color: var(--text-faint);
    font-size: var(--fs-12);
    font-family: var(--font);
  }
  .note {
    margin: 0;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .note ul {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-4);
  }
  .note code {
    font-family: var(--mono);
    overflow-wrap: anywhere;
  }
  @media (max-width: 700px) {
    .line {
      grid-template-columns: auto auto minmax(0, 1fr) auto;
    }
    .time {
      display: none;
    }
  }
</style>
