<script lang="ts">
  import {
    type ActionSpec,
    DIRECTIVE_KINDS,
    DIRECTIVE_WORDS,
    type DirectiveKind,
    type SteerSnapshot,
  } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import AddLesson from './AddLesson.svelte'
  import CompareDialog from './CompareDialog.svelte'
  import DirectiveEditor from './DirectiveEditor.svelte'
  import PastDirective from './PastDirective.svelte'
  import { drafts, type SteerData } from './steer.svelte.ts'
  import VersionHistory from './VersionHistory.svelte'

  /**
   * The Directives tab (UX §5.7): a switch between the standing decisions and the lessons, the editor of
   * the one chosen beside its versions, and the comparison of any two texts.
   */
  let {
    projectId,
    data,
    snapshot,
    paths,
    which,
    onwhich,
    specs,
    addLesson,
    at,
  }: {
    projectId: string
    data: SteerData
    snapshot: SteerSnapshot
    paths: { repo: string; stateDir: string }
    which: DirectiveKind
    onwhich: (kind: DirectiveKind) => void
    specs: Record<DirectiveKind, ActionSpec | undefined>
    /** The catalogue's `lessons.add`: one lesson appended without rewriting the file. */
    addLesson: ActionSpec | undefined
    /** History mode: the moment being looked at (the directive as it read then, read only). */
    at: string | null
  } = $props()

  const current = $derived(snapshot[which])
  const load = $derived(data.versions.get(which) ?? { status: 'loading' as const })
  const versions = $derived(load.status === 'ready' ? load.value.versions : [])

  $effect(() => {
    const kind = which
    if (!data.versions.has(kind)) untrack(() => void data.loadVersions(kind))
  })

  let comparing = $state(false)
  let from = $state('current')
  let to = $state('current')
  let draft = $state<string | null>(null)

  function compare(
    a: string,
    b: string,
    withDraft: string | null = drafts.get(`${projectId}:${which}`)?.draft ?? null,
  ): void {
    draft = withDraft
    from = a
    to = b
    comparing = true
  }

  function compareLatest(): void {
    const kept = drafts.get(`${projectId}:${which}`)?.draft ?? null
    const previous = versions[1]
    if (kept !== null) compare('current', 'draft', kept)
    else if (previous !== undefined) compare(`v:${previous.n}`, 'current')
    else compare('current', 'current')
  }

  const groupId = $props.id()
  function onkeydown(event: KeyboardEvent): void {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const next = which === 'decisions' ? 'lessons' : 'decisions'
    onwhich(next)
    document.getElementById(`${groupId}-${next}`)?.focus()
  }
</script>

<div class="directives" data-testid="directives-tab">
  <div class="switch" role="radiogroup" aria-label="Directive" tabindex="-1" {onkeydown}>
    {#each DIRECTIVE_KINDS as kind (kind)}
      <button
        id="{groupId}-{kind}"
        type="button"
        role="radio"
        aria-checked={which === kind}
        tabindex={which === kind ? 0 : -1}
        onclick={() => onwhich(kind)}
        data-testid="switch-{kind}"
      >
        <span class="name">{DIRECTIVE_WORDS[kind]}</span>

      </button>
    {/each}
  </div>

  <div class="grid">
    <div class="main">
    {#if at !== null}
      <PastDirective {data} kind={which} {at} />
    {:else}
    {#key which}
      <DirectiveEditor
        {projectId}
        kind={which}
        {current}
        {paths}
        spellings={snapshot.spellings}
        spec={specs[which]}
        latest={versions[0] ?? null}
        onsaved={() => void data.load()}
        oncompare={(text) => compare('current', 'draft', text)}
      />
    {/key}
    {#if which === 'lessons' && addLesson?.available}
      <AddLesson {projectId} spec={addLesson} {paths} spellings={snapshot.spellings} onadded={() => void data.load()} />
    {/if}
    {/if}
    </div>
    <aside class="side">
      <VersionHistory
        {load}
        oncompare={(a, b) => compare(a, b)}
        oncompareany={compareLatest}
        onretry={() => void data.loadVersions(which)}
      />
    </aside>
  </div>
</div>

{#if comparing}
  <CompareDialog bind:open={comparing} {data} kind={which} {versions} current={current.text} {draft} bind:from bind:to />
{/if}

<style>
  .directives {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .switch {
    display: inline-flex;
    align-self: flex-start;
    max-width: 100%;
    padding: 2px;
    gap: 2px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .switch button {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0;
    padding: var(--sp-2) var(--sp-3);
    font: inherit;
    color: var(--text-dim);
    background: transparent;
    border: 0;
    border-radius: calc(var(--radius) - 2px);
    cursor: pointer;
    min-width: 0;
  }
  .switch button[aria-checked='true'] {
    color: var(--run);
    background: var(--run-bg);
  }
  .switch button:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .name {
    font-weight: var(--fw-strong);
    font-size: var(--fs-13);
  }
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(240px, 1fr);
    gap: var(--sp-4);
    align-items: start;
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    min-width: 0;
  }
  .side {
    min-width: 0;
  }
  @media (max-width: 1099px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
