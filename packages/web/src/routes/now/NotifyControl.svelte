<script lang="ts">
  import { notifier } from '../../lib/live/notifications.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Icon from '../../lib/ui/Icon.svelte'

  /** Turning browser notifications on (NOW-11): questions for you by default, technical issues on request. */
</script>

<div class="notify" data-testid="notify">
  {#if notifier.permission === 'default'}
    <Button size="sm" variant="quiet" icon="bell" onclick={() => notifier.request()} data-testid="notify-enable"
      >Notify me in this browser when a question is for me</Button
    >
  {:else if notifier.permission === 'granted'}
    <span class="dim"><Icon name="bell" size={14} /> This browser tells you about questions for you.</span>
    <label class="dim">
      <input
        type="checkbox"
        checked={notifier.technical}
        onchange={(event) => notifier.setTechnical((event.currentTarget as HTMLInputElement).checked)}
        data-testid="notify-technical"
      />
      and about technical issues
    </label>
  {:else if notifier.permission === 'denied'}
    <span class="dim"><Icon name="bell" size={14} /> Notifications are blocked for this site in the browser's settings.</span>
  {/if}
</div>

<style>
  .notify {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-3);
    font-size: var(--fs-13);
  }
  .dim {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-dim);
  }
</style>
