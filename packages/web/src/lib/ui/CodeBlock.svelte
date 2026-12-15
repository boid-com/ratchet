<script lang="ts">
  import IconButton from './IconButton.svelte'
  import { toasts } from './toast.svelte.ts'

  /**
   * Monospaced text: commands, tool output, check output. Long text shows its first `maxLines` lines with
   * a control for the rest; a copy button puts the whole text on the clipboard.
   */
  let {
    code,
    label,
    maxLines = 20,
    wrap = false,
    copy = true,
    tone,
    testid,
  }: {
    code: string
    /** What this is ("check output"), shown above it and used for the copy button's name. */
    label?: string | undefined
    maxLines?: number | undefined
    wrap?: boolean | undefined
    copy?: boolean | undefined
    /** Mark output that is an error. */
    tone?: 'bad' | undefined
    testid?: string | undefined
  } = $props()

  let expanded = $state(false)
  const lines = $derived(code.split('\n'))
  const hidden = $derived(maxLines > 0 && !expanded ? Math.max(0, lines.length - maxLines) : 0)
  const shown = $derived(hidden > 0 ? lines.slice(0, maxLines).join('\n') : code)

  async function copyAll(): Promise<void> {
    try {
      await navigator.clipboard.writeText(code)
      toasts.show(label ? `Copied the ${label}` : 'Copied')
    } catch {
      toasts.show('The browser did not allow copying here', { tone: 'warn' })
    }
  }
</script>

<figure class="code" class:bad={tone === 'bad'} data-testid={testid}>
  {#if label || copy}
    <figcaption>
      {#if label}<span class="label">{label}</span>{/if}
      {#if copy}<IconButton icon="copy" size="sm" label={label ? `Copy the ${label}` : 'Copy'} onclick={copyAll} />{/if}
    </figcaption>
  {/if}
  <pre class:wrap><code>{shown}</code></pre>
  {#if hidden > 0 || expanded}
    <button type="button" class="more" onclick={() => (expanded = !expanded)}>
      {expanded ? 'Show fewer lines' : `Show ${hidden.toLocaleString('en-US')} more ${hidden === 1 ? 'line' : 'lines'}`}
    </button>
  {/if}
</figure>

<style>
  .code {
    margin: 0;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg);
  }
  .code.bad {
    border-left: 3px solid var(--bad);
  }
  figcaption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    min-height: 30px;
    padding: 2px 2px 2px var(--sp-3);
    border-bottom: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  pre {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    overflow-x: auto;
    font-size: var(--fs-12);
    line-height: 1.5;
    white-space: pre;
  }
  pre.wrap {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .more {
    width: 100%;
    padding: 6px var(--sp-3);
    border: 0;
    border-top: 1px solid var(--border);
    background: none;
    color: var(--accent);
    font: inherit;
    font-size: var(--fs-12);
    text-align: left;
    cursor: pointer;
  }
  .more:hover {
    background: var(--surface-2);
  }
</style>
