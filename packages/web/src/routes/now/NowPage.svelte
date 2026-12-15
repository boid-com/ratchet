<script lang="ts">
  import { ERROR_CODE_WORDS, type ErrorCode, ratchetLineFor } from '@ratchet-ui/shared'
  import { clock } from '../../lib/format/clock.svelte.ts'
  import { stoppedBy, waitingForYou } from '../../lib/format/standing.ts'
  import { useActions } from '../../lib/live/actions.svelte.ts'
  import { live } from '../../lib/live/client.svelte.ts'
  import { BEFORE_HISTORY } from '../../lib/live/past.svelte.ts'
  import { useProject } from '../../lib/live/use.svelte.ts'
  import { useWorkLabels } from '../../lib/live/work-labels.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import EmptyState from '../../lib/ui/EmptyState.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import { projectHref, type ViewProps } from '../../router.ts'
  import SinceLastLook from '../history/SinceLastLook.svelte'
  import AlertsStrip from './AlertsStrip.svelte'
  import CommandsWaiting from './CommandsWaiting.svelte'
  import HealthPanel from './HealthPanel.svelte'
  import LastDay from './LastDay.svelte'
  import NeedsYou from './NeedsYou.svelte'
  import NextQueue from './NextQueue.svelte'
  import NotGoingWell from './NotGoingWell.svelte'
  import NotifyControl from './NotifyControl.svelte'
  import { beingBuilt } from './now-model.ts'
  import Progress from './Progress.svelte'
  import RecentResults from './RecentResults.svelte'
  import RightNow from './RightNow.svelte'
  import Standing from './Standing.svelte'
  import SupervisorPanel from './SupervisorPanel.svelte'

  /** The live monitor (PRODUCT §6.2, UX §5.2): what I can use, what is happening, what needs me. */
  let { params }: ViewProps = $props()

  const project = useProject(() => params.project ?? null)
  const store = $derived(project.current)
  const ready = $derived(store?.status === 'ready' ? store : null)
  // Asked once the project is read: its mode decides what the catalogue offers, and asking before would
  // read it twice on every visit.
  const actions = useActions(
    () => (ready?.project?.mode === 'operate' ? (params.project ?? null) : null),
    () => ready?.project?.mode ?? null,
  )

  /** The alerts the standing card states in full while the run stands (RS-2): the strip leaves them to it. */
  const STATED_BY_STANDING = ['stopped', 'held'] as const

  let progressOpen = $state(false)
  let healthOpen = $state(false)
  const labels = useWorkLabels(() => (progressOpen ? (params.project ?? null) : null))
  const tasks = $derived(ready ? [...ready.tasks.values()] : [])
  /** Ruling 40: what waits for the owner while the run may move, one decision list. */
  const waiting = $derived(waitingForYou(tasks, ready?.runState?.foreign ?? []))
  const building = $derived(beingBuilt(tasks))
  const activities = $derived(ready ? [...ready.activities.values()] : [])
  const questions = $derived(ready ? [...ready.questions.values()] : [])
  // A cached action catalogue must not grant a write during a mode or history change.
  const interactive = $derived(nav.at === null && ready?.project?.mode === 'operate')
  /** Changes when a try starts or ends: the last 24 hours are read again then. */
  const triesSoFar = $derived(ready ? [...ready.tasks.values()].reduce((sum, task) => sum + task.tries, 0) : 0)
  /** The supervisor stopped answering (killed mid-try): tries in progress are stalled, not being built. */
  const stalledSince = $derived(
    ready?.runState?.state === 'stuck' ? (ready.supervisor?.lock?.heartbeatAt ?? ready.runState.since ?? null) : null,
  )

  // A topic the server never answers: say so after a while instead of loading forever.
  let waitingSince = $state<number | null>(null)
  $effect(() => {
    if (store?.status === 'loading' && live.socket.state === 'live') waitingSince ??= Date.now()
    else waitingSince = null
  })
  const silent = $derived(waitingSince !== null && clock.now - waitingSince > 8000)
  const refusal = $derived(
    store?.problemCode && store.problemCode in ERROR_CODE_WORDS
      ? ERROR_CODE_WORDS[store.problemCode as ErrorCode]
      : null,
  )
