<script lang="ts">
  import {
    ProjectRecordResponseSchema,
    REGRESSION_FORMATS,
    type RegressionFormat,
    RUNNER_CHOICE_WORDS,
    RUNNER_CHOICES,
    type RunnerChoice,
    SETUP_STEP_WORDS,
    type SetupInspection,
    SetupInspectionSchema,
    type SetupSession,
    SetupSessionResponseSchema,
    type SetupStep,
    TEST_FORMAT_WORDS,
    trespassSpans,
  } from '@ratchet-ui/shared'
  import { tick } from 'svelte'
  import { clock } from '../../../lib/format/clock.svelte.ts'
  import { formatDuration } from '../../../lib/format/time.ts'
  import { ApiError, api, errorWords, readForView } from '../../../lib/live/api.ts'
  import { nav } from '../../../lib/nav/location.svelte.ts'
  import Banner from '../../../lib/ui/Banner.svelte'
  import Button from '../../../lib/ui/Button.svelte'
  import ChoiceGroup from '../../../lib/ui/ChoiceGroup.svelte'
  import Icon from '../../../lib/ui/Icon.svelte'
  import TextArea from '../../../lib/ui/TextArea.svelte'
  import TextField from '../../../lib/ui/TextField.svelte'
  import { toasts } from '../../../lib/ui/toast.svelte.ts'
  import { projectHref, type ViewProps } from '../../../router.ts'
  import SetupRunView from './SetupRunView.svelte'
  import { canOpen, healthy, NO_FIELDS, pathList, runOf, type StepState, stepState } from './setup-model.ts'

  /**
   * The New project wizard (PRODUCT PRJ-4, UX §5.1): a folder, then one card per step. Each step runs one
   * real command on the server and shows it with its result as it came; nothing runs before its button.
   * The session id is in the URL (`?setup=`), so a reload shows the same steps and results.
   */

  let _props: ViewProps = $props()

  /** Ratchet's default `brief.goalMaxChars`: the goal goes whole into every brief. */
  const GOAL_LIMIT = 4000

  let path = $state('')
  let inspection = $state<SetupInspection | null>(null)
  let inspectError = $state<string | null>(null)
  let session = $state<SetupSession | null>(null)
  let loadError = $state<string | null>(null)
  let starting = $state(false)
  let startError = $state<string | null>(null)
  /** The step this page is waiting on, and since when (the server's own `running` arrives with the answer). */
  let waiting = $state<{ step: SetupStep; since: number } | null>(null)
  let errors = $state<Partial<Record<SetupStep, string>>>({})
  /** Done steps whose fields are open again. */
  let editing = $state<Partial<Record<SetupStep, boolean>>>({})
  let opening = $state(false)

  let mainBranch = $state('main')
  let goalKind = $state<'goal' | 'discovery'>('goal')
  let goalText = $state('')
  let brief = $state('')
  let regression = $state('')
  let format = $state<RegressionFormat>('exit')
  let setupCommand = $state('')
  let protectedText = $state('test/**')
  let worker = $state<RunnerChoice>('claude-sonnet')
  let reviewer = $state<RunnerChoice | 'none'>('none')
  let interval = $state<'60' | '300' | '900'>('60')

  const setupId = $derived(nav.query.get('setup'))

  /** What the goal or brief names that would stop an agent (the rule the server applies), said as it is typed. */
  const goalProblem = $derived.by(() => {
    if (session === null) return null
    const span = trespassSpans(goalKind === 'goal' ? goalText : brief, {
      repo: session.path,
      stateDir: session.stateDir,
    })[0]
    if (span === undefined) return null
    const what = span.label.startsWith('the ') ? `${span.label} (${span.found})` : `"${span.found}"`
    return `This names ${what}. An agent that repeats it is stopped at once; describe it another way.`
  })

  // A reload (or a link) with `?setup=` shows that session again.
  $effect(() => {
    const id = setupId
    if (id === null || session?.id === id) return
    const controller = new AbortController()
    api
      .get(`/api/setup/${encodeURIComponent(id)}`, SetupSessionResponseSchema, controller.signal)
      .then((answer) => {
        session = answer.session
        path = answer.session.path
        loadError = null
      })
      .catch((failure: unknown) => {
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        loadError =
          failure instanceof ApiError && failure.code === 'not_found'
            ? 'This setup is no longer on the server (it was restarted). If Ratchet was already set up in the folder, add it from the Projects page; otherwise start again.'
            : errorWords(failure)
      })
    return () => controller.abort()
  })

  // What is at the folder, as it is typed (debounced).
  $effect(() => {
    const folder = path.trim()
    // Forget the previous folder immediately, including during the debounce.
    inspection = null
    inspectError = null
    startError = null
    if (session !== null || !folder.startsWith('/')) return
    let cancel: (() => void) | undefined
    const timer = setTimeout(() => {
      cancel = readForView(
        `/api/setup/inspect?path=${encodeURIComponent(folder)}`,
        SetupInspectionSchema,
        (answer) => {
          inspection = answer
        },
        (message) => {
          inspectError = message
        },
      )
    }, 250)
    return () => {
      clearTimeout(timer)
      cancel?.()
    }
  })

  const found = $derived.by(() => {
    if (inspection === null) return null
    if (inspection.plan === 'refuse') return inspection.problem
    if (inspection.plan === 'create') {
      return inspection.exists
        ? 'An empty folder. The wizard makes it a git repository first.'
        : 'This folder does not exist yet. The wizard creates it and makes it a git repository.'
    }
    return `A git repository on the branch "${inspection.branch}". Ratchet starts from its latest commit; your files are not changed.`
  })

  function prefill(from: SetupInspection, started: SetupSession): void {
    mainBranch = from.branch ?? 'main'
    regression = from.suggested.regression
    format = from.suggested.format
    setupCommand = from.suggested.setup
    protectedText = from.suggested.protected.join('\n') || 'test/**'
    goalKind = started.canSetGoal ? 'goal' : 'discovery'
  }

  async function start(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (starting || !inspection || inspection.plan === 'refuse') return
    starting = true
    startError = null
    try {
      const answer = await api.post('/api/setup', { path: path.trim() }, SetupSessionResponseSchema)
      prefill(inspection, answer.session)
      session = answer.session
      nav.navigate(`/projects/new?setup=${encodeURIComponent(answer.session.id)}`, { replace: true })
    } catch (failure) {
      startError = errorWords(failure)
    } finally {
      starting = false
    }
  }

  function startOver(): void {
    session = null
    loadError = null
    errors = {}
    editing = {}
    nav.navigate('/projects/new', { replace: true })
  }

  function inputOf(step: SetupStep): unknown {
    switch (step) {
      case 'init':
        return { mainBranch: mainBranch.trim() }
      case 'goal':
        return goalKind === 'goal' ? { kind: 'goal', text: goalText } : { kind: 'discovery', brief }
      case 'configure':
        return {
          regression,
          format,
          setup: setupCommand,
          protected: pathList(protectedText),
          worker,
          reviewer: reviewer === 'none' ? null : reviewer,
        }
      case 'schedule':
        return { intervalSec: Number(interval) }
      default:
        return {}
    }
  }

  async function run(step: SetupStep): Promise<void> {
    if (session === null || waiting !== null) return
    waiting = { step, since: Date.now() }
    errors = { ...errors, [step]: undefined }
    try {
      const answer = await api.post(
        `/api/setup/${encodeURIComponent(session.id)}/${step}`,
        inputOf(step),
        SetupSessionResponseSchema,
      )
      session = answer.session
      if (runOf(answer.session, step)?.ok) editing = { ...editing, [step]: false }
    } catch (failure) {
      errors = { ...errors, [step]: errorWords(failure) }
    } finally {
      waiting = null
    }
    await tick()
    moveFocusAfter(step)
  }

  /**
   * Keyboard users keep their place: after a step that worked, focus goes to the next step's first field or
   * button (or to opening the project); after one that did not, to its result, so its reason is read first.
   */
  function moveFocusAfter(step: SetupStep): void {
    if (session === null) return
    const ok = runOf(session, step)?.ok === true
    const card = (name: string) => document.querySelector<HTMLElement>(`[data-testid="setup-step-${name}"]`)
    if (!ok) {
      card(step)?.querySelector<HTMLElement>(`[data-testid="setup-run-${step}"]`)?.focus()
      return
    }
    const next = session.steps[session.steps.indexOf(step) + 1]
    const target =
      next === undefined
        ? document.querySelector<HTMLElement>('[data-testid="setup-open"]')
        : card(next)?.querySelector<HTMLElement>('input:not([readonly]), textarea, button')
    target?.focus()
  }

  async function open(): Promise<void> {
    if (session === null) return
    opening = true
    try {
      const answer = await api.post(
        '/api/projects',
        { repo: session.path, mode: 'operate' },
        ProjectRecordResponseSchema,
      )
      toasts.show(`Added ${answer.project.name}.`)
      nav.navigate(projectHref(answer.project.id, 'now'))
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'conflict')
        nav.navigate(projectHref(session.projectId, 'now'))
      else toasts.show(`It could not be added: ${errorWords(failure)}`, { tone: 'bad' })
    } finally {
      opening = false
    }
  }

  const STATE_WORDS: Record<StepState, string> = {
    locked: 'After the steps above',
    ready: 'Ready',
    running: 'Running…',
    done: 'Done',
    failed: 'Needs attention',
  }

  function buttonWords(step: SetupStep): string {
    return step === 'goal' && goalKind === 'discovery' ? 'Start discovery' : SETUP_STEP_WORDS[step].button
  }

  function stateOf(current: SetupSession, step: SetupStep): StepState {
    return waiting?.step === step ? 'running' : stepState(current, step)
  }

  const formatOptions = REGRESSION_FORMATS.map((value) => ({ value, ...TEST_FORMAT_WORDS[value] }))
  const workerOptions = RUNNER_CHOICES.map((value) => ({ value, ...RUNNER_CHOICE_WORDS[value] }))
  const reviewerOptions: { value: RunnerChoice | 'none'; label: string; description?: string }[] = [
    { value: 'none', label: 'No independent review', description: 'Faster; finished work is marked unreviewed.' },
    ...workerOptions,
  ]
