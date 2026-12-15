<script lang="ts">
  import { type LastLook, LastLookSchema } from '@ratchet-ui/shared'
  import { aboutCost } from '../../lib/format/time.ts'
  import { api } from '../../lib/live/api.ts'
  import Button from '../../lib/ui/Button.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import Panel from '../../lib/ui/Panel.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../router.ts'
  import { eventful, sinceLines } from './since-model.ts'

  /**
   * "Since you last looked" (PRODUCT REV-9; lane F): on return, what happened since this user last looked,
   * counted by the server from the journal. Asked again every time the page becomes visible, so a tab left
   * open overnight shows the night when it is looked at.
   *
   * The look is recorded when the owner says so: "Got it" (F-FU2; the owner, 19 Nov: the summary he came for
   * vanished when he left the Now page or switched tabs). Leaving the page, hiding the tab, reloading or
   * closing it records nothing: the summary waits, and grows, until it is acknowledged. A first visit, or a
   * return when nothing happened, records the look at once: there is nothing to miss. Shown only for the
   * present.
   *
   * What is recorded is the end of the summary the user was shown, not the moment of the click: whatever
   * happened after the panel was read still counts at the next return.
   *
   * A look means the owner looked: an automated browser (a reviewer's script, a journey, a test;
   * `navigator.webdriver`) records none, unless the test opts in by setting `window.__ratchetUiRecordLooks`
   * before the page loads (orchestrator ruling, 19 Nov 04:55).
   */
  let { projectId }: { projectId: string } = $props()

  let look = $state.raw<LastLook | null>(null)
  let dismissed = $state(false)
  const url = $derived(`/api/projects/${encodeURIComponent(projectId)}/summary/last-look`)
  const lines = $derived(look?.summary ? sinceLines(look.summary) : [])
  const shown = $derived(!dismissed && look?.summary != null && eventful(look.summary))
  const spend = $derived(look?.summary?.spend ?? null)

  /** Whether this browser's looks count (see above). */
  function records(): boolean {
    if (!navigator.webdriver) return true
    return (window as { __ratchetUiRecordLooks?: unknown }).__ratchetUiRecordLooks === true
  }

  /** Record that the user looked, up to `at` (the end of what they were shown), else now. */
  function looked(at?: string): void {
    if (!records()) return
    void fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
      body: JSON.stringify(at === undefined ? {} : { at }),
      credentials: 'same-origin',
    }).catch(() => {})
  }

  $effect(() => {
    let controller = new AbortController()
    const load = () => {
      controller.abort()
      controller = new AbortController()
      api
        .get(url, LastLookSchema, controller.signal)
        .then((answer) => {
          look = answer
          dismissed = false
          // A first visit, or nothing happened since: the look is up to date (to the end of that summary).
          if (answer.at === null || answer.summary === null) looked()
          else if (!eventful(answer.summary)) looked(answer.summary.to)
        })
        .catch(() => {
          // No history on this server (or it failed): there is simply nothing to say.
        })
    }
    const visibility = () => {
      if (document.visibilityState === 'visible') load()
    }
    load()
    document.addEventListener('visibilitychange', visibility)
    return () => {
      controller.abort()
      document.removeEventListener('visibilitychange', visibility)
    }
  })

  function gotIt(): void {
    dismissed = true
    looked(look?.summary?.to)
  }
</script>

{#if shown && look?.at}
  <Panel title="Since you last looked" testid="since-last-look">
    {#snippet actions()}<Button size="sm" onclick={gotIt} data-testid="since-got-it">Got it</Button>{/snippet}
    <p class="when">You last looked <RelativeTime at={look.at} />. This stays until you say Got it.</p>
    <ul class="lines">
      {#each lines as line (line.kind)}
        <li data-testid={`since-${line.kind}`}>
          <p class="words">{line.words}</p>
          <ul class="items">
            {#each line.items as item (item.key)}
              <li>
                {#if item.taskId}<a href={pathOf('p', projectId, 'tasks', item.taskId)}>{item.text}</a>{:else}{item.text}{/if}
                <span class="at"
                  ><LocalTime at={item.at} />{#if item.until !== undefined}{' to '}{#if item.until === null}now{:else}<LocalTime
                        at={item.until}
                      />{/if}{/if}</span
                >
              </li>
            {/each}
            {#if line.more > 0}<li class="more">and {line.more} more</li>{/if}
          </ul>
        </li>
      {/each}
      <!-- Calls of scripted or local agents cost nothing: never shown as cloud spend (F-FU2 item 4). -->
      {#if spend && spend.calls > 0 && spend.pricing.priced !== 'none'}
        <li data-testid="since-spend">
          <p class="words">
            {spend.calls} cloud-model {spend.calls === 1 ? 'call' : 'calls'}, {aboutCost(spend.usd)}{spend.complete ? '' : ' (at least)'}{spend.pricing.priced === 'mixed' ? ', by Ratchet’s estimate, which also prices calls of agents that cost nothing' : ''}
          </p>
        </li>
      {/if}
    </ul>
  </Panel>
{/if}

<style>
  .when {
    color: var(--text-dim);
    font-size: var(--fs-13);
    margin: 0 0 var(--sp-2);
  }
  .lines {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .words {
    margin: 0;
    font-weight: var(--fw-strong);
  }
  .items {
    margin: var(--sp-1) 0 0;
    padding-left: var(--sp-4);
    color: var(--text-dim);
    font-size: var(--fs-13);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .items a {
    color: var(--text);
  }
  /* Each time keeps to one line; a stretch's range may break at "to" on a narrow screen. */
  .at {
    font-variant-numeric: tabular-nums;
  }
  .at::before {
    content: '· ';
  }
  .more {
    list-style: none;
    margin-left: calc(-1 * var(--sp-4));
    padding-left: var(--sp-4);
  }
</style>
