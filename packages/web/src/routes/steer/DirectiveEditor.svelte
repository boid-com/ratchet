<script lang="ts">
  import {
    type ActionSpec,
    DIRECTIVE_WORDS,
    type DirectiveKind,
    type DirectiveState,
    type DirectiveVersion,
    directiveProblems,
    LESSONS_IN_BRIEFS,
    lineAndColumn,
    storedDirectiveText,
    VERSION_SOURCE_WORDS,
  } from '@ratchet-ui/shared'
  import { untrack } from 'svelte'
  import CommandButton from '../../lib/live/CommandButton.svelte'
  import Banner from '../../lib/ui/Banner.svelte'
  import Button from '../../lib/ui/Button.svelte'
  import { showRange } from '../../lib/ui/focus.ts'
  import Meter from '../../lib/ui/Meter.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { drafts } from './steer.svelte.ts'
  import { authorWords, DIRECTIVE_PURPOSE, EMPTY_WORDS, sizeWords } from './words.ts'

  /**
   * One directive's editor (UX §5.7; DIR-1, DIR-3): the text, its size against what briefs include, the
   * problems that stop saving (each pointing at its place), and Save as one catalogue command. While nobody
   * edits, the text follows Ratchet live; when someone else saves during an edit, the editor says so and
   * asks which text to keep before it lets the user replace theirs.
   */
  let {
    projectId,
    kind,
    current,
    paths,
    spellings,
    spec,
    latest,
    onsaved,
    oncompare,
  }: {
    projectId: string
    kind: DirectiveKind
    /** The directive as Ratchet holds it now. */
    current: DirectiveState
    paths: { repo: string; stateDir: string }
    spellings: { repo: string[]; stateDir: string[] }
    /** The catalogue's `decisions.set` / `lessons.set`; absent or unavailable: read only. */
    spec: ActionSpec | undefined
    /** The newest stored version (who changed it last, and when). */
    latest: DirectiveVersion | null
    onsaved: () => void
    /** Compare the draft with a stored version. */
    oncompare: (draft: string) => void
  } = $props()

  const key = $derived(`${projectId}:${kind}`)
  const kept = untrack(() => drafts.get(key))
  let draft = $state(kept?.draft ?? untrack(() => current.text))
  let base = $state(kept?.base ?? untrack(() => current.text))
  /** The file's revision `base` was read at: Save sends it, so the queue refuses it if the file changed since. */
  let baseRevision = $state(kept?.baseRevision ?? untrack(() => current.revision))
  let textarea = $state<HTMLTextAreaElement | null>(null)
  let section = $state<HTMLElement | null>(null)

  const same = (a: string, b: string) => storedDirectiveText(a) === storedDirectiveText(b)
  const dirty = $derived(!same(draft, base))
  /** Someone saved another text while this one was being edited. */
  const conflict = $derived(dirty && !same(current.text, base) && !same(current.text, draft))
  const editable = $derived(spec?.available === true)
  // An empty text is a problem only as an edit (it would drop every ruling): Ratchet's own empty file is a
  // project with no decisions yet. A text Ratchet holds that names a forbidden path is shown untouched too.
  const chars = $derived(storedDirectiveText(draft).length)
  const baseChars = $derived(storedDirectiveText(base).length)
  const problems = $derived([
    ...directiveProblems(kind, draft, paths, current.limit, spellings).filter(
      (problem) => dirty || problem.code !== 'empty',
    ),
    // DIR-1: refuse to save lessons longer than briefs include. Ratchet keeps up to 20,000 (its `lessons add`
    // may pass the window), so an edit that shortens an over-long text is always allowed.
    ...(kind === 'lessons' && dirty && chars > LESSONS_IN_BRIEFS && chars > baseChars
      ? [
          {
            code: 'past-briefs' as const,
            message:
              baseChars > LESSONS_IN_BRIEFS
                ? `Briefs include only the first ${LESSONS_IN_BRIEFS.toLocaleString('en')} characters; this edit makes the lessons longer (${chars.toLocaleString('en')}, now ${baseChars.toLocaleString('en')}). Keep it at ${baseChars.toLocaleString('en')} or shorter.`
                : `Briefs include only the first ${LESSONS_IN_BRIEFS.toLocaleString('en')} characters; this text has ${chars.toLocaleString('en')}. Shorten it by ${(chars - LESSONS_IN_BRIEFS).toLocaleString('en')}: nothing past the cut reaches a worker.`,
            span: null,
          },
        ]
      : []),
  ])
  const canSave = $derived(editable && dirty && !conflict && problems.length === 0)
  const action = $derived(kind === 'decisions' ? 'decisions.set' : 'lessons.set')
  /** Where briefs cut the lessons (they include the first 2,000 characters), when the text is longer. */
  const cut = $derived.by(() => {
    if (kind !== 'lessons' || chars <= LESSONS_IN_BRIEFS) return null
    const stored = storedDirectiveText(draft)
    const tail = stored
      .slice(Math.max(0, LESSONS_IN_BRIEFS - 40), LESSONS_IN_BRIEFS)
      .replace(/\s+/g, ' ')
      .trimStart()
    return { line: lineAndColumn(stored, LESSONS_IN_BRIEFS).line, tail }
  })

  // Follow Ratchet's text while nothing is being edited; adopt it when it equals the draft (our own save).
  $effect(() => {
    const server = current.text
    const revision = current.revision
    untrack(() => {
      if (!dirty || same(server, draft)) {
        if (!dirty) draft = server
        base = server
        baseRevision = revision
      }
    })
  })

  // Keep an unsaved edit across a visit to another page.
  $effect(() => {
    if (dirty) drafts.set(key, { draft, base, baseRevision })
    else drafts.delete(key)
  })

  function discard(): void {
    draft = current.text
    base = current.text
    baseRevision = current.revision
  }

  /** Keep my text: the next save replaces what the other operator saved. */
  function keepMine(): void {
    base = current.text
    baseRevision = current.revision
  }

  function onkeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      if (canSave) section?.querySelector<HTMLButtonElement>(`[data-testid="save-${kind}-press"]`)?.click()
    }
  }

  const problemsId = $derived(`${kind}-problems`)
