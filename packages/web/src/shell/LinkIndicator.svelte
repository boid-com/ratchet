<script lang="ts">
  import type { LinkState } from './model.ts'

  let { state }: { state: LinkState } = $props()

  const words: Record<LinkState, string> = {
    connecting: 'Connecting…',
    live: 'Live',
    offline: 'Offline — retrying',
    incompatible: 'Reload needed',
    'signed-out': 'Signed out',
  }
</script>

<span class="link" data-state={state} data-testid="link-state" role="status" title={words[state]}>
  <span class="dot" aria-hidden="true"></span><span class="word">{words[state]}</span>
</span>

<style>
  .link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-dim);
    font-size: var(--fs-12);
    white-space: nowrap;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--warn);
  }
  [data-state='live'] .dot {
    background: var(--ok);
  }
  [data-state='offline'] .dot,
  [data-state='incompatible'] .dot,
  [data-state='signed-out'] .dot {
    background: var(--bad);
  }
  @media (max-width: 699px) {
    .word {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
  }
</style>