</script>

<div class="page" data-testid="now-page">

  {#if store === null || (store.status === 'loading' && live.socket.state !== 'offline')}
    <div class="loading" aria-busy="true">
      {#if silent}
        <p class="silent" role="status" data-testid="now-silent">
          The server has not sent this project's state yet. It may still be reading a large project; if this
          stays, the project may not be served here.
        </p>
      {/if}
      <div class="card"><Skeleton lines={3} height={18} label="Reading the project" /></div>
      <div class="columns">
        <div class="card"><Skeleton lines={5} /></div>
        <div class="card"><Skeleton lines={4} /></div>
      </div>
    </div>
  {:else if store.status === 'loading'}
    <ErrorState
      title="The project's state has not arrived"
      message="The connection to the server is down."
      hint="It reconnects by itself; the page fills in as soon as it does."
    />
  {:else if store.status === 'error' && store.problemCode === BEFORE_HISTORY}
    <EmptyState title="Nothing was recorded at this moment" icon="clock" testid="before-history">
      <p>{store.problem}</p>
      {#snippet actions()}<Button href={projectHref(params.project ?? '', 'now')}>Return to now</Button>{/snippet}
    </EmptyState>
  {:else if store.status === 'error' || ready === null}
    <ErrorState
      title="This project could not be read"
      message={refusal ?? 'The server sent something this page cannot show.'}
      hint="If its state folder moved or was removed, add the project again from the Projects page."
      technical={store.problem}
      onretry={() => location.reload()}
    />
  {:else}
    {#if actions.problem && interactive}
      <p class="no-actions" role="status" data-testid="actions-problem">
        The actions of this project could not be loaded, so its buttons are hidden for now ({actions.problem}).
        Reload the page to try again.
      </p>
    {/if}
    {@const projectId=params.project ?? ''}
    <div class="overview" data-testid="statements">
      {#if ready.runState?.standing?.length}
        <Standing
          {projectId}
          run={ready.runState}
          buttons={[
            ...(actions.available('run.restart') ? (['unhalt'] as const) : []),
            ...(actions.available('run.resume') ? (['resume'] as const) : []),
          ]}
        />
      {/if}
      <header class="intro">
        <h1>Run overview</h1>
        {#if ready.supervisor}
          <SupervisorPanel
            {projectId}
            supervisor={ready.supervisor}
            {activities}
            {actions}
            standing={ready.runState?.standing ?? []}
          />
        {/if}
      </header>
      <AlertsStrip
        alerts={[...ready.alerts.values()]}
        {projectId}
        tasks={ready.tasks}
        stated={ready.runState && stoppedBy(ready.runState) ? STATED_BY_STANDING : []}
      />
      <NeedsYou
        {projectId} {questions} tasks={ready.tasks} {actions} {waiting}
        standing={ready.runState?.standing}
        ratchetLine={ratchetLineFor(ready.runState?.ratchet, ready.project)}
      />
      <CommandsWaiting
        {projectId} others={[...ready.waiting.values()]} {actions}
        lock={ready.supervisor?.lock ?? null} queued={ready.runState?.queued ?? []}
      />
      <div class="columns">
        <div class="stream">
          <RightNow
            {projectId}
            activities={ready.activities}
            tasks={ready.tasks}
            runState={ready.runState}
            runOrder={ready.runOrder?.entries ?? []}
            supervisor={ready.supervisor}
            building={stalledSince===null ? building : []}
            stalled={stalledSince===null ? [] : building}
            {stalledSince}
            canGuide={interactive && !!actions.available('task.tell')}
          />
          <NextQueue {projectId} tasks={ready.tasks} order={ready.runOrder}
            editable={interactive && !!actions.available('task.edit')}
            forbidden={[ready.project?.repo ?? '',ready.project?.stateDir ?? ''].filter(Boolean)} />
        </div>
        <aside class="stream" aria-label="Results and diagnostics">
          <RecentResults {projectId} {tasks} runState={ready.runState} />
          <NotGoingWell {projectId} {tasks} />
          <div class="inspection">
            {#if ready.health || nav.at===null}
              <details data-testid="health" bind:open={healthOpen}>
                <summary>Run health{#if ready.health && ready.health.suite.state!=='unknown'}<span>Tests {ready.health.suite.state}</span>{/if}</summary>
                {#if healthOpen}
                  {#if ready.health}
                    <HealthPanel health={ready.health} running={tasks.flatMap((task) => (task.running ? [task.running.startedAt] : []))}/>
                  {/if}
                  {#if nav.at===null}
                    <LastDay {projectId} ended={triesSoFar} />
                  {/if}
                {/if}
              </details>
            {/if}
            {#if nav.at===null}
              <details class="notifications">
                <summary>Notifications</summary>
                {#if ready.runState?.standing?.length===0}
                  <Standing {projectId} run={ready.runState} />
                {/if}
                <NotifyControl />
              </details>
            {/if}
          </div>
        </aside>
      </div>
      {#if nav.at === null}<SinceLastLook {projectId} />{/if}
      <details class="progress" bind:open={progressOpen}>
        <summary>Progress by requirement</summary>
        {#if progressOpen}
          <Progress {projectId} {tasks} order={ready.runOrder?.entries ?? []} {labels} />
        {/if}
      </details>
    </div>
  {/if}
</div>

<style>
  .page {
    max-width: var(--content-max);
    padding: 40px;
    margin-inline: auto;
  }
  .intro {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  h1 { font-size: var(--fs-28); line-height: 1.2; }
  .overview, .loading, .stream {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    min-width: 0;
  }
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1.7fr) minmax(320px, 1fr);
    gap: var(--sp-8);
    align-items: start;
    margin-top: var(--sp-4);
  }
  .stream { gap: var(--sp-8); }
  .no-actions {
    margin-bottom: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .silent { color: var(--text-dim); }
  .card {
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--panel-radius);
  }
  .columns :global(.work-list header) {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .columns :global(.work-list .more) {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
    white-space: nowrap;
  }
  .columns :global(.work-list ol) {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border);
  }
  .columns :global(.work-list li) {
    display: grid;
    grid-template-columns: auto minmax(0,1fr) auto;
    align-items: start;
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
    overflow-wrap: anywhere;
  }
  .columns :global(.work-list li + li) { border-top: 1px solid var(--border); }
  .columns :global(.work-list .title) {
    font-weight: var(--fw-strong);
    color: var(--text);
  }
  .columns :global(.work-list .title:hover) { color: var(--accent); }
  .columns :global(.work-list .btn) {
    align-self: center;
  }
  .columns :global(.work-list li:has(.btn) .title) {
    display: inline-block;
    padding-top: var(--sp-1);
  }
  .columns :global(.work-list .meta) {
    color: var(--text-dim);
    margin-top: var(--sp-1);
    font-size: var(--fs-13);
  }
  .columns :global(.work-list .empty) { color: var(--text-dim); }
  details { border-top: 1px solid var(--border); }
  summary {
    cursor: pointer;
    padding: var(--sp-3) 0;
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
  }
  summary span {
    color: var(--text-dim);
    font-weight: var(--fw);
    font-size: var(--fs-13);
    margin-left: var(--sp-3);
  }
  summary:hover { color: var(--accent); }
  .inspection :global(.panel) {
    margin-bottom: var(--sp-2);
  }
  @media (max-width: 1099px) {
    .page { padding: var(--sp-6); }
    .columns { gap: var(--sp-6); }
  }
  @media (max-width: 960px) {
    .columns { grid-template-columns: minmax(0,1fr); }
  }
  @media (max-width: 699px) {
    .page { padding: var(--sp-4); }
    .stream, .columns { gap: var(--sp-4); }
    .columns { margin-top: 0; }
    h1 { font-size: var(--fs-24); }
  }
</style>
