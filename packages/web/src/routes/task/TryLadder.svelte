<script lang="ts">
  import type { Attempt } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { formatDuration } from '../../lib/format/time.ts'
  import Badge from '../../lib/ui/Badge.svelte'
  import Meter from '../../lib/ui/Meter.svelte'
  import type { TaskRuns } from './task-runs.svelte.ts'
  import { tryLive, tryWords } from './tries.ts'

  /** TSK-2: every try, newest first, with runner, duration, tool calls, outcome in words and failure class. */
  let {
    attempts,
    runs,
    selected,
    onselect,
  }: {
    attempts: readonly Attempt[]
    runs: TaskRuns
    selected: number | null
    onselect: (n: number) => void
  } = $props()

  const newestFirst = $derived([...attempts].reverse())
  /** On a narrow screen only the chosen try is listed until the reader asks for all (CSS decides when). */
  let all = $state(false)
  const noRun = $derived(new Set(runs.triesWithoutRun.map((entry) => entry.attempt)))
</script>

<nav class="ladder" class:all aria-label="Tries" data-testid="try-ladder">
  {#if attempts.length > 1}
    <button type="button" class="fold" aria-expanded={all} onclick={() => (all = !all)} data-testid="try-ladder-fold">
      {all ? 'Show only the chosen try' : `Show all ${attempts.length} tries`}
    </button>
  {/if}
  <ol>
    {#each newestFirst as attempt (attempt.n)}
      {@const worker = runs.of(attempt.n, 'worker')}
      {@const words = tryWords(attempt, worker, clock.now)}
      <li class:chosen={attempt.n === selected}>
        <button
          type="button"
          class="try"
          class:selected={attempt.n === selected}
          aria-current={attempt.n === selected ? 'true' : undefined}
          onclick={() => onselect(attempt.n)}
          data-testid="try-row"
          data-try={attempt.n}
        >
          <span class="title">
            {words.title}
            <!-- The try's own mark says it as soon as the worker has the message; its run's, once Ratchet collects it. -->
            {#if attempt.steered || worker?.steered}<Badge tone="wait">guided</Badge>{/if}
          </span>
          <span class="facts">{words.facts.join(' · ')}</span>
          <!-- A sentence, not a pill: outcomes run to two lines and must wrap inside the row. -->
          <span class="outcome {words.tone}" class:pulse={tryLive(attempt, worker)}>
            <span class="dot" aria-hidden="true"></span>{words.outcome}
          </span>
          {#if words.failureClass !== null}
            <span class="class"><Badge tone="warn">{words.failureClass}</Badge></span>
          {/if}
          {#if attempt.running && worker?.status === 'running' && worker.startedAt && worker.limitSeconds !== null}
            {@const elapsed = Math.max(0, clock.now - Date.parse(worker.startedAt))}
            <span class="limit" data-testid="try-elapsed">
              <Meter
                value={elapsed / 1000}
                max={worker.limitSeconds}
                label="Time used of the try's limit"
                text={`${formatDuration(elapsed, { seconds: true })} of ${Math.round(worker.limitSeconds / 60)} min`}
              />
            </span>
          {/if}
          {#if noRun.has(attempt.n)}
            <span class="faint">{attempt.toolCalls ? 'Its conversation is not on file.' : 'No agent ran in this try.'}</span>
          {/if}
        </button>
      </li>
    {/each}
  </ol>
</nav>

<style>
  .fold {
    display: none;
  }
  @media (max-width: 900px) {
    /* The chosen try's result comes first on a phone: the other tries wait behind one button. */
    .ladder:not(.all) li:not(.chosen) {
      display: none;
    }
    .fold {
      all: unset;
      display: block;
      margin-bottom: var(--sp-2);
      color: var(--accent);
      font-size: var(--fs-13);
      cursor: pointer;
    }
    .fold:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 1px;
    }
  }
  .ladder ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .try {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
  }
  .try:hover {
    background: var(--surface-2);
  }
  .try:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .try.selected {
    border-color: var(--accent);
  }
  .title {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    font-weight: var(--fw-strong);
  }
  .facts,
  .faint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .outcome {
    display: flex;
    gap: var(--sp-2);
    align-items: baseline;
    font-size: var(--fs-13);
    font-weight: var(--fw-strong);
  }
  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: currentColor;
    transform: translateY(-1px);
  }
  .outcome.ok {
    color: var(--ok);
  }
  .outcome.run {
    color: var(--run);
  }
  .outcome.wait {
    color: var(--wait);
  }
  .outcome.warn {
    color: var(--warn);
  }
  .outcome.bad {
    color: var(--bad);
  }
  .outcome.mute {
    color: var(--mute);
  }
  .pulse .dot {
    animation: pulse 1.6s var(--ease) infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.35;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse .dot {
      animation: none;
    }
  }
  .limit {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
</style>
