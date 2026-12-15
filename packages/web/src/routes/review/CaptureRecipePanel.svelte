<script module lang="ts">
  /**
   * What the user typed and whether the panel was open, per project, kept while the page is re-created
   * (pinning a version in the address re-creates the Review page): a draft is never lost to a navigation.
   */
  const drafts = new Map<string, { command: string; timeoutSec: number; collapsed: boolean }>()
</script>

<script lang="ts">
  import { type CaptureRun, type CaptureStatus, CaptureStatusSchema } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import { readForView, api, errorWords } from '../../lib/live/api.ts'
  import Button from '../../lib/ui/Button.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'

  /**
   * The project's capture recipe (PRODUCT REV-10; lane F, E8): a command run on a copy of each new version
   * of the finished work, whose files become previews of that version. It runs a command on this machine,
   * so it can be set only for a project in operate mode. `version` changes when the timeline does.
   */
  let { project, operate, version = '' }: { project: string; operate: boolean; version?: string } = $props()

  const EXAMPLE =
    'node build.mjs && node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home.png" && node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home-phone.png" --width 390'

  const draft = untrack(() => drafts.get(project))
  let status = $state.raw<CaptureStatus | null>(null)
  let problem = $state<string | null>(null)
  let command = $state(draft?.command ?? '')
  let timeoutSec = $state(draft?.timeoutSec ?? 120)
  let busy = $state(false)
  let collapsed = $state(draft?.collapsed ?? true)
  $effect(() => {
    drafts.set(project, { command, timeoutSec, collapsed })
  })
  const base = $derived(`/api/projects/${encodeURIComponent(project)}/captures`)

  function show(next: CaptureStatus): void {
    status = next
    command = next.recipe?.command ?? command
    timeoutSec = next.recipe?.timeoutSec ?? timeoutSec
  }

  $effect(() => {
    version
    return readForView(base, CaptureStatusSchema,answer=>{
        show(answer)
        problem = null
},message=>{problem=message})
  })

  async function act(call: () => Promise<CaptureStatus>): Promise<void> {
    busy = true
    try {
      show(await call())
      problem = null
    } catch (error) {
      problem = errorWords(error)
    } finally {
      busy = false
    }
  }
  const save = () =>
    act(() => api.put(`${base}/recipe`, { command, timeoutSec: Number(timeoutSec) }, CaptureStatusSchema))
  const remove = () => act(() => api.delete(`${base}/recipe`).then(() => api.get(base, CaptureStatusSchema)))
  const runNow = () => act(() => api.post(`${base}/run`, {}, CaptureStatusSchema))

  function runWords(run: CaptureRun): string {
    if (run.state === 'queued') return 'waiting to run'
    if (run.state === 'running') return 'running'
    if (run.state === 'done') return `made ${run.files.length} ${run.files.length === 1 ? 'file' : 'files'}`
    return `failed: ${run.message ?? 'no reason given'}`
  }
</script>

<Panel
  title="Capture recipe"
  subtitle={status?.recipe ? 'runs on each new version' : 'none'}
  collapsible
  bind:collapsed
  testid="capture-recipe"
>
  <p class="dim">
    A command run on a copy of each new version of the finished work, in this server's own folder, with a time
    limit. The files it writes to <code>$CAPTURE_OUT</code> become previews of that version. Nothing waits for it.
  </p>
  {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
  {#if !operate}
    <p class="dim" data-testid="capture-observe">
      A recipe runs a command on this machine, so it can be set only when the project is in operate mode.
    </p>
    {#if status?.recipe}<pre class="command">{status.recipe.command}</pre>{/if}
  {:else}
    <label class="field">
      <span>Command</span>
      <textarea bind:value={command} rows="3" placeholder={EXAMPLE} spellcheck="false" data-testid="capture-command"
      ></textarea>
    </label>
    <p class="hint">
      For screenshots: <code>node "$RATCHET_UI_SCREENSHOT" &lt;page or folder&gt; "$CAPTURE_OUT/name.png" [--width 390]</code>
      (local files only; nothing is fetched from the network).
    </p>
    <label class="field narrow">
      <span>Time limit (seconds)</span>
      <input type="number" min="5" max="900" bind:value={timeoutSec} data-testid="capture-timeout" />
    </label>
    <div class="actions">
      <Button variant="primary" onclick={save} disabled={busy || command.trim() === ''} data-testid="capture-save"
        >Save and run on the latest version</Button
      >
      {#if status?.recipe}
        <Button onclick={runNow} disabled={busy} data-testid="capture-run">Run again</Button>
        <Button variant="danger" onclick={remove} disabled={busy} data-testid="capture-remove">Remove</Button>
      {/if}
    </div>
  {/if}
  {#if status?.recipe}
    <p class="dim">Saved by {status.recipe.savedBy} <RelativeTime at={status.recipe.savedAt} />.</p>
  {/if}
  {#if status && status.runs.length > 0}
    <ul class="runs" data-testid="capture-runs">
      {#each status.runs.slice(0, 5) as run (run.commit)}
        <li data-state={run.state}>
          <span class="mono">{run.commit.slice(0, 8)}</span>
          {run.taskId ? `(${run.taskId})` : ''}: {runWords(run)}
          {#if run.endedAt}· <RelativeTime at={run.endedAt} />{/if}
          {#if run.state === 'failed' && run.output}
            <details><summary>What it printed</summary><pre class="output">{run.output}</pre></details>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Panel>

<style>
  .dim,
  .hint {
    color: var(--text-dim);
    font-size: var(--fs-13);
    margin: 0 0 var(--sp-2);
  }
  .problem {
    color: var(--warn);
    margin: 0 0 var(--sp-2);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin-bottom: var(--sp-2);
    font-size: var(--fs-13);
  }
  .field.narrow {
    max-width: 12rem;
  }
  textarea,
  input {
    font: inherit;
    font-family: var(--font-mono, monospace);
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--sp-2);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  .command,
  .output {
    white-space: pre-wrap;
    word-break: break-all;
    font-size: var(--fs-12);
    margin: 0;
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: var(--fs-13);
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .runs li[data-state='failed'] {
    color: var(--warn);
  }
  .mono {
    font-family: var(--font-mono, monospace);
  }
</style>
