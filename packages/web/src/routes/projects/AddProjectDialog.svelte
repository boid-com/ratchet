<script lang="ts">
  import {
    type AddProjectRequest,
    type Candidate,
    CandidatesResponseSchema,
    type ProjectMode,
    ProjectRecordResponseSchema,
  } from '@ratchet-ui/shared'
  import { api, errorWords } from '../../lib/live/api.ts'
  import Button from '../../lib/ui/Button.svelte'
  import ChoiceGroup from '../../lib/ui/ChoiceGroup.svelte'
  import Dialog from '../../lib/ui/Dialog.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import TextField from '../../lib/ui/TextField.svelte'
  import { toasts } from '../../lib/ui/toast.svelte.ts'

  /**
   * Add a project by path, or pick one the server found on this machine (PRJ-2); observe-only unless chosen,
   * and always on a server started with `--observe-only` (no mode is offered there).
   */
  let {
    open = $bindable(false),
    observeOnly = false,
    onadded,
  }: { open: boolean; observeOnly?: boolean; onadded?: ((id: string) => void) | undefined } = $props()

  let candidates = $state<Candidate[] | null>(null)
  let candidatesError = $state<string | null>(null)
  let repo = $state('')
  let stateDir = $state('')
  let mode = $state<ProjectMode>('observe')
  let busy = $state(false)
  let error = $state<string | null>(null)

  /** `POST /api/projects` answers `{ project }` (protocol.ts `ProjectRecordResponseSchema`). */
  const AddedSchema = ProjectRecordResponseSchema

  const HOW_WORDS: Record<Candidate['found'][number]['how'], string> = {
    'timer-unit': 'a Ratchet schedule',
    'work-root': 'a Ratchet work folder',
    search: 'a search of this machine',
  }

  $effect(() => {
    if (!open) return
    candidates = null
    candidatesError = null
    error = null
    const controller = new AbortController()
    api
      .get('/api/projects/candidates', CandidatesResponseSchema, controller.signal)
      .then((answer) => {
        candidates = answer.candidates
      })
      .catch((failure: unknown) => {
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        candidatesError = errorWords(failure)
      })
    return () => controller.abort()
  })

  function pick(candidate: Candidate): void {
    repo = candidate.repo
    stateDir = candidate.stateDir === `${candidate.repo}/.ratchet` ? '' : candidate.stateDir
    error = null
  }

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (repo.trim() === '') {
      error = 'Give the path of the repository.'
      return
    }
    busy = true
    error = null
    const body: AddProjectRequest = { repo: repo.trim(), mode }
    if (stateDir.trim() !== '') body.stateDir = stateDir.trim()
    try {
      const answer = await api.post('/api/projects', body, AddedSchema)
      const added = answer.project
      toasts.show(`Added ${added.name}${mode === 'observe' ? ', observe-only' : ''}.`)
      open = false
      repo = ''
      stateDir = ''
      mode = 'observe'
      onadded?.(added.id)
    } catch (failure) {
      error = errorWords(failure)
    } finally {
      busy = false
    }
  }
</script>

<Dialog bind:open title="Add a project" description="A git repository whose work Ratchet supervises." size="lg" testid="add-project">
  <form id="add-project-form" onsubmit={add} class="form">
    <section aria-labelledby="found-h">
      <h3 id="found-h">Found on this machine</h3>
      {#if candidatesError}
        <p class="dim">The server could not look for projects: {candidatesError}</p>
      {:else if candidates === null}
        <Skeleton lines={2} label="Looking for projects" />
      {:else if candidates.length === 0}
        <p class="dim">No Ratchet project was found in the usual places. Give its path below.</p>
      {:else}
        <ul class="candidates" data-testid="candidates">
          {#each candidates as candidate (candidate.id)}
            <li>
              <button
                type="button"
                class="candidate"
                class:selected={repo === candidate.repo}
                disabled={candidate.registered}
                onclick={() => pick(candidate)}
                data-testid={`candidate-${candidate.id}`}
              >
                <span class="path">{candidate.repo}</span>
                <span class="how">
                  {candidate.registered ? 'Already in the list. ' : ''}Found through {candidate.found
                    .map((f) => `${HOW_WORDS[f.how]} (${f.evidence})`)
                    .join(', ')}.
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <TextField
      label="Repository path"
      bind:value={repo}
      mono
      placeholder="/home/you/projects/my-game"
      autocomplete="off"
      spellcheck={false}
      testid="add-project-repo"
      error={error}
    />
    <TextField
      label="State folder (optional)"
      bind:value={stateDir}
      mono
      hint="Only when Ratchet keeps its records somewhere other than .ratchet inside the repository."
      autocomplete="off"
      spellcheck={false}
    />
    {#if observeOnly}
      <p class="dim" data-testid="add-project-observe-only">
        It is added observe-only: this server only watches its projects.
      </p>
    {:else}
      <ChoiceGroup
        legend="What this interface may do"
        bind:value={mode}
        testid="add-project-mode"
        options={[
          {
            value: 'observe',
            label: 'Observe only',
            description: 'It reads the project and runs no Ratchet command. Safe for a run someone else operates.',
          },
          {
            value: 'operate',
            label: 'Operate',
            description: 'It can answer questions, pause, stop and change settings, always through Ratchet commands.',
          },
        ]}
      />
    {/if}
  </form>
  {#snippet footer()}
    <Button variant="quiet" onclick={() => (open = false)}>Cancel</Button>
    <Button variant="primary" type="submit" form="add-project-form" {busy} data-testid="add-project-submit">Add project</Button>
  {/snippet}
</Dialog>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  h3 {
    margin-bottom: var(--sp-2);
    font-size: var(--fs-13);
  }
  .dim {
    color: var(--text-dim);
  }
  .candidates {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .candidate {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .candidate:hover:not(:disabled),
  .candidate.selected {
    border-color: var(--accent);
  }
  .candidate:disabled {
    cursor: default;
    opacity: 0.6;
  }
  .path {
    font-family: var(--mono);
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .how {
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
</style>
