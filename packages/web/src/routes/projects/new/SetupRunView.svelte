<script lang="ts">
  import { doctorCheckWords, type SetupRun } from '@ratchet-ui/shared'
  import CodeBlock from '../../../lib/ui/CodeBlock.svelte'
  import Icon from '../../../lib/ui/Icon.svelte'
  import LocalTime from '../../../lib/ui/LocalTime.svelte'
  import { checkSummary, commandLine, runWords } from './setup-model.ts'

  /** One run of a wizard step as it came (F12): the command line, what it said, and the health checks. */
  let { run }: { run: SetupRun } = $props()

  const ORDER = { fail: 0, warn: 1, pass: 2, skip: 3 } as const
  const checks = $derived(
    run.checks === null ? null : [...run.checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]),
  )
  const output = $derived(run.result.stderrTail.trim())
</script>

<div class="run" data-testid="setup-run-{run.step}" data-ok={run.ok} tabindex="-1">
  <p class="command"><span class="prompt" aria-hidden="true">$</span> <code>{commandLine(run.command)}</code></p>
  <p class="said" class:bad={!run.ok} role="status">
    <Icon name={run.ok ? 'check' : 'alert'} />
    <span>{runWords(run)}{' '}<span class="when">(<LocalTime at={run.at} />)</span></span>
  </p>
  {#if checks !== null && checks.length > 0}
    <p class="summary">{checkSummary(checks)}</p>
    <ul class="checks" aria-label="Health checks">
      {#each checks as check (check.id)}
        <li data-status={check.status} data-testid="doctor-check">
          <span class="mark" aria-hidden="true"
            >{#if check.status === 'pass'}<Icon name="check" />{:else if check.status === 'skip'}–{:else}<Icon
                name="alert"
              />{/if}</span
          >
          <span class="name"
            >{doctorCheckWords(check.id)}<span class="sr-only"
              >{' '}({check.status === 'pass'
                ? 'passed'
                : check.status === 'warn'
                  ? 'warning'
                  : check.status === 'fail'
                    ? 'failed'
                    : 'not run'})</span
            ></span
          >
          <span class="detail">{check.detail}</span>
        </li>
      {/each}
    </ul>
  {/if}
  {#if output !== ''}
    <details class="technical">
      <summary>What the command printed</summary>
      <CodeBlock code={output} label="Command output" maxLines={30} />
    </details>
  {/if}
</div>

<style>
  .run:focus {
    outline: none;
  }
  .run:focus-visible {
    outline: 2px solid var(--focus);
  }
  .run {
    display: grid;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
  }
  p {
    margin: 0;
  }
  .command {
    font-family: var(--mono);
    font-size: var(--fs-12);
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .command code {
    color: var(--text);
  }
  .said {
    display: flex;
    gap: var(--sp-2);
    align-items: flex-start;
    color: var(--text);
  }
  .said.bad {
    color: var(--bad);
  }
  .said:not(.bad) :global(svg) {
    color: var(--ok);
  }
  .said :global(svg) {
    flex: none;
    margin-top: 3px;
  }
  .when {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .summary {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .checks {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .checks li {
    display: grid;
    grid-template-columns: 20px minmax(10rem, 14rem) 1fr;
    gap: var(--sp-2);
    padding: 4px 0;
    border-top: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  .mark {
    color: var(--text-dim);
  }
  [data-status='pass'] .mark {
    color: var(--ok);
  }
  [data-status='warn'] .mark {
    color: var(--warn);
  }
  [data-status='fail'] .mark {
    color: var(--bad);
  }
  [data-status='fail'] .name {
    font-weight: var(--fw-strong);
  }
  .detail {
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .technical summary {
    cursor: pointer;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  @media (max-width: 699px) {
    .checks li {
      grid-template-columns: 20px 1fr;
    }
    .detail {
      grid-column: 2;
    }
  }
</style>
