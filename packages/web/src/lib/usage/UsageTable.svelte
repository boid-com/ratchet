<script lang="ts">
  import type { UsageFigure, UsageTotals } from '@ratchet-ui/shared'
  import { figureWords } from './words.ts'

  /**
   * Usage and cost, one row per group (lane F, C8): runs, output tokens, all tokens, tool calls, cost. A
   * figure no run reported says so; a sum over only some runs says how many.
   */
  let {
    rows,
    total = null,
    caption,
    groupHeading,
    testid,
  }: {
    rows: { key: string; label: string; href?: string | null; totals: UsageTotals }[]
    total?: UsageTotals | null
    caption: string
    groupHeading: string
    testid?: string
  } = $props()

  const FIGURES: { figure: UsageFigure; heading: string }[] = [
    { figure: 'outputTokens', heading: 'Output tokens' },
    { figure: 'totalTokens', heading: 'All tokens' },
    { figure: 'toolCalls', heading: 'Tool calls' },
    { figure: 'usd', heading: 'Cost' },
  ]
</script>

{#snippet cells(totals: UsageTotals)}
  <td class="num">{totals.runs}</td>
  {#each FIGURES as column (column.figure)}
    {@const words = figureWords(totals, column.figure)}
    <td class="num" class:none={!words.reported} data-figure={column.figure}>
      {words.text}{#if words.coverage}<span class="cover">{words.coverage}</span>{/if}
    </td>
  {/each}
{/snippet}

<div class="wrap">
  <table data-testid={testid}>
    <caption class="sr-only">{caption}</caption>
    <thead>
      <tr>
        <th scope="col">{groupHeading}</th>
        <th scope="col" class="num">Runs</th>
        {#each FIGURES as column (column.figure)}<th scope="col" class="num">{column.heading}</th>{/each}
      </tr>
    </thead>
    <tbody>
      {#each rows as row (row.key)}
        <tr data-testid="usage-row" data-key={row.key}>
          <th scope="row">{#if row.href}<a href={row.href}>{row.label}</a>{:else}{row.label}{/if}</th>
          {@render cells(row.totals)}
        </tr>
      {/each}
    </tbody>
    {#if total}
      <tfoot>
        <tr data-testid="usage-total">
          <th scope="row">All</th>
          {@render cells(total)}
        </tr>
      </tfoot>
    {/if}
  </table>
</div>

<style>
  .wrap {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fs-13);
  }
  th,
  td {
    padding: var(--sp-1) var(--sp-2);
    text-align: left;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  thead th {
    color: var(--text-dim);
    font-weight: var(--fw);
  }
  tbody th {
    font-weight: var(--fw);
  }
  tbody th a {
    color: var(--text);
  }
  tfoot th,
  tfoot td {
    font-weight: var(--fw-strong);
    border-bottom: none;
  }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .none {
    color: var(--text-dim);
  }
  .cover {
    display: block;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
</style>
