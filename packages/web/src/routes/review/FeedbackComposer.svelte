<script lang="ts">
  import {
    FEEDBACK_MAX_CHARS,
    type Feedback,
    type FeedbackAnchor,
    type FeedbackRoute,
    routeCommand,
  } from '@ratchet-ui/shared'
  import { commandStatus, commands } from '../../lib/live/commands.svelte.ts'
  import Button from '../../lib/ui/Button.svelte'
  import type { Catalogue } from '../work/catalogue.svelte.ts'
  import type { FeedbackStore } from './feedback.svelte.ts'
  import { anchorLabel, routeChoices, routeWords, sameRoute } from './feedback-words.ts'

  /**
   * A comment that becomes a feedback item (REV-5, REV-6): written, saved with the route the interface
   * proposes, and sent where the person chooses, through the command queue. The choice and its consequence
   * are shown before anything is sent; a choice this project's Ratchet cannot carry is shown disabled with why.
   */
  let {
    store,
    anchor,
    previewLabel,
    discovery = null,
    catalogue,
    onsent,
  }: {
    store: FeedbackStore
    anchor: FeedbackAnchor
    previewLabel?: string
    discovery?: { element: string; presentation: string } | null
    catalogue: Catalogue | null
    onsent?: (item: Feedback) => void
  } = $props()

  let text = $state('')
  let item = $state.raw<Feedback | null>(null)
  let choice = $state.raw<FeedbackRoute | null>(null)
  let busy = $state(false)
  let error = $state<string | null>(null)

  const choices = $derived(item ? routeChoices(item, discovery) : [])
  const command = $derived(item?.commandId ? commands.get(item.commandId) : undefined)
  const status = $derived(command ? commandStatus(command) : null)
  const about = $derived(anchorLabel(anchor, previewLabel))

  const specOf = (route: FeedbackRoute) => catalogue?.spec(routeCommand(route, '').action)

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (text.trim() === '' || busy) return
    busy = true
    error = null
    try {
      item = await store.create(anchor, text.trim())
      choice = item.proposedRoute
    } catch (e) {
      error = `Not saved: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      busy = false
    }
  }

  async function send(): Promise<void> {
    if (!item || !choice || busy) return
    busy = true
    error = null
    try {
      item = await store.route(item, choice)
      onsent?.(item)
    } catch (e) {
      error = `Not sent: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      busy = false
    }
  }
</script>

<div class="composer" data-testid="feedback-composer">
  {#if item === null}
    <form onsubmit={save}>
      <label>
        <span>Your feedback on {about}</span>
        <textarea
          bind:value={text}
          rows="3"
          maxlength={FEEDBACK_MAX_CHARS}
          placeholder="What should change, and why"
          data-testid="feedback-text"
        ></textarea>
      </label>
      <div class="row">
        <small class="dim">{text.length} / {FEEDBACK_MAX_CHARS}</small>
        <Button size="sm" type="submit" busy={busy} disabled={text.trim() === ''} data-testid="feedback-save">Save and choose recipient</Button>
      </div>
    </form>
  {:else if item.commandId === null}
    <fieldset>
      <legend>Who should receive this feedback?</legend>
      {#each choices as route, i (JSON.stringify(route))}
        {@const words = routeWords(route)}
        {@const spec = specOf(route)}
        {@const unavailable = spec?.available !== true}
        <label class="choice" class:warn={route.kind === 'discovery-change'}>
          <input
            type="radio"
            name="route-{item.id}"
            checked={choice !== null && sameRoute(choice, route)}
            disabled={unavailable}
            onchange={() => (choice = route)}
            data-testid="feedback-route"
            data-route={route.kind}
          />
          <span>
            <strong>{words.label}</strong>{#if i === 0}<em class="dim proposed">(proposed)</em>{/if}
            <small>{words.detail}{#if unavailable} {spec?.unavailableReason === 'observe-only' ? 'This project is observed only.' : 'This project’s Ratchet cannot do this.'}{/if}</small>
          </span>
        </label>
      {/each}
      <details class="message">
        <summary>What Ratchet receives</summary>
        <pre data-testid="feedback-message">{item.message}</pre>
      </details>
      <div class="row">
        <small class="dim">Saved as a draft. Send when ready.</small>
        <Button
          size="sm"
          variant={choice?.kind === 'discovery-change' ? 'danger' : 'primary'}
          busy={busy}
          disabled={choice === null || specOf(choice)?.available !== true}
          onclick={send}
          data-testid="feedback-send">Send</Button
        >
      </div>
    </fieldset>
  {:else}
    <p class="sent" role="status" data-testid="feedback-sent">
      {routeWords(item.route ?? item.proposedRoute).label}: {status?.text ?? 'sent'}
    </p>
  {/if}
  {#if error}<p class="error" role="alert" data-testid="feedback-error">{error}</p>{/if}
</div>

<style>
  .composer {
    display: grid;
    gap: var(--sp-2);
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  form,
  fieldset {
    display: grid;
    gap: var(--sp-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  legend {
    font-weight: var(--fw-strong);
    margin-bottom: var(--sp-1);
  }
  label > span {
    display: block;
    font-weight: var(--fw-strong);
    margin-bottom: var(--sp-1);
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    font: inherit;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .choice {
    display: flex;
    gap: var(--sp-2);
    align-items: flex-start;
    padding: var(--sp-2);
    border-radius: var(--radius);
  }
  .choice span {
    font-weight: normal;
    margin: 0;
  }
  .choice small {
    display: block;
    color: var(--text-dim);
  }
  .choice.warn {
    border: 1px dashed var(--warn);
  }
  .error {
    color: var(--bad);
    margin: 0;
  }
  .sent {
    margin: 0;
  }
  .dim {
    color: var(--text-dim);
  }
  .proposed {
    margin-left: var(--sp-2);
  }
  .message summary {
    cursor: pointer;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .message pre {
    margin: var(--sp-1) 0 0;
    padding: var(--sp-2);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: var(--fs-12);
    background: var(--surface-2);
    border-radius: var(--radius);
  }
</style>