</script>

<div class="page" data-testid="new-project-page">
  <header class="head">
    <a class="back" href="/"><Icon name="projects" /> Projects</a>
    <h1>New project</h1>
    <p class="lead">
      Each step runs one Ratchet command on this machine and shows its result as it came. Nothing runs until you
      press the step's button.
    </p>
  </header>

  {#if loadError !== null}
    <Banner tone="bad" testid="setup-load-error">
      {loadError}
      {#snippet actions()}<button class="link" type="button" onclick={startOver}>Start again</button>{/snippet}
    </Banner>
  {/if}

  <section class="card folder" aria-labelledby="folder-title">
    <h2 id="folder-title"><span class="num" aria-hidden="true">1</span> The folder</h2>
    {#if session === null}
      <form onsubmit={start}>
        <TextField
          label="Where the project lives"
          bind:value={path}
          disabled={starting}
          mono
          placeholder="/home/you/projects/my-app"
          hint="An empty or new folder, or a git repository that is not a Ratchet project yet."
          autocomplete="off"
          spellcheck={false}
          testid="setup-path"
        />
        {#if found !== null}
          <p class="found" class:bad={inspection?.plan === 'refuse'} data-testid="setup-found" role="status">
            <Icon name={inspection?.plan === 'refuse' ? 'alert' : 'info'} />
            <span>{found}</span>
          </p>
        {:else if inspectError !== null}
          <p class="found bad" role="status"><Icon name="alert" /><span>{inspectError}</span></p>
        {/if}
        {#if startError !== null}<p class="error" role="alert">{startError}</p>{/if}
        <div class="actions">
          <Button
            type="submit"
            variant="primary"
            busy={starting}
            disabled={inspection === null || inspection.plan === 'refuse'}
            data-testid="setup-start">Use this folder</Button
          >
        </div>
      </form>
    {:else}
      <p class="chosen">
        <code data-testid="setup-folder">{session.path}</code>
        {#if session.runs.length === 0}<button class="link" type="button" onclick={startOver}>Choose another</button
          >{/if}
      </p>
    {/if}
  </section>

  {#if session !== null}
    {@const current = session}
    {#each current.steps as step, index (step)}
      {@const state = stateOf(current, step)}
      {@const latest = runOf(current, step)}
      {@const fieldsOpen = state === 'ready' || state === 'failed' || editing[step] === true}
      <section
        class="card step"
        data-state={state}
        data-testid="setup-step-{step}"
        aria-labelledby="step-{step}-title"
        aria-busy={state === 'running'}
      >
        <div class="step-head">
          <h2 id="step-{step}-title">
            <span class="num" aria-hidden="true"
              >{#if state === 'done'}<Icon name="check" />{:else}{index + 2}{/if}</span
            >
            {SETUP_STEP_WORDS[step].title}
          </h2>
          <span class="state" data-testid="setup-state-{step}">{STATE_WORDS[state]}</span>
        </div>
        {#if state !== 'locked'}
          <p class="does">{SETUP_STEP_WORDS[step].does}</p>
          {#if fieldsOpen && state !== 'running'}
            <form
              class="fields"
              onsubmit={(event) => {
                event.preventDefault()
                void run(step)
              }}
            >
              {@render fields(step, current)}
              {#if errors[step]}<p class="error" role="alert">{errors[step]}</p>{/if}
              <div class="actions">
                <Button type="submit" variant="primary" data-testid="setup-run-{step}-press"
                  >{latest && !latest.ok ? 'Run again' : buttonWords(step)}</Button
                >
                {#if editing[step]}<Button variant="quiet" onclick={() => (editing = { ...editing, [step]: false })}
                    >Cancel</Button
                  >{/if}
              </div>
            </form>
          {:else if state === 'running' && waiting !== null}
            <p class="running" role="status">
              <span class="spinner" aria-hidden="true"></span>
              Running for {formatDuration(clock.now - waiting.since, { seconds: true })}.{step === 'doctor'
                ? ' It runs the whole test suite once; that can take a few minutes.'
                : ''}
            </p>
          {/if}
          {#if latest && state !== 'running'}
            <SetupRunView run={latest} />
            {#if state === 'done' && !editing[step] && step !== 'repository'}
              <div class="actions">
                {#if NO_FIELDS.has(step)}
                  <Button variant="quiet" size="sm" onclick={() => run(step)} data-testid="setup-rerun-{step}"
                    >Run again</Button
                  >
                {:else}
                  <Button variant="quiet" size="sm" onclick={() => (editing = { ...editing, [step]: true })}
                    >Change and run again</Button
                  >
                {/if}
              </div>
            {/if}
          {/if}
        {/if}
      </section>
    {/each}

    <section class="card finish" aria-labelledby="finish-title" data-testid="setup-finish">
      <h2 id="finish-title"><span class="num" aria-hidden="true">{current.steps.length + 2}</span> Open the project</h2>
      {#if healthy(current)}
        <p>
          The project passed its health check.{runOf(current, 'schedule')?.ok
            ? ' The schedule is running, so Ratchet starts on the work by itself.'
            : ' Without the schedule nothing starts by itself; you can start it later from Settings.'}
        </p>
      {:else if canOpen(current)}
        <p>
          You can open it now, in operate mode; it will not start work until its health check passes.{runOf(
            current,
            'goal',
          )?.command.includes('discovery')
            ? ' Discovery waits for your answers and your approval of the specification before any work starts.'
            : ''}
        </p>
      {:else}
        <p class="dim">After Ratchet is set up in the folder.</p>
      {/if}
      <div class="actions">
        <Button
          variant={healthy(current) ? 'primary' : 'default'}
          disabled={!canOpen(current) || waiting !== null}
          busy={opening}
          onclick={open}
          data-testid="setup-open">Add it to my projects and open it</Button
        >
      </div>
    </section>
  {/if}
</div>

{#snippet fields(step: SetupStep, current: SetupSession)}
  {#if step === 'init'}
    <TextField
      label="Main branch"
      bind:value={mainBranch}
      mono
      readonly={current.plan === 'create'}
      hint="The branch Ratchet starts from and checks finished work against."
      testid="setup-main-branch"
    />
  {:else if step === 'goal'}
    {#if current.canSetGoal}
      <ChoiceGroup
        legend="How to start"
        bind:value={goalKind}
        options={[
          { value: 'goal', label: 'Write the goal', description: 'You know what to build. It is approved as you save it.' },
          {
            value: 'discovery',
            label: "Start discovery from a client's brief",
            description: 'Agents ask questions and draft a specification; nothing is built until you approve it.',
          },
        ]}
        testid="setup-goal-kind"
      />
    {:else}
      <p class="note">
        This Ratchet cannot set a goal from the interface, so the project starts with discovery from a brief.
      </p>
    {/if}
    {#if goalKind === 'goal'}
      <TextArea
        label="The goal"
        bind:value={goalText}
        limit={GOAL_LIMIT}
        limitWords="of {GOAL_LIMIT.toLocaleString('en-US')} characters every agent reads"
        rows={10}
        hint="What should exist when the work is done, how to tell it works, and what is out of scope."
        error={goalProblem}
        testid="setup-goal-text"
      />
    {:else}
      <TextArea label="The brief" bind:value={brief} rows={8} error={goalProblem} testid="setup-brief" />
    {/if}
  {:else if step === 'configure'}
    <TextField
      label="Command that runs the whole test suite"
      bind:value={regression}
      mono
      hint="Run from the top of a fresh copy of the project; it must pass on the main branch."
      testid="setup-regression"
    />
    <ChoiceGroup legend="What the command reports" bind:value={format} options={formatOptions} testid="setup-format" />
    <TextField
      label="Preparation command (optional)"
      bind:value={setupCommand}
      mono
      hint="Run once in each fresh copy before anything else, for example to install dependencies."
      testid="setup-prepare"
    />
    <TextArea
      label="Paths no agent may change"
      bind:value={protectedText}
      mono
      rows={4}
      hint="One per line: the tests, the test and build configuration, package manifests and lockfiles."
      testid="setup-protected"
    />
    <div class="pair">
      <ChoiceGroup legend="Who writes the code" bind:value={worker} options={workerOptions} testid="setup-worker" />
      <ChoiceGroup legend="Who reviews it" bind:value={reviewer} options={reviewerOptions} testid="setup-reviewer" />
    </div>
  {:else if step === 'schedule'}
    <ChoiceGroup
      legend="How often Ratchet looks for its next step"
      bind:value={interval}
      options={[
        { value: '60', label: 'Every minute' },
        { value: '300', label: 'Every 5 minutes' },
        { value: '900', label: 'Every 15 minutes' },
      ]}
      testid="setup-interval"
    />
  {/if}
{/snippet}

<style>
  .page {
    max-width: 52rem;
    margin: 0 auto;
    padding: var(--sp-6) var(--sp-4) var(--sp-8);
    display: grid;
    gap: var(--sp-4);
  }
  .head {
    display: grid;
    gap: var(--sp-2);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: fit-content;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-20);
  }
  .lead {
    margin: 0;
    color: var(--text-dim);
    max-width: 40rem;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--sp-4);
    display: grid;
    gap: var(--sp-3);
  }
  .step[data-state='locked'] {
    background: transparent;
    border-style: dashed;
  }
  .step[data-state='locked'] h2 {
    color: var(--text-dim);
  }
  .step[data-state='failed'] {
    border-color: var(--bad);
  }
  h2 {
    margin: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-16);
  }
  .num {
    flex: none;
    display: inline-grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    border: 1px solid var(--border-strong);
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  [data-state='done'] .num {
    border-color: var(--ok);
    color: var(--ok);
  }
  [data-state='ready'] .num,
  [data-state='running'] .num {
    border-color: var(--accent);
    color: var(--accent);
  }
  [data-state='failed'] .num {
    border-color: var(--bad);
    color: var(--bad);
  }
  .step-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .state {
    flex: none;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  [data-state='failed'] .state {
    color: var(--bad);
    font-weight: var(--fw-strong);
  }
  [data-state='done'] .state {
    color: var(--ok);
  }
  .does,
  .note,
  .finish p {
    margin: 0;
    color: var(--text-dim);
    max-width: 44rem;
  }
  .dim {
    color: var(--text-faint);
  }
  form,
  .fields {
    display: grid;
    gap: var(--sp-3);
  }
  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-3);
    align-items: start;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .found {
    margin: 0;
    display: flex;
    gap: var(--sp-2);
    align-items: flex-start;
    color: var(--text-dim);
  }
  .found.bad {
    color: var(--bad);
  }
  .found :global(svg) {
    flex: none;
    margin-top: 3px;
  }
  .error {
    margin: 0;
    color: var(--bad);
  }
  .chosen {
    margin: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-3);
  }
  .chosen code {
    font-family: var(--mono);
    overflow-wrap: anywhere;
  }
  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    cursor: pointer;
    text-decoration: underline;
  }
  .running {
    margin: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--text-dim);
  }
  .spinner {
    flex: none;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 2px solid var(--border-strong);
    border-top-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  @media (max-width: 699px) {
    .page {
      padding: var(--sp-4) var(--sp-3) var(--sp-6);
    }
    .card {
      padding: var(--sp-3);
    }
    .pair {
      grid-template-columns: 1fr;
    }
  }
</style>
