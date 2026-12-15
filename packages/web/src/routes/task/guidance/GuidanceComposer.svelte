<script lang="ts">
  import {
    type AttemptSummary,
    GUIDANCE_MAX_CHARS,
    type Guidance,
    type GuidanceSpan,
    lineAndColumn,
  } from '@ratchet-ui/shared'
  import { errorWords } from '../../../lib/live/api.ts'
  import Button from '../../../lib/ui/Button.svelte'
  import { sendShortcut, showRange } from '../../../lib/ui/focus.ts'
  import { destination, type GuidanceSender } from './guidance.svelte.ts'

  /**
   * The guidance composer (GDN-1, GDN-2): says before sending where the message goes — the running worker's
   * next step, or the next try's brief — and shows what Ratchet would refuse, and what to look at again, at
   * its place in the text. The check runs on the server while the user types (nothing is stored); Send is one
   * `task.tell` command through lane D's guidance service.
   */
  let {
    data,
    attempts = [],
    where: fixedWhere,
    label = 'Guide the worker',
    sendLabel = 'Send guidance',
    placeholder = 'Say what to try or avoid, in plain words.',
    id = 'guidance',
  }: {
    data: GuidanceSender
    /** A task's tries: where a message goes depends on them (GDN-1). */
    attempts?: readonly AttemptSummary[]
    /** What sending does, for a target that has no tries (the planner, the manager). */
    where?: string
    label?: string
    sendLabel?: string
    placeholder?: string
    /** Prefix of the element ids, so two composers can share a page. */
    id?: string
  } = $props()

  let text = $state('')
  let checked = $state<{ text: string; result: Guidance } | null>(null)
  let checkProblem = $state<string | null>(null)
  let sending = $state(false)
  let sendProblem = $state<string | null>(null)
  let textarea = $state<HTMLTextAreaElement | null>(null)

  /** The check of the text as it is now (an older answer does not count for a newer text). */
  const current = $derived(checked !== null && checked.text === text ? checked.result : null)
  const live = $derived(checked?.result.live ?? null)
  const where = $derived(
    fixedWhere === undefined ? destination(attempts, live) : { kind: 'brief' as const, text: fixedWhere },
  )
  /** A worker that reads the message while it works weighs it against its task (CORE-3 follow-up). */
  const midTry = $derived(fixedWhere === undefined && where.kind === 'step')
  const length = $derived(text.trim().length)
  // Nothing typed yet is not a problem to show ("It is empty."): Send simply waits for a text.
  const lint = $derived(length > 0 ? current?.lint : undefined)
  const refused = $derived(lint?.refused ?? [])
  const warnings = $derived(lint?.warnings ?? [])
  const spans = $derived([...(lint?.spans ?? [])].sort((a, b) => a.start - b.start))
  /** Reasons the server gave without a place in the text. */
  const unplaced = $derived([...refused, ...warnings].filter((reason) => !spans.some((span) => span.reason === reason)))
  const canSend = $derived(
    !sending && length > 0 && length <= GUIDANCE_MAX_CHARS && current !== null && refused.length === 0,
  )

  /** How often, and how long apart, a running try that cannot read messages yet is asked about again. */
  const RECHECKS = 15
  const RECHECK_MS = 2000

  // Check what sending would do: once at the start (where a message goes), then shortly after each edit. A
  // worker that has just started is reachable only once the server sees it working, so while a try runs and
  // the answer is "not now", ask again a few times.
  $effect(() => {
    const draft = text
    const running = attempts.some((attempt) => attempt.running)
    let rechecks = 0
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const ask = () => {
      data
        .check(draft)
        .then((result) => {
          if (stopped) return
          checked = { text: draft, result }
          checkProblem = null
          if (running && result.live === false && rechecks < RECHECKS) {
            rechecks += 1
            timer = setTimeout(ask, RECHECK_MS)
          }
        })
        .catch((error: unknown) => {
          if (!stopped) checkProblem = errorWords(error)
        })
    }
    timer = setTimeout(ask, draft === '' ? 0 : 350)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  })

  async function send(): Promise<void> {
    if (!canSend) return
    sending = true
    sendProblem = null
    try {
      await data.send(text)
      text = ''
    } catch (error) {
      sendProblem = errorWords(error)
    } finally {
      sending = false
    }
  }

  const place = (span: GuidanceSpan) => {
    const { line, column } = lineAndColumn(text, span.start)
    return `Line ${line}, column ${column}`
  }
</script>

<form class="composer" onsubmit={(event) => { event.preventDefault(); void send() }} data-testid="guidance-composer">
  <label for="{id}-text">{label}</label>
  <p class="where" data-kind={where.kind} data-testid="guidance-where">
    {fixedWhere !== undefined ? where.text : checked === null ? 'Finding out where a message would go…' : where.text}
    {#if fixedWhere === undefined}{' '}The task goal stays the same.{/if}
  </p>
  <textarea
    id="{id}-text"
    bind:this={textarea}
    bind:value={text}
    rows="3"
    maxlength={GUIDANCE_MAX_CHARS}
    {placeholder}
    aria-invalid={refused.length > 0}
    aria-describedby={midTry ? `${id}-hint ${id}-checks` : `${id}-checks`}
    onkeydown={(event)=>sendShortcut(event,send)}
    data-testid="guidance-text"
  ></textarea>
  {#if midTry}
    <p class="hint" id="{id}-hint" data-testid="guidance-hint">
      The worker weighs a message against its task: say how it fits.
    </p>
  {/if}
  <div id="{id}-checks" aria-live="polite">
    {#if spans.length + unplaced.length > 0}
      <ul class="checks" data-testid="guidance-checks">
        {#each spans as span, i (i)}
          <li data-level={span.level}>
            <span>{place(span)}: {span.reason}</span>
            <Button size="sm" variant="quiet" onclick={() => showRange(textarea,span)}>Show</Button>
          </li>
        {/each}
        {#each unplaced as reason, i (i)}
          <li data-level={refused.includes(reason) ? 'refused' : 'warning'}><span>{reason}</span></li>
        {/each}
      </ul>
    {/if}
    {#if checkProblem !== null}<p class="problem">The text could not be checked: {checkProblem}</p>{/if}
    {#if sendProblem !== null}<p class="problem" role="alert">Not sent: {sendProblem}</p>{/if}
  </div>
  <div class="foot">
    <span class="count" class:over={length > GUIDANCE_MAX_CHARS}>
      {length.toLocaleString('en')} of {GUIDANCE_MAX_CHARS.toLocaleString('en')} characters · Ctrl Enter sends
    </span>
    <Button type="submit" variant="primary" busy={sending} disabled={!canSend} data-testid="guidance-send">
      {sendLabel}
    </Button>
  </div>
</form>

<style>
  .composer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  label {
    font-weight: var(--fw-strong);
  }
  .where {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .where[data-kind='step'] {
    color: var(--run);
  }
  textarea {
    scroll-margin-top: min(40dvh, 360px);
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: var(--sp-2) var(--sp-3);
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  textarea[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .hint {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .checks {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .checks li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-3);
    border-radius: var(--radius);
    font-size: var(--fs-13);
  }
  .checks li[data-level='refused'] {
    color: var(--bad);
    background: var(--bad-bg);
  }
  .checks li[data-level='warning'] {
    color: var(--warn);
    background: var(--warn-bg);
  }
  .problem {
    margin: 0;
    color: var(--bad);
    font-size: var(--fs-13);
  }
  .foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .count {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .count.over {
    color: var(--bad);
  }
</style>