</script>

<section class="editor" bind:this={section} data-testid="directive-{kind}" aria-labelledby="{kind}-title">
  <header>
    <div class="title">
      <h2 id="{kind}-title">{DIRECTIVE_WORDS[kind]}</h2>
      <p class="purpose">{DIRECTIVE_PURPOSE[kind]}</p>
    </div>
    <div class="size" data-testid="size-{kind}">
      <Meter
        value={chars}
        max={kind === 'decisions' ? current.limit : LESSONS_IN_BRIEFS}
        warnAt={0.9}
        label="Size against what briefs include"
        text={sizeWords(kind, chars, current.limit)}
      />
    </div>
  </header>

  <p class="version" data-testid="version-line-{kind}">
    {#if latest === null}
      No version stored yet.
    {:else}
      Version {latest.n} · {VERSION_SOURCE_WORDS[latest.source]}{latest.source === 'first-seen'
        ? ''
        : ` by ${authorWords(latest.author)}`}{latest.questionId ? ` (question ${latest.questionId})` : ''} ·
      <RelativeTime at={latest.at} />
    {/if}
    {#if dirty}<span class="edited" data-testid="edited-{kind}">· edited, not saved</span>{/if}
  </p>

  {#if conflict}
    <Banner tone="warn" testid="conflict-{kind}">
      {DIRECTIVE_WORDS[kind]} changed while you were editing{latest?.author
        ? `: ${authorWords(latest.author)} saved version ${latest.n}`
        : ''}. Saving now would replace their text.
      {#snippet actions()}
        <Button size="sm" onclick={() => oncompare(draft)} data-testid="conflict-compare-{kind}">Compare</Button>
        <Button size="sm" onclick={keepMine} data-testid="conflict-keep-{kind}">Keep my text</Button>
        <Button size="sm" variant="quiet" onclick={discard} data-testid="conflict-theirs-{kind}">Take theirs</Button>
      {/snippet}
    </Banner>
  {/if}

  <label class="sr-only" for="{kind}-text">{DIRECTIVE_WORDS[kind]}</label>
  <textarea
    id="{kind}-text"
    bind:this={textarea}
    bind:value={draft}
    readonly={!editable}
    spellcheck="true"
    rows="11"
    placeholder={EMPTY_WORDS[kind]}
    aria-describedby={problems.length > 0 ? problemsId : undefined}
    aria-invalid={problems.length > 0}
    {onkeydown}
    data-testid="text-{kind}"
  ></textarea>

  {#if cut !== null}
    <p class="cut" data-testid="cut-{kind}">
      Briefs stop at line {cut.line}, after “…{cut.tail}”. Put what every worker must read above it.
    </p>
  {/if}
  {#if problems.length > 0}
    <ul class="problems" id={problemsId} data-testid="problems-{kind}">
      {#each problems as problem, i (i)}
        <li data-code={problem.code}>
          <span>{problem.message}</span>
          {#if problem.span !== null && editable}
            {@const span = problem.span}
            <Button size="sm" variant="quiet" onclick={() => showRange(textarea,span)}>Show</Button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <footer>
    {#if editable && spec !== undefined}
      <span class="hint" data-testid="hint-{kind}">
        {!dirty
          ? 'Edit the text to save a new version.'
          : conflict
            ? 'Choose which text to keep before saving.'
            : problems.length > 0
              ? 'Resolve the problems above to save.'
              : 'Ctrl S saves.'}
      </span>
      <span class="buttons">
        {#if dirty}<Button variant="quiet" onclick={discard} data-testid="discard-{kind}">Discard changes</Button>{/if}
        <CommandButton
          {projectId}
          {action}
          params={{ text: draft }}
          seen={{ [`directives:${kind}`]: baseRevision }}
          {spec}
          label="Save"
          variant="primary"
          disabled={!canSave}
          onresult={(command) => {
            if (command.state === 'done') onsaved()
          }}
          testid="save-{kind}"
        />
      </span>
    {:else}
      <span class="hint" data-testid="read-only-{kind}">
        {spec === undefined
          ? 'Reading what this project allows…'
          : 'This project is observed only: change it with Ratchet’s own commands.'}
      </span>
    {/if}
  </footer>
</section>

<style>
  .editor {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    min-width: 0;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .title {
    min-width: 0;
    flex: 1 1 320px;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  .purpose {
    margin: var(--sp-1) 0 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .size {
    flex: 0 1 300px;
    display: flex;
    min-width: 200px;
  }
  .size :global(.meter) {
    flex: 1;
  }
  .version {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .edited {
    color: var(--warn);
  }
  textarea {
    width: 100%;
    min-height: 240px;
    resize: vertical;
    box-sizing: border-box;
    padding: var(--sp-3);
    font: inherit;
    font-family: var(--mono);
    font-size: var(--fs-13);
    line-height: 1.5;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
  }
  textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  textarea[readonly] {
    color: var(--text-dim);
  }
  textarea[aria-invalid='true'] {
    border-color: var(--bad);
  }
  .cut {
    margin: 0;
    color: var(--warn);
    font-size: var(--fs-13);
  }
  .problems {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .problems li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    color: var(--bad);
    background: var(--bad-bg);
    border-radius: var(--radius);
    font-size: var(--fs-13);
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .hint {
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .buttons {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  @media (max-width: 699px) {
    .editor {
      padding: var(--sp-3);
    }
    .size {
      flex-basis: 100%;
    }
  }
</style>
