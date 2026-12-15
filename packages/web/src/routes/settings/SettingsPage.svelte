<script lang="ts">
  import {
    RELEASE_MISMATCH_WORDS,
    type ReleaseRef,
    ratchetLineFor,
    SETTING_GROUP_WORDS,
    SETTING_GROUPS,
    SETTING_SPECS,
  } from '@ratchet-ui/shared'
  import { useActions } from '../../lib/live/actions.svelte.ts'
  import { useJournal, useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Banner from '../../lib/ui/Banner.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import type { ViewProps } from '../../router.ts'
  import { authorWords } from '../steer/words.ts'
  import AccessPanel from './AccessPanel.svelte'
  import { budgetUsed } from './format.ts'
  import HistoryPanel from './HistoryPanel.svelte'
  import NotifyStatus from './NotifyStatus.svelte'
  import OtherLimits from './OtherLimits.svelte'
  import ScheduleControls from './ScheduleControls.svelte'
  import SettingRow from './SettingRow.svelte'
  import { SettingsData } from './settings.svelte.ts'

  /**
   * Settings (PRODUCT §6.10, UX §5.9): the limits, parallel work, planning, budget and roles as typed
   * fields (each change one `config set`, pending until a cycle reads it, with who changed it last and,
   * beside a time limit, what was observed against it); what Ratchet does when something goes wrong, and
   * who is told (RS-3); the runners with secrets replaced; the three
   * Ratchet releases and where they differ; the schedule; how long this server keeps history; access.
   */
  let { params }: ViewProps = $props()

  const projectId = $derived(params.project ?? '')
  const project = useProject(() => params.project ?? null)
  const journal = useJournal(() => params.project ?? null)
  // Ask for the catalogue once the project is read: before, its mode is unknown and a second fetch would follow.
  const actions = useActions(
    () => (project.current?.project ? (params.project ?? null) : null),
    () => project.current?.project?.mode ?? null,
  )

  let data = $state.raw<SettingsData | null>(null)
  $effect.pre(() => {
    const id = params.project
    if (!id) return
    const store = new SettingsData(id)
    data = store
    void store.load()
  })
  $effect(() => {
    const events = journal.current?.events
    if (events !== undefined) data?.observe(events)
  })

  const view = $derived(data?.view ?? { status: 'loading' as const })
  const observeOnly = $derived(project.current?.project?.mode === 'observe')
  /** The project's own Ratchet line, which the commands given to copy start with (RS-CMD). */
  const ratchetLine = $derived(ratchetLineFor(project.current?.runState?.ratchet, project.current?.project ?? null))

  const RELEASE_WORDS: Record<ReleaseRef['role'], string> = {
    schedule: 'The schedule runs',
    commands: 'This interface runs commands with',
    registered: 'Registered for this project, not used',
    'worker-plugin': 'Workers load Ratchet’s plugin from',
  }

  function releaseWords(ref: ReleaseRef): string {
    if (ref.path === null) {
      if (ref.role === 'schedule') return 'no schedule unit was found for this project'
      if (ref.role === 'commands') return 'nothing: this project is observed only'
      return 'no plugin release (workers do not run through DSH)'
    }
    if (ref.vendored) return 'the copy in this repository (release da327fb with Ratchet UI’s changes)'
    if (ref.commit !== null) return `release ${ref.commit.slice(0, 7)}`
    return 'a Ratchet whose release cannot be told from its path'
  }
</script>

<div class="page" data-testid="settings-page">
  <h1>Settings</h1>
  <p class="lead">
    Changes apply from the next cycle. Running agents keep their current settings.
  </p>

  {#if nav.at !== null}
    <Banner tone="warn" testid="settings-present">
      Settings shows the configuration as it is now, not as it was at the moment you are looking at. Anything
      changed here changes the present.
    </Banner>
  {/if}
  {#if view.status === 'loading' || data === null}
    <Skeleton lines={12} label="Reading the settings" />
  {:else if view.status === 'error'}
    <ErrorState
      title="The settings could not be read"
      message={view.problem}
      onretry={() => void data?.load()}
      testid="settings-error"
    />
  {:else}
    {@const settings = view.value}
    {@const runnerNames = settings.runners.map((runner) => runner.name)}
    {@const fromFile = settings.fields.find((field) => field.lastChange?.fromFile)?.lastChange ?? null}
    {#if settings.configProblem !== null}
      <Banner tone="warn" testid="config-problem">
        The configuration could not be read ({settings.configProblem}); Ratchet’s defaults are shown.
      </Banner>
    {/if}
    {#if settings.mismatches.length > 0}
      <Banner tone="warn" testid="release-mismatch">
        {#each settings.mismatches as mismatch (mismatch)}<p class="mismatch">{RELEASE_MISMATCH_WORDS[mismatch]}</p>{/each}
      </Banner>
    {/if}
    {#if fromFile !== null}
      <p class="dim" data-testid="config-file-change">
        The whole configuration was last set from a file by {authorWords(fromFile.by)}
        <RelativeTime at={fromFile.at} />{settings.fields.some((field) => field.pending && field.lastChange?.fromFile)
          ? '; it applies from the next cycle'
          : ''}. Changes of single settings since then show on their rows.
      </p>
    {/if}
    {#if settings.journalFrom !== null}
      <p class="dim" data-testid="journal-window">
        Who changed a setting, and the times observed against the limits, count the journal from
        <LocalTime at={settings.journalFrom} /> on; older entries are not read here.
      </p>
    {/if}
    {#if observeOnly}
      <p class="observe" data-testid="settings-observe">
        This project is observed only: the settings are shown as they are and cannot be changed here.
      </p>
    {/if}

    {#each SETTING_GROUPS as group (group)}
      {@const fields = settings.fields.filter((field) => SETTING_SPECS[field.key].group === group)}
      <Panel title={SETTING_GROUP_WORDS[group]} testid="group-{group}">
        {#if group === 'telling'}
          <NotifyStatus
            configured={settings.notify.configured}
            told={project.current?.runState?.told ?? null}
            {ratchetLine}
          />
        {/if}
        <div class="rows">
          {#each fields as field (field.key)}
            <SettingRow
              {projectId}
              {field}
              runners={runnerNames}
              spec={actions.catalogue['config.set']}
              used={budgetUsed(settings.budgetToday, field.key)}
            />
          {/each}
        </div>
      </Panel>
    {/each}

    <OtherLimits limits={settings.otherLimits} {projectId} {ratchetLine} />

    <Panel title="Runners" subtitle="Environment values and secrets are never shown." testid="runners">
      {#if settings.runners.length === 0}
        <p class="dim">The configuration defines no runners.</p>
      {:else}
        <ul class="runners">
          {#each settings.runners as runner (runner.name)}
            <li data-testid="runner-{runner.name}">
              <div class="runner-head">
                <code class="runner-name">{runner.name}</code>
                <span class="dim">{runner.frontier ? 'cloud model' : 'local'}{runner.usedBy.length > 0
                    ? ` · ${runner.usedBy.join(', ')}`
                    : ' · not used by any role'}</span>
              </div>
              <dl>
                {#if runner.preset}<dt>Preset</dt><dd>{runner.preset}</dd>{/if}
                {#if runner.model}<dt>Model</dt><dd>{runner.model}</dd>{/if}
                {#if runner.format}<dt>Output</dt><dd>{runner.format}</dd>{/if}
                {#if runner.where}<dt>Where</dt><dd>{runner.where}</dd>{/if}
                {#if runner.argv.length > 0}<dt>Command</dt><dd><code>{runner.argv.join(' ')}</code></dd>{/if}
                {#if runner.env.length > 0}<dt>Environment</dt><dd><code>{runner.env.join(', ')}</code> (values hidden)</dd>{/if}
              </dl>
            </li>
          {/each}
        </ul>
      {/if}
    </Panel>

    <Panel title="Versions" subtitle="The Ratchet releases that work on this project." testid="versions">
      <ul class="releases">
        {#each settings.releases as ref (ref.role)}
          <li data-testid="release-{ref.role}" data-flagged={settings.mismatches.includes(ref.role as never)}>
            <span class="release-role">{RELEASE_WORDS[ref.role]}</span>
            <span>{releaseWords(ref)}</span>
            {#if settings.mismatches.includes(ref.role as never)}<span class="flag">differs from the schedule</span>{/if}
            {#if ref.path !== null}<code class="path">{ref.path}</code>{/if}
          </li>
        {/each}
      </ul>
    </Panel>

    <Panel title="Schedule" testid="schedule">
      {#if settings.scheduleUnit !== null}
        <p>
          Cycles are started by the systemd user timer <code>{settings.scheduleUnit.replace(/\.service$/, '.timer')}</code>.
          Whether it is running shows on the Now page.
        </p>
      {:else}
        <p class="dim">No schedule unit was found for this project: cycles run only when someone starts them.</p>
      {/if}
      <ScheduleControls
        {projectId}
        unit={settings.scheduleUnit}
        start={actions.catalogue['schedule.start']}
        stop={actions.catalogue['schedule.stop']}
        onchanged={() => void data?.load()}
      />
    </Panel>

    <HistoryPanel {projectId} />

    <AccessPanel />
  {/if}
</div>

<style>
  .page {
    max-width: var(--content-max);
    margin-inline: auto;
    padding: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
    font-weight: var(--fw-strong);
  }
  .lead {
    margin: 0;
    color: var(--text-dim);
    max-width: 72ch;
  }
  .observe,
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .mismatch {
    margin: 0;
  }
  .rows {
    display: flex;
    flex-direction: column;
  }
  .runners,
  .releases {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .runners li {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  .runners li:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }
  .runner-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2);
  }
  .runner-name {
    font-family: var(--mono);
    font-weight: var(--fw-strong);
  }
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px var(--sp-3);
    margin: 0;
    font-size: var(--fs-13);
  }
  dt {
    color: var(--text-faint);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  code {
    font-family: var(--mono);
    font-size: var(--fs-12);
  }
  .releases li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-1) var(--sp-2);
  }
  .release-role {
    font-weight: var(--fw-strong);
  }
  .flag {
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .flag::before {
    content: '⚠ ';
  }
  .path {
    flex-basis: 100%;
    color: var(--text-faint);
    overflow-wrap: anywhere;
  }
  @media (max-width: 699px) {
    .page {
      padding: var(--sp-3);
    }
  }
</style>
