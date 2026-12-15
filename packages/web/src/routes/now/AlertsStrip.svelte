<script lang="ts">
  import { ALERT_NEXT_WORDS, ALERT_WORDS, type Alert } from '@ratchet-ui/shared'
  import { notifier } from '../../lib/live/notifications.svelte.ts'
  import Icon from '../../lib/ui/Icon.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../router.ts'

  /**
   * NOW-11 in the page: conditions worth attention (stopped, held, idle with work waiting, suite failing,
   * work taken back out, spend at 80 %, a file that cannot be read). Questions have their own cards below.
   * An alert about one task names it and leads to it.
   */
  let {
    alerts,
    projectId = '',
    tasks = new Map(),
    stated = [],
  }: {
    alerts: Alert[]
    projectId?: string
    tasks?: ReadonlyMap<string, { title: string }>
    /** Kinds another part of the page states in full (RS-2: the run's stop and hold, in its standing). */
    stated?: readonly Alert['kind'][]
  } = $props()

  const shown = $derived(
    alerts
      .filter((a) => a.kind !== 'question-for-you' && a.kind !== 'question-technical' && !stated.includes(a.kind))
      .filter((a) => a.lane === 'you' || notifier.technical)
      .sort((a, b) => b.since.localeCompare(a.since)),
  )
</script>

{#if shown.length > 0}
  <ul class="alerts" data-testid="alerts" aria-label="Alerts">
    {#each shown as alert (alert.id)}
      <li class="alert" class:bad={alert.kind === 'stopped' || alert.kind === 'suite-failing' || alert.kind === 'work-taken-back'} data-testid={`alert-${alert.kind}`}>
        <Icon name="alert" />
        <span class="words"
          ><strong>{ALERT_WORDS[alert.kind]}</strong>{#if alert.detail}<span class="detail">: {alert.detail}</span>{/if}{#if ALERT_NEXT_WORDS[alert.kind]}<span
              class="next"
              data-testid="alert-next">{ALERT_NEXT_WORDS[alert.kind]}</span
            >{/if}{#if alert.taskId !== null && projectId !== ''}<a
              class="task"
              data-testid="alert-task"
              href={pathOf('p', projectId, 'tasks', alert.taskId)}
              >{tasks.get(alert.taskId)?.title ?? 'Open the task'} ({alert.taskId})</a
            >{/if}</span
        >
        <span class="since"><RelativeTime at={alert.since} /></span>
      </li>
    {/each}
  </ul>
{/if}



<style>
  .alerts {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .alert {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn);
  }
  .alert.bad {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .words {
    flex: 1;
    min-width: 0;
  }
  .detail {
    color: var(--text);
  }
  .next {
    display: block;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .task {
    display: block;
    font-size: var(--fs-13);
  }
  .since {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
</style>
