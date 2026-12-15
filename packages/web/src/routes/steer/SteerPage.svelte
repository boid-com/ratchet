<script lang="ts">
  import { DIRECTIVE_KINDS, type DirectiveKind, ratchetLineFor } from '@ratchet-ui/shared'
  import { useActions } from '../../lib/live/actions.svelte.ts'
  import { useJournal, useProject } from '../../lib/live/use.svelte.ts'
  import { nav } from '../../lib/nav/location.svelte.ts'
  import Banner from '../../lib/ui/Banner.svelte'
  import ErrorState from '../../lib/ui/ErrorState.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import Tabs from '../../lib/ui/Tabs.svelte'
  import { projectHref, type ViewProps } from '../../router.ts'
  import ConsoleTab from './console/ConsoleTab.svelte'
  import DirectivesTab from './DirectivesTab.svelte'
  import GoalTab from './GoalTab.svelte'
  import NotesTab from './NotesTab.svelte'
  import RoleGuidancePanel from './roles/RoleGuidancePanel.svelte'
  import { SteerData } from './steer.svelte.ts'

  /**
   * Steer (PRODUCT §6.8, UX §5.7): the standing decisions and the lessons for workers, edited here and saved
   * as one Ratchet command each, with every version kept; the project’s goal; the notes for operators; and the
   * operator console.
   * The tab, the directive and the conversation are in the URL (`?tab=`, `?which=lessons`, `?session=`).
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

  let data = $state.raw<SteerData | null>(null)
  $effect.pre(() => {
    const id = params.project
    if (!id) return
    const store = new SteerData(id)
    data = store
    void store.load()
  })
  // Live: whatever Ratchet records about directives or notes fetches them again.
  $effect(() => {
    const events = journal.current?.events
    if (events !== undefined) data?.observe(events)
  })

  const TABS = ['directives', 'goal', 'notes', 'roles', 'console'] as const
  type TabId = (typeof TABS)[number]
  const tab = $derived<TabId>(
    TABS.includes(nav.query.get('tab') as TabId) ? (nav.query.get('tab') as TabId) : 'directives',
  )
  const which = $derived<DirectiveKind>(
    DIRECTIVE_KINDS.includes(nav.query.get('which') as DirectiveKind)
      ? (nav.query.get('which') as DirectiveKind)
      : 'decisions',
  )

  function setQuery(name: string, value: string | null): void {
    const query = new URLSearchParams(nav.search)
    if (value === null) query.delete(name)
    else query.set(name, value)
    const rest = query.toString()
    nav.navigate(`${nav.pathname}${rest ? `?${rest}` : ''}`, { replace: true })
  }

  /** The project's paths, for the editors' trespass check; the past (read only) does not need them. */
  const paths = $derived(project.current?.project ?? null)
  const NO_PATHS = { repo: '', stateDir: '' }
  /** Notes written by the moment looked at (all of them in the present). */
  const notesCount = $derived.by(() => {
    if (snapshot.status !== 'ready') return 0
    const at = nav.at
    if (at === null) return snapshot.value.notes.length
    return snapshot.value.notes.filter((note) => note.at !== null && Date.parse(note.at) <= Date.parse(at)).length
  })
  const snapshot = $derived(data?.snapshot ?? { status: 'loading' as const })
</script>

