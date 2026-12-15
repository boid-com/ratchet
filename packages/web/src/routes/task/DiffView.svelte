<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity'
  import { parsePatch } from './patch.ts'

  /** A unified diff, file by file: added lines in the ok state, removed in the bad state, line numbers. */
  let {
    text,
    remaining = 0,
    onmore,
    reading = false,
    problem = null,
  }: {
    text: string
    /** Bytes of the change not read yet. */
    remaining?: number | undefined
    /** Read the next part. */
    onmore?: (() => void) | undefined
    reading?: boolean | undefined
    problem?: string | null | undefined
  } = $props()

  const files = $derived(parsePatch(text))
  /** Files whose open state the reader changed from the default. */
  const toggled = new SvelteSet<string>()
  /**
   * A long change opens folded beyond its first files, and a very long file folded, so the page is a list
   * of files to open rather than tens of thousands of lines (task-change-tab-diff-a11y-and-length).
   */
  const OPEN_FIRST = 3
  const LONG_FILE = 300
  const openByDefault = (index: number, lines: number) =>
    (files.length <= OPEN_FIRST || index < OPEN_FIRST) && lines <= LONG_FILE
  const isOpen = (path: string, index: number, lines: number) => toggled.has(path) !== openByDefault(index, lines)
  const toggle = (path: string) => (toggled.has(path) ? toggled.delete(path) : toggled.add(path))
  const anchor = (index: number) => `diff-file-${index}`
  function show(path: string, index: number, lines: number) {
    if (!isOpen(path, index, lines)) toggle(path)
    document.getElementById(anchor(index))?.scrollIntoView({ block: 'start' })
  }
  const STATUS: Record<string, string> = {
    added: 'new file',
    deleted: 'deleted',
    modified: 'changed',
    renamed: 'renamed',
    binary: 'binary file',
  }
</script>

<div class="diff" data-testid="diff-view">
  <p class="summary">
    {files.length}
    {files.length === 1 ? 'file' : 'files'} ·
    <span class="added">+{files.reduce((sum, file) => sum + file.added, 0)}</span>
    <span class="removed">−{files.reduce((sum, file) => sum + file.removed, 0)}</span>
  </p>
  {#if files.length > OPEN_FIRST}
    <ul class="index" aria-label="Files in this change">
      {#each files as file, index (file.path)}
        <li>
          <button type="button" class="link" onclick={() => show(file.path, index, file.added + file.removed)}>{file.path}</button>
          <span class="added">+{file.added}</span>
          <span class="removed">−{file.removed}</span>
        </li>
      {/each}
    </ul>
  {/if}
  {#each files as file, index (file.path)}
    {@const lines = file.added + file.removed}
    {@const open = isOpen(file.path, index, lines)}
    <section class="file" id={anchor(index)} data-testid="diff-file">
      <button type="button" class="name" aria-expanded={open} onclick={() => toggle(file.path)}>
        <span class="path">{file.path}</span>
        <span class="status">{STATUS[file.status]}</span>
        <span class="added">+{file.added}</span>
        <span class="removed">−{file.removed}</span>
        {#if !open}<span class="more">show {lines.toLocaleString('en-US')} {lines === 1 ? 'line' : 'lines'}</span>{/if}
      </button>
      {#if open}
        <!-- It scrolls sideways, so a keyboard must be able to reach it (WCAG 2.1.1; axe scrollable-region-focusable). -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="hunks" role="table" tabindex="0" aria-label={`Changes in ${file.path}`}>
          {#each file.hunks as hunk, h (h)}
            <div class="hunk-header" role="row"><span role="cell">{hunk.header}</span></div>
            {#each hunk.lines as line, l (l)}
              <div class="line {line.kind}" role="row">
                <span class="no" role="cell">{line.old ?? ''}</span>
                <span class="no" role="cell">{line.new ?? ''}</span>
                <span class="mark" role="cell" aria-label={line.kind === 'added' ? 'added' : line.kind === 'removed' ? 'removed' : undefined}
                  >{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span
                >
                <span class="code" role="cell"><code>{line.text}</code></span>
              </div>
            {/each}
          {/each}
        </div>
      {/if}
    </section>
  {:else}
    <p class="empty">The change is empty.</p>
  {/each}
  {#if remaining > 0}
    <p class="empty" data-testid="diff-more">
      {`${Math.ceil(remaining / 1024).toLocaleString('en-US')} KB of the change not read yet.`}
      {#if onmore}<button type="button" class="link" disabled={reading} onclick={onmore}>{reading ? 'Reading…' : 'Read more'}</button>{/if}
      {#if problem}<span class="removed">{problem}</span>{/if}
    </p>
  {/if}
</div>

<style>
  .diff {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
  }
  .summary {
    margin: 0;
    color: var(--text-dim);
  }
  .added {
    color: var(--ok);
  }
  .removed {
    color: var(--bad);
  }
  .file {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .name {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface-2);
    cursor: pointer;
    font-size: var(--fs-13);
  }
  .name:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .path {
    font-family: var(--mono);
    font-weight: var(--fw-strong);
    overflow-wrap: anywhere;
  }
  .status {
    color: var(--text-faint);
  }
  .hunks {
    overflow-x: auto;
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .hunks:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .more {
    margin-left: auto;
    color: var(--accent);
  }
  .index {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--fs-13);
  }
  .index li {
    display: flex;
    gap: var(--sp-2);
    align-items: baseline;
    min-width: 0;
  }
  .link {
    all: unset;
    cursor: pointer;
    font-family: var(--mono);
    color: var(--accent);
    overflow-wrap: anywhere;
  }
  .link:hover {
    text-decoration: underline;
  }
  .link:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .hunk-header {
    padding: 2px var(--sp-3);
    color: var(--text-faint);
    background: var(--surface);
  }
  .line {
    display: grid;
    grid-template-columns: 3.5em 3.5em 1.5em max-content;
    min-width: 100%;
  }
  .line.added {
    background: var(--ok-bg);
  }
  .line.removed {
    background: var(--bad-bg);
  }
  .line.note {
    color: var(--text-faint);
  }
  .no {
    padding-right: var(--sp-1);
    text-align: right;
    color: var(--text-faint);
    user-select: none;
  }
  .mark {
    text-align: center;
    user-select: none;
  }
  code {
    white-space: pre;
  }
  .empty {
    color: var(--text-dim);
  }
</style>
