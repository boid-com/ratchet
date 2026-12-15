<script lang="ts">
  import Button from './Button.svelte'
  import Icon from './Icon.svelte'

  /** Something failed: what failed, what the user can do, and a retry when one makes sense (UX §7). */
  let {
    title,
    message,
    hint,
    technical,
    onretry,
    testid = 'error-state',
  }: {
    title: string
    message?: string | undefined
    hint?: string | undefined
    /** The server's own words, shown only on request (they may use internal terms). */
    technical?: string | null | undefined
    onretry?: (() => void) | undefined
    testid?: string | undefined
  } = $props()
</script>

<div class="error" role="alert" data-testid={testid}>
  <span class="icon"><Icon name="alert" size={20} /></span>
  <div class="text">
    <p class="title">{title}</p>
    {#if message}<p class="message">{message}</p>{/if}
    {#if hint}<p class="hint">{hint}</p>{/if}
    {#if technical}
      <details class="technical">
        <summary>Technical details</summary>
        <code>{technical}</code>
      </details>
    {/if}
    {#if onretry}<div class="retry"><Button icon="refresh" onclick={onretry}>Try again</Button></div>{/if}
  </div>
</div>

<style>
  .error {
    display: flex;
    gap: var(--sp-3);
    padding: var(--sp-4);
    border: 1px solid var(--border);
    border-left: 3px solid var(--bad);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .icon {
    color: var(--bad);
  }
  .title {
    font-weight: var(--fw-strong);
  }
  .message {
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .hint {
    color: var(--text-dim);
    margin-top: var(--sp-1);
  }
  .technical {
    margin-top: var(--sp-2);
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .technical summary {
    cursor: pointer;
  }
  .technical code {
    display: block;
    margin-top: var(--sp-1);
    overflow-wrap: anywhere;
  }
  .retry {
    margin-top: var(--sp-3);
  }
</style>