<div class="page" data-testid="steer-page">
  <h1>Steer</h1>
  <p class="lead">
    {#if tab==='directives'}
      Changes apply from the next brief. To guide a running worker, open its task on <a href={projectHref(projectId,'now',nav.at)}>Now</a>.
    {:else if tab==='goal'}Set the outcome and how the team will recognize it.
    {:else if tab==='roles'}Request a new plan or ask the manager to review the run.
    {:else if tab==='notes'}Leave context for the next operator.
    {:else}Ask about the project and review proposed changes before they run.{/if}
  </p>
  {#if nav.at !== null}
    <Banner tone="warn" testid="steer-present">
      Directives and notes show what was in force at the moment you are looking at, as far as this interface
      recorded it; nothing can be changed from the past. The console answers about the present.
    </Banner>
  {/if}
  <Tabs
    tabs={[
      { id: 'directives', label: 'Directives' },
      { id: 'goal', label: 'Goal' },
      {
        id: 'notes',
        label: 'Notes',
        ...(notesCount > 0 ? { count: notesCount } : {}),
      },
      { id: 'roles', label: 'Roles' },
      { id: 'console', label: 'Console' },
    ]}
    selected={tab}
    label="Steer"
    onchange={(id) => setQuery('tab', id === 'directives' ? null : id)}
    testid="steer-tabs"
  >
    {#snippet panel(id)}
      {#if id === 'roles'}
        <p class="roles-lead" data-testid="roles-lead">
          Sending a message runs that agent now and may incur model costs. Follow the result here or in Agents.
        </p>
        {#if nav.at !== null}
          <p class="dim" data-testid="roles-past">Messages to the planner and the manager are sent in the present only.</p>
        {:else}
          <div class="roles" data-testid="roles-tab">
            <RoleGuidancePanel {projectId} role="planner" spec={actions.catalogue['plan.guidance']} />
            <RoleGuidancePanel {projectId} role="manager" spec={actions.catalogue['manager.now']} />
            {#if project.current?.project?.mode === 'observe'}
              <p class="dim">This project is observed only: nothing can be sent from here.</p>
            {/if}
          </div>
        {/if}
      {:else if id === 'console'}
        <ConsoleTab
          {projectId}
          session={nav.query.get('session')}
          onsession={(session) => setQuery('session', session)}
          specs={actions.catalogue}
          observeOnly={project.current?.project?.mode === 'observe'}
        />
      {:else if snapshot.status === 'loading' || data === null || (paths === null && nav.at === null)}
        <Skeleton lines={10} label="Reading the directives" />
      {:else if snapshot.status === 'error'}
        <ErrorState
          title="The directives could not be read"
          message={snapshot.problem}
          hint="The project’s files may be unreadable right now."
          onretry={() => void data?.load()}
          testid="steer-error"
        />
      {:else if id === 'goal'}
        {#if nav.at !== null}
          <p class="dim" data-testid="goal-past">The goal is shown and changed in the present only.</p>
        {:else}
          <GoalTab
            {projectId}
            goal={snapshot.value.goal}
            paths={paths ?? NO_PATHS}
            spellings={snapshot.value.spellings}
            spec={actions.catalogue['goal.set']}
            onchanged={() => void data?.load()}
            ratchetLine={ratchetLineFor(project.current?.runState?.ratchet, project.current?.project ?? null)}
          />
        {/if}
      {:else if id === 'directives'}
        <DirectivesTab
          {projectId}
          {data}
          snapshot={snapshot.value}
          paths={paths ?? NO_PATHS}
          {which}
          onwhich={(kind) => setQuery('which', kind === 'decisions' ? null : kind)}
          specs={{ decisions: actions.catalogue['decisions.set'], lessons: actions.catalogue['lessons.set'] }}
          addLesson={actions.catalogue['lessons.add']}
          at={nav.at}
        />
      {:else}
        <NotesTab
          {projectId}
          notes={snapshot.value.notes}
          spec={actions.catalogue['note.add']}
          onadded={() => void data?.load()}
          at={nav.at}
        />
      {/if}
    {/snippet}
  </Tabs>
</div>

<style>
  .roles-lead {
    margin: 0 0 var(--sp-3);
    max-width: 72ch;
    color: var(--text-dim);
  }
  .roles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
    gap: var(--sp-4);
    align-items: start;
  }
  .dim {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .page {
    max-width: var(--content-max);
    margin-inline: auto;
    padding: var(--sp-6);
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-24);
    font-weight: var(--fw-strong);
  }
  .lead a { text-decoration: underline; }
  .lead {
    margin: 0 0 var(--sp-2);
    color: var(--text-dim);
    max-width: 72ch;
  }
  @media (max-width: 699px) {
    .page {
      padding: var(--sp-3);
    }
  }
</style>
