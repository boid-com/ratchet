<script lang="ts">
  import { type DiffLine, diffLines, diffStats } from '../format/diff.ts'

  /**
   * Two versions of a text, line by line: removed lines marked − and added lines +, unchanged runs longer
   * than `context` lines folded. Signs and words carry the change, not colour alone.
   */
  let {
    before,
    after,
    beforeLabel = 'Before',
    afterLabel = 'After',
    context = 3,
    testid,
  }: {
    before: string
    after: string
    beforeLabel?: string | undefined
    afterLabel?: string | undefined
    context?: number | undefined
    testid?: string | undefined
  } = $props()

  type Row = { kind: 'line'; line: DiffLine } | { kind: 'fold'; count: number; at: number }

  let unfolded = $state(new Set<number>())
  const lines = $derived(diffLines(before, after))
  const stats = $derived(diffStats(lines))
  const rows = $derived.by(() => {
    const out: Row[] = []
    let run: DiffLine[] = []
    let runStart = 0
    const flush = (atEnd: boolean, atStart: boolean) => {
      const keepHead = atStart ? 0 : context
      const keepTail = atEnd ? 0 : context
      if (run.length > keepHead + keepTail + 1 && !unfolded.has(runStart)) {
        for (const line of run.slice(0, keepHead)) out.push({ kind: 'line', line })
        out.push({ kind: 'fold', count: run.length - keepHead - keepTail, at: runStart })
        for (const line of run.slice(run.length - keepTail)) out.push({ kind: 'line', line })
      } else for (const line of run) out.push({ kind: 'line', line })
      run = []
    }
    lines.forEach((line, i) => {
      if (line.op === 'same') {
        if (run.length === 0) runStart = i
        run.push(line)
      } else {
        flush(false, out.length === 0)
        out.push({ kind: 'line', line })
      }
    })
    flush(true, out.length === 0)
    return out
  })
</script>

<figure class="diff" data-testid={testid}>
  <figcaption>
    <span><span class="sign del">−</span> {beforeLabel}</span>
    <span><span class="sign add">+</span> {afterLabel}</span>
    <span class="stats">{stats.added} added, {stats.removed} removed</span>
  </figcaption>
  {#if stats.added === 0 && stats.removed === 0}
    <p class="no-change">The two versions are the same.</p>
  {:else}
    <ol class="lines">
      {#each rows as row, i (i)}
        {#if row.kind === 'fold'}
          <li class="fold">
            <button
              type="button"
              onclick={() => {
                unfolded = new Set([...unfolded, row.at])
              }}>Show {row.count} unchanged {row.count === 1 ? 'line' : 'lines'}</button
            >
          </li>
        {:else}
          <li class="line {row.line.op}" data-op={row.line.op}>
            <span class="sign" aria-hidden="true">{row.line.op === 'add' ? '+' : row.line.op === 'del' ? '−' : ' '}</span>
            <span class="sr-only">{row.line.op === 'add' ? 'added: ' : row.line.op === 'del' ? 'removed: ' : ''}</span>
            <span class="text">{row.line.text === '' ? ' ' : row.line.text}</span>
          </li>
        {/if}
      {/each}
    </ol>
  {/if}
</figure>

<style>
  .diff {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg);
    overflow: hidden;
  }
  figcaption {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .stats {
    margin-left: auto;
  }
  .lines {
    list-style: none;
    margin: 0;
    padding: 0;
    font-family: var(--mono);
    font-size: var(--fs-12);
    line-height: 1.6;
    overflow-x: auto;
  }
  .line {
    display: grid;
    grid-template-columns: 1.5rem 1fr;
  }
  .line .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-right: var(--sp-3);
  }
  .sign {
    text-align: center;
    color: var(--text-faint);
  }
  .line.add {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .line.del {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .line.add .sign,
  .sign.add {
    color: var(--ok);
  }
  .line.del .sign,
  .sign.del {
    color: var(--bad);
  }
  .fold button {
    width: 100%;
    padding: 2px var(--sp-3);
    border: 0;
    border-top: 1px dashed var(--border);
    border-bottom: 1px dashed var(--border);
    background: var(--surface);
    color: var(--accent);
    font: inherit;
    font-family: var(--font);
    text-align: left;
    cursor: pointer;
  }
  .no-change {
    padding: var(--sp-3);
    color: var(--text-dim);
  }
</style>
