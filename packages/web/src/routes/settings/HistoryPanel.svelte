<script lang="ts">
  import { type HistoryRetention, HistoryRetentionSchema } from '@ratchet-ui/shared'
  import { ApiError, api, errorWords } from '../../lib/live/api.ts'
  import Button from '../../lib/ui/Button.svelte'
  import ConfirmDialog from '../../lib/ui/ConfirmDialog.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { sizeWords } from './format.ts'

  /**
   * How long this server keeps history (lane F's retention, F-FU2 item 3): one setting for every project,
   * `GET`/`PUT /api/history/retention`. Shown with where this project's history now starts and about how much
   * it keeps. A change that forgets history at once (fewer days than now) asks first: it cannot be undone.
   */
  let { projectId }: { projectId: string } = $props()

  const PATH = '/api/history/retention'
  const MAX_DAYS = 3650
  const RANGE_WORDS = 'Keep history for 1 to 3650 days, or keep everything.'

  type Load =
    | { status: 'loading' }
    | { status: 'none' }
    | { status: 'error'; problem: string }
    | { status: 'ready'; value: HistoryRetention }
  let load = $state<Load>({ status: 'loading' })
  let everything = $state(false)
  let days = $state('')
  let saving = $state(false)
  let confirming = $state(false)
  let problem = $state<string | null>(null)

  function show(value: HistoryRetention): void {
    load = { status: 'ready', value }
    everything = value.keepDays === null
    days = String(value.keepDays ?? value.defaultDays)
  }

  $effect(() => {
    const controller = new AbortController()
    api
      .get(PATH, HistoryRetentionSchema, controller.signal)
      .then(show)
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        load =
          error instanceof ApiError && error.status === 404
            ? { status: 'none' }
            : { status: 'error', problem: errorWords(error) }
      })
    return () => controller.abort()
  })

  const current = $derived(load.status === 'ready' ? load.value : null)
  const typed = $derived(/^\d+$/.test(days.trim()) ? Number(days.trim()) : Number.NaN)
  const valid = $derived(everything || (Number.isInteger(typed) && typed >= 1 && typed <= MAX_DAYS))
  const wanted = $derived(everything ? null : typed)
  const changed = $derived(current !== null && valid && wanted !== current.keepDays)
  /** Fewer days than now (or a limit where everything was kept) forgets history at once. */
  const forgets = $derived(
    changed && wanted !== null && current !== null && (current.keepDays === null || wanted < current.keepDays),
  )
  const project = $derived(current?.projects.find((entry) => entry.projectId === projectId) ?? null)

  function save(): void {
    problem = null
    if (forgets) confirming = true
    else void put()
  }

  async function put(): Promise<void> {
    confirming = false
    saving = true
    try {
      show(await api.put(PATH, { keepDays: wanted }, HistoryRetentionSchema))
    } catch (error) {
      problem = `Not saved: ${errorWords(error)}`
    } finally {
      saving = false
    }
  }
</script>

<Panel
  title="History"
  subtitle="How long this server remembers its projects, for looking back. One setting for every project."
  testid="history-retention"
>
  {#if load.status === 'loading'}
    <p class="dim">Reading…</p>
  {:else if load.status === 'none'}
    <p class="dim" data-testid="retention-none">This server keeps no history: it runs without its database.</p>
  {:else if load.status === 'error'}
    <p class="dim">How long history is kept could not be read: {load.problem}</p>
  {:else if current !== null}
    <fieldset class="choice">
      <legend class="sr-only">How long to keep history</legend>
      <label class="option">
        <input type="radio" name="retention" checked={!everything} onchange={() => (everything = false)} data-testid="retention-days-choice" />
        Keep history for
        <input
          class="days"
          type="text"
          inputmode="numeric"
          aria-label="Days of history to keep"
          aria-invalid={!valid}
          bind:value={days}
          disabled={everything}
          onfocus={() => (everything = false)}
          data-testid="retention-days"
        />
        days
      </label>
      <label class="option">
        <input type="radio" name="retention" checked={everything} onchange={() => (everything = true)} data-testid="retention-everything" />
        Keep everything
      </label>
    </fieldset>
    {#if !valid}<p class="bad" role="alert" data-testid="retention-invalid">{RANGE_WORDS}</p>{/if}
    <p class="dim" data-testid="retention-meaning">
      {#if current.keepDays === null}
        Everything is kept, so the history grows for as long as this server watches.
      {:else}
        History older than {current.keepDays} {current.keepDays === 1 ? 'day' : 'days'} is let go: those moments can no
        longer be looked back to. A “Since you last looked” summary is never cut short.
      {/if}
      The default is {current.defaultDays} days.
    </p>
    <p class="dim" data-testid="retention-project">
      {#if project === null || project.startsAt === null}
        This project has no history here yet.
      {:else}
        This project’s history starts <LocalTime at={project.startsAt} /> and takes about {sizeWords(project.bytes)}.
      {/if}
      {#if current.prunedAt !== null}Older history was last let go <RelativeTime at={current.prunedAt} />.{/if}
    </p>
    <div class="actions">
      <Button size="sm" variant="primary" onclick={save} disabled={!changed || saving} busy={saving} data-testid="retention-save">
        Save
      </Button>
      {#if problem !== null}<span class="bad" role="alert" data-testid="retention-problem">{problem}</span>{/if}
    </div>
    <ConfirmDialog
      bind:open={confirming}
      title="Let go of older history"
      consequence="History older than {wanted} days is forgotten now, for every project: those moments can no longer be looked back to, and this cannot be undone. What a “Since you last looked” summary needs is kept."
      confirmLabel="Keep {wanted} days"
      danger
      onconfirm={() => void put()}
      testid="retention-confirm"
    />
  {/if}
</Panel>

<style>
  .choice {
    margin: 0;
    padding: 0;
    border: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2) var(--sp-4);
    font-size: var(--fs-14);
  }
  .option {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .days {
    width: 5em;
    padding: var(--sp-1) var(--sp-2);
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  .days[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .days:disabled {
    color: var(--text-faint);
  }
  .dim,
  .bad {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-13);
  }
  .dim {
    color: var(--text-dim);
  }
  .bad {
    color: var(--bad);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    margin-top: var(--sp-3);
  }
</style>
