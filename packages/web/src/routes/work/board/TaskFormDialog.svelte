<script lang="ts">
  import { type Command, parse, TaskResponseSchema } from '@ratchet-ui/shared'
  import { CommandRequestError, commandStatus, commands } from '../../../lib/live/commands.svelte.ts'
  import Button from '../../../lib/ui/Button.svelte'
  import Dialog from '../../../lib/ui/Dialog.svelte'
  import { admissionWords } from '../board.ts'
  import {
    addParams,
    editParams,
    type Field,
    type FormContext,
    fieldOfRefusal,
    lines,
    type TaskFields,
    validateTaskFields,
  } from '../task-form.ts'

  /**
   * Add a task (WRK-8) or edit a pending one (WRK-5). Validates like Ratchet before saving, saves through
   * exactly one command, and shows Ratchet's answer: a refusal beside the field it names, an admission in
   * words.
   */
  let {
    open = $bindable(false),
    project,
    mode,
    taskId = null,
    context,
  }: {
    open: boolean
    project: string
    mode: 'add' | 'edit'
    taskId?: string | null
    context: Omit<FormContext, 'mode' | 'self'>
  } = $props()

  const empty = (): TaskFields => ({
    title: '',
    goal: '',
    check: '',
    accept: [],
    scope: [],
    deps: [],
    requirements: [],
    element: '',
    priority: '',
  })
  let fields = $state<TaskFields>(empty())
  let original = $state.raw<TaskFields>(empty())
  let accept = $state('')
  let scope = $state('')
  let deps = $state('')
  let requirements = $state('')
  let loadError = $state<string | null>(null)
  /** Editing: the task is still being fetched. Its fields are not shown until it arrives, so nothing typed is lost. */
  let loading = $state(false)
  /** Which opening the answer belongs to: a late answer for an earlier opening is dropped. */
  let opening = 0
  let refusal = $state<{ field: Field | null; message: string } | null>(null)
  let commandId = $state<string | null>(null)
  let submitted = $state(false)

  const command = $derived(commandId === null ? undefined : commands.get(commandId))
  const current = $derived<TaskFields>({
    ...fields,
    accept: lines(accept),
    scope: lines(scope),
    deps: lines(deps),
    requirements: lines(requirements),
  })
  const problems = $derived(
    validateTaskFields(current, { ...context, mode, ...(taskId ? { self: taskId, original } : {}) }),
  )
  const hasErrors = $derived(Object.keys(problems.errors).length > 0)
  const params = $derived(mode === 'add' ? addParams(current) : taskId ? editParams(taskId, original, current) : null)
  const pending = $derived(command !== undefined && ['queued', 'waiting-lock', 'running'].includes(command.state))
  const admitted = $derived(
    command?.action === 'task.add' && command.result ? admissionWords(command.result.document) : [],
  )

  $effect(() => {
    if (!open) return
    commandId = null
    refusal = null
    submitted = false
    loadError = null
    const mine = ++opening
    if (mode === 'add' || !taskId) {
      loading = false
      fields = empty()
      original = empty()
      accept = scope = deps = requirements = ''
      return
    }
    loading = true
    void (async () => {
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(taskId)}`)
        const view = response.ok ? parse(TaskResponseSchema, await response.json()) : null
        if (mine !== opening) return
        if (!view) throw new Error(`the server answered ${response.status}`)
        const t = view.view.task
        const loaded: TaskFields = {
          title: t.title,
          goal: t.goal,
          check: t.check?.cmd ?? '',
          accept: [...t.acceptance],
          scope: [...t.scope],
          deps: [...t.deps],
          requirements: [...t.requirements],
          element: t.element ?? '',
          priority: String(t.priority),
        }
        original = loaded
        fields = { ...loaded }
        accept = loaded.accept.join('\n')
        scope = loaded.scope.join('\n')
        deps = loaded.deps.join('\n')
        requirements = loaded.requirements.join('\n')
      } catch (error) {
        if (mine !== opening) return
        loadError = `The task could not be loaded: ${error instanceof Error ? error.message : String(error)}`
      } finally {
        if (mine === opening) loading = false
      }
    })()
  })

  // Ratchet's answer: a refusal goes beside its field.
  $effect(() => {
    const c: Command | undefined = command
    if (!c || pending) return
    if (c.state === 'failed' || (c.result && c.result.outcome !== 'ok' && c.result.outcome !== 'no')) {
      refusal = {
        field: fieldOfRefusal(c.result?.message ?? null),
        message: c.result?.message ?? commandStatus(c).text,
      }
    }
  })

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    submitted = true
    refusal = null
    if (hasErrors || params === null) return
    try {
      const issued = await commands.issue(project, mode === 'add' ? 'task.add' : 'task.edit', params)
      commandId = issued.id
    } catch (error) {
      if (error instanceof CommandRequestError) {
        const paths = Array.isArray(error.details)
          ? error.details.filter((d): d is string => typeof d === 'string')
          : []
        refusal = { field: fieldOfRefusal(error.message, paths), message: error.message }
      } else refusal = { field: null, message: String(error) }
    }
  }

  const errorOf = (field: Field) =>
    (submitted ? problems.errors[field] : undefined) ?? (refusal?.field === field ? refusal.message : undefined)
</script>

<Dialog
  bind:open
  title={mode === 'add' ? 'Add a task' : `Edit ${taskId}`}
  description={mode === 'add'
    ? 'Ratchet only runs a task whose check fails today: the check proves the task is needed now and done later.'
    : 'The worker reads these changes on its next attempt.'}
  size="lg"
  testid={mode === 'add' ? 'task-form' : 'task-form-edit'}
>
  {#if loadError}
    <p class="error" role="alert">{loadError}</p>
  {:else if loading}
    <p class="status" role="status" data-testid="form-loading">Loading the task…</p>
  {:else}
    <form id="task-form" onsubmit={save} novalidate>
      <label>
        <span>Title</span>
        <input bind:value={fields.title} maxlength="200" aria-invalid={errorOf('title') ? 'true' : undefined} data-testid="field-title" />
        {#if errorOf('title')}<small class="error" data-testid="error-title">{errorOf('title')}</small>{/if}
      </label>
      <label>
        <span>Goal <em>What should the worker achieve?</em></span>
        <textarea bind:value={fields.goal} rows="4" data-testid="field-goal"></textarea>
        {#if errorOf('goal')}<small class="error" data-testid="error-goal">{errorOf('goal')}</small>{/if}
      </label>
      {#if mode === 'add'}
        <label>
          <span>Check <em>a command run in the project; it must fail now and pass once the task is done</em></span>
          <input bind:value={fields.check} class="mono" placeholder="node test/feature.check.mjs" data-testid="field-check" />
          {#if errorOf('check')}<small class="error" data-testid="error-check">{errorOf('check')}</small>{/if}
        </label>
      {/if}
      <label>
        <span>Acceptance criteria <em>One requirement per line</em></span>
        <textarea bind:value={accept} rows="3" data-testid="field-accept"></textarea>
        {#if errorOf('accept')}<small class="error" data-testid="error-accept">{errorOf('accept')}</small>{/if}
      </label>
      <details class="extra" open={mode==='add' || (submitted && !!(errorOf('scope') || errorOf('deps') || errorOf('priority') || errorOf('requirements')))}>
        <summary data-testid="task-extra">Files, dependencies and priority</summary>
      <div class="row">
        <label>
          <span>Files it may change <em>one pattern per line</em></span>
          <textarea bind:value={scope} rows="2" class="mono" placeholder="src/**" data-testid="field-scope"></textarea>
          {#if errorOf('scope')}<small class="error" data-testid="error-scope">{errorOf('scope')}</small>{/if}
        </label>
        <label>
          <span>Runs after <em>task ids, one per line</em></span>
          <textarea bind:value={deps} rows="2" class="mono" data-testid="field-deps"></textarea>
          {#if errorOf('deps')}<small class="error" data-testid="error-deps">{errorOf('deps')}</small>{/if}
        </label>
      </div>
      <div class="row">
        <label>
          <span>Serves requirements <em>ids, one per line</em></span>
          <textarea bind:value={requirements} rows="2" class="mono" data-testid="field-requirements"></textarea>
          {#if errorOf('requirements')}<small class="error">{errorOf('requirements')}</small>{:else if problems.warnings.requirements}<small class="warn">{problems.warnings.requirements}</small>{/if}
        </label>
        {#if mode === 'add'}
          <label>
            <span>Area <em>the product element it belongs to, if the plan has them</em></span>
            <input bind:value={fields.element} class="mono" list="task-form-elements" data-testid="field-element" />
            {#if context.elements && context.elements.size > 0}
              <datalist id="task-form-elements">
                {#each [...context.elements] as id (id)}<option value={id}></option>{/each}
              </datalist>
            {/if}
            {#if errorOf('element')}<small class="error">{errorOf('element')}</small>{:else if problems.warnings.element}<small class="warn">{problems.warnings.element}</small>{/if}
          </label>
        {/if}
        <label>
          <span>Priority <em>lower runs first; 100 is usual</em></span>
          <input bind:value={fields.priority} inputmode="numeric" class="mono" data-testid="field-priority" />
          {#if errorOf('priority')}<small class="error">{errorOf('priority')}</small>{/if}
        </label>
      </div>
      </details>
      {#if refusal && refusal.field === null}<p class="error" role="alert" data-testid="form-refusal">Ratchet refused: {refusal.message}</p>{/if}
      {#if command}
        <p class="status" role="status" data-testid="form-status">
          {commandStatus(command).text}
        </p>
      {/if}
      {#each admitted as line (line)}<p class="admission" data-testid="form-admission">{line}</p>{/each}
      {#if mode === 'edit' && submitted && params === null && !hasErrors}<p class="status">Nothing was changed.</p>{/if}
    </form>
  {/if}
  {#snippet footer()}
    <Button onclick={() => (open = false)}>{command && !pending ? 'Close' : 'Cancel'}</Button>
    {#if !command || (!pending && refusal)}
      <Button variant="primary" type="submit" form="task-form" busy={pending} disabled={loadError !== null || loading} data-testid="form-save">
        {mode === 'add' ? 'Add task' : 'Save changes'}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .extra { border-top: 1px solid var(--border); }
  .extra summary {
    color: var(--text-dim);
    font-weight: var(--fw-strong);
    cursor: pointer;
    padding: var(--sp-3) 0;
  }
  .extra .row + .row { margin-top: var(--sp-3); }

  form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
    min-width: 0;
  }
  label span {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  em {
    font-style: normal;
    font-weight: var(--fw);
    color: var(--text-dim);
  }
  input,
  textarea {
    font: inherit;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: 6px 8px;
  }
  input:focus-visible,
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  [aria-invalid='true'] {
    border-color: var(--bad);
  }
  .mono {
    font-family: var(--mono);
  }
  .row {
    display: flex;
    gap: var(--sp-3);
    flex-wrap: wrap;
  }
  .error {
    color: var(--bad);
  }
  .warn {
    color: var(--warn);
  }
  p {
    margin: 0;
  }
  .status {
    color: var(--text-dim);
  }
  .admission {
    color: var(--text);
  }
</style>
