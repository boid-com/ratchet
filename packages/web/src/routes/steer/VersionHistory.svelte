<script lang="ts">
  import { type DirectiveVersions, VERSION_SOURCE_WORDS } from '@ratchet-ui/shared'
  import Button from '../../lib/ui/Button.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import { authorWords, formatCount } from './words.ts'

  /**
   * Every version of a directive, newest first, with author and time (DIR-2), and the changes Ratchet's
   * journal records whose text this interface never saw. "What changed" compares a version with the one
   * before it; any two can be picked in the comparison.
   */
  let {
    load,
    oncompare,
    oncompareany,
    onretry,
  }: {
    load: { status: 'loading' } | { status: 'ready'; value: DirectiveVersions } | { status: 'error'; problem: string }
    /** Open the comparison from one text to another (`v:<n>`, `current`). */
    oncompare: (from: string, to: string) => void
    /** Open the comparison with its usual choice (the draft, else the latest change). */
    oncompareany: () => void
    onretry: () => void
  } = $props()

  let showUnseen = $state(false)
</script>

<section class="history" aria-labelledby="history-title" data-testid="version-history">
  <div class="head">
    <h3 id="history-title">Versions</h3>
    <Button size="sm" onclick={oncompareany} data-testid="compare-open">Compare…</Button>
  </div>
  {#if load.status === 'loading'}
    <Skeleton lines={4} label="Reading the versions" />
  {:else if load.status === 'error'}
    <ErrorState title="The versions could not be read" message={load.problem} {onretry} />
  {:else}
    {@const { versions, unseen } = load.value}
    <ol class="versions">
      {#each versions as version (version.n)}
        <li data-testid="version-{version.n}">
          <div class="line">
            <span class="n">Version {version.n}</span>
            <span class="when"><RelativeTime at={version.at} /></span>
          </div>
          <div class="what">
            {VERSION_SOURCE_WORDS[version.source]}{version.source === 'first-seen'
              ? ''
              : ` by ${authorWords(version.author)}`}{version.questionId ? ` · question ${version.questionId}` : ''}
          </div>
          <div class="line">
            <span class="chars">{formatCount(version.chars)} characters</span>
            {#if version.n > 1}
              <Button
                size="sm"
                variant="quiet"
                onclick={() => oncompare(`v:${version.n - 1}`, `v:${version.n}`)}
                data-testid="what-changed-{version.n}">What changed</Button
              >
            {/if}
          </div>
        </li>
      {/each}
    </ol>
    {#if versions.length > 0}
      <p class="start">
        History starts at version 1, when this interface first read the project.
      </p>
    {/if}
    {#if unseen.length > 0}
      <div class="unseen" data-testid="unseen-changes">
        <Button size="sm" variant="quiet" onclick={() => (showUnseen = !showUnseen)} aria-expanded={showUnseen}>
          {unseen.length === 1 ? '1 earlier change' : `${unseen.length} earlier changes`} recorded by Ratchet, text not kept
        </Button>
        {#if showUnseen}
          <ol class="versions dim">
            {#each unseen as change (change.journalSeq)}
              <li>
                <div class="line">
                  <span>{VERSION_SOURCE_WORDS[change.source]} by {authorWords(change.author)}</span>
                  <span class="when"><RelativeTime at={change.at} /></span>
                </div>
                {#if change.chars !== null || change.questionId !== null}
                  <div class="what">
                    {change.questionId ? `question ${change.questionId}` : ''}{change.questionId && change.chars !== null
                      ? ' · '
                      : ''}{change.chars !== null ? `${formatCount(change.chars)} characters` : ''}
                  </div>
                {/if}
              </li>
            {/each}
          </ol>
        {/if}
      </div>
    {/if}
  {/if}
</section>

<style>
  .history {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
  }
  .versions {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .versions li {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--sp-2) var(--sp-3);
    border-top: 1px solid var(--border);
    font-size: var(--fs-13);
  }
  .versions li:first-child {
    border-top: 0;
  }
  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    min-height: 24px;
  }
  .n {
    font-weight: var(--fw-strong);
  }
  .when,
  .chars {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .what {
    color: var(--text-dim);
  }
  .start {
    margin: 0;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .unseen {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--sp-2);
  }
  .dim li {
    color: var(--text-dim);
  }
</style>
