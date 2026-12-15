<script lang="ts">
  import {
    foreignWhyWords,
    NOBODY_TOLD_WORDS,
    PLANNING_ONLY_WORDS,
    RATCHET_LINE_WORDS,
    RECORD_KIND_WORDS,
    REMEDY_BUTTON_LEAD,
    REMEDY_BUTTON_WHERE,
    REMEDY_BUTTON_WORDS,
    REMEDY_NOTE_WORDS,
    REMEDY_WORDS,
    type RemedyStep,
    type RunState,
    SET_ASIDE_LINK_WORDS,
    STANDING_ACTOR_WORDS,
    STANDING_CAUSE_WORDS,
    STANDING_PART_WORDS,
    STANDING_WORDS,
    type Standing,
    saidWords,
    stallWhyWords,
    type Telling,
    TOLD_WORDS,
  } from '@ratchet-ui/shared'
  import { planningOnly, recordHref, standingTone } from '../../lib/format/standing.ts'
  import { ratchetFunction, sharedRatchetLine, shellLine, stepLine } from '../../lib/standing/command.ts'
  import { copyCommand } from '../../lib/standing/copy-command.ts'
  import Duration from '../../lib/ui/Duration.svelte'
  import Icon from '../../lib/ui/Icon.svelte'
  import IconButton from '../../lib/ui/IconButton.svelte'
  import LocalTime from '../../lib/ui/LocalTime.svelte'
  import RelativeTime from '../../lib/ui/RelativeTime.svelte'
  import { pathOf } from '../../router.ts'

  /**
   * RS-2: the first thing on a project's Now page, the owner's test of the brief (section 1) in one card: is
   * the run moving; if not, since when and for how long, why (with the records behind it one tap away), what
   * ends it and who must act; and whether anybody is told. It shows commands to copy and never runs one.
   */
  let {
    projectId,
    run,
    buttons = [],
  }: {
    projectId: string
    run: RunState
    /** The remedy steps a button of the Supervisor panel offers now (`unhalt`, `resume`), linked to it. */
    buttons?: readonly RemedyStep['action'][]
  } = $props()

  const standing = $derived(run.standing ?? [])
  const first = $derived(standing[0] ?? null)
  const rest = $derived(standing.slice(1))
  const told = $derived(run.told ?? null)

  /**
   * The files and branches an outside change touched, named in the reason itself (S1). Other causes rest on
   * files too (the lock, PAUSE), which are records, not changes: they stay in "What it rests on".
   */
  function changed(item: Standing): string[] {
    if (item.cause.code !== 'outside-edit') return []
    return item.cause.records
      .filter((record) => record.kind === 'file' || record.kind === 'ref')
      .map((record) => record.id)
  }

  function sentence(text: string): string {
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
  }
</script>

{#snippet toldLine(told: Telling)}
  {#if told.configured}
    <span data-testid="standing-told">{TOLD_WORDS.set}; {#if told.last}{TOLD_WORDS.last}
        <RelativeTime at={told.last.at} />{:else}{TOLD_WORDS.none}{/if}.</span
    >
  {:else}
    <span class="nobody" data-testid="standing-told">{NOBODY_TOLD_WORDS}</span>
  {/if}
{/snippet}

{#snippet parts(item: Standing, full: boolean)}
  {@const files = changed(item)}
  {@const said = saidWords(item.said)}
  <div class="row" data-testid="standing-why">
    <span class="label">{STANDING_PART_WORDS.why}</span>
    <div class="text">
      <p>{sentence(STANDING_CAUSE_WORDS[item.cause.code])}</p>
      {#if item.cause.code === 'foreign' && foreignWhyWords(item.cause.records)}
        <p data-testid="standing-foreign-why">{foreignWhyWords(item.cause.records)}.</p>
      {/if}
      {#if item.kind === 'stalled' && stallWhyWords(item.cause.records)}
        <!-- Task ids as they are: an id is not capitalised. -->
        <p data-testid="standing-stall-why">{stallWhyWords(item.cause.records)}.</p>
      {/if}
      {#if files.length > 0}
        <p class="changed">
          {#each files.slice(0, 3) as file, i (file)}{#if i > 0}, {/if}<code>{file}</code>{/each}{#if files.length > 3}
            and {files.length - 3} more{/if}
        </p>
      {/if}
      {#if item.cause.code === 'foreign' && (run.foreign ?? []).some((work) => work.waits === true)}
        <!-- S7: work set aside is shown in Review, beside the finished work (lane E's #set-aside). Held in the
             suite instead (ruling 38's hold), it is set aside nowhere: its commit is in "What it rests on". -->
        <p class="changed"><a href={`${pathOf('p', projectId, 'review')}#set-aside`} data-testid="standing-set-aside"
            >{SET_ASIDE_LINK_WORDS}</a
          ></p>
      {/if}
      {#if said}<p class="said" data-testid="standing-said">
          {said}{#if item.said.lastAt}, last <RelativeTime at={item.said.lastAt} />{/if}.
        </p>{/if}
    </div>
  </div>
  <div class="row" data-testid="standing-remedy">
    <span class="label">{STANDING_PART_WORDS.ends}</span>
    <div class="text">
      {#if item.remedy.length === 0}
        <p>{sentence(REMEDY_WORDS.wait)}</p>
      {:else}
        {@const line = sharedRatchetLine(item.remedy)}
        {#if line !== null}
          <!-- One tap away, so the standing reads whole on a phone: each step then runs as shown, in that terminal. -->
          <details class="named">
            <summary>{RATCHET_LINE_WORDS}</summary>
            <span class="command">
              <code data-testid="remedy-ratchet">{ratchetFunction(line)}</code>
              <IconButton icon="copy" size="sm" label="Copy the line" onclick={() => copyCommand(ratchetFunction(line))} />
            </span>
          </details>
        {/if}
        <ol class="steps">
          {#each item.remedy as step, i (i)}
            <li data-testid="remedy-step" data-action={step.action}>
              {#if step.action === 'answer' && step.targets[0]}
                <a href={recordHref(projectId, { kind: 'question', id: step.targets[0], label: null, at: null })}
                  >{REMEDY_WORDS.answer}</a
                >
              {:else}
                <span>{REMEDY_WORDS[step.action]}</span>
              {/if}
              {#if step.command}
                <span class="command">
                  <code data-testid="remedy-command">{stepLine(step.command, line)}</code>
                  <!-- Shown in Ratchet's words; copied whole, with this project's own Ratchet line, so that a pasted
                       step acts on this project's Ratchet and repository whatever the terminal knows as ratchet. -->
                  <IconButton
                    icon="copy"
                    size="sm"
                    label="Copy the command"
                    onclick={() => copyCommand(shellLine(step.command ?? []))}
                  />
                </span>
              {/if}
              {#if step.note}<span class="note" data-testid="remedy-note">{REMEDY_NOTE_WORDS[step.note]}.</span>{/if}
              {#if buttons.includes(step.action) && REMEDY_BUTTON_WORDS[step.action]}
                <span class="button-way" data-testid="remedy-button"
                  >{REMEDY_BUTTON_LEAD} <a href="#run-controls">{REMEDY_BUTTON_WORDS[step.action]}</a> {REMEDY_BUTTON_WHERE}.</span
                >
              {/if}
            </li>
          {/each}
        </ol>
      {/if}
    </div>
  </div>
  {#if full && told}
    <div class="row" data-testid="standing-told-row">
      <span class="label">{STANDING_PART_WORDS.told}</span>
      <p class="text">{@render toldLine(told)}</p>
    </div>
  {/if}
  {#if item.cause.records.length > 0 || item.cause.detail}
    <details class="records" data-testid="standing-records">
      <summary>{STANDING_PART_WORDS.records} ({item.cause.records.length})</summary>
      <ul>
        {#each item.cause.records as record, i (i)}
          {@const href = recordHref(projectId, record)}
          <li data-testid="standing-record" data-kind={record.kind}>
            <span class="kind">{RECORD_KIND_WORDS[record.kind]}</span>
            {#if href}<a {href}>{record.kind === 'commit' ? record.id.slice(0, 12) : record.id}</a>{:else}<code
                >{record.id}</code
              >{/if}
            {#if record.label}<code class="technical">{record.label}</code>{/if}
            {#if record.at}<span class="at"><LocalTime at={record.at} /></span>{/if}
          </li>
        {/each}
      </ul>
      {#if item.cause.detail}
        <p class="detail">{STANDING_PART_WORDS.technical}: <code class="technical">{item.cause.detail}</code></p>
      {/if}
    </details>
  {/if}
{/snippet}

<section
  class="standing"
  id="standing"
  data-testid="standing"
  data-kind={first?.kind ?? 'moving'}
  data-tone={first ? standingTone(first.kind) : 'ok'}
  aria-labelledby="standing-word"
>
  {#if first === null}
    <div class="head moving">
      <h2 id="standing-word" class="word"><Icon name="check" size={16} />No run blockers</h2>
      {#if told}<p class="told-inline">{@render toldLine(told)}</p>{/if}
    </div>
  {:else}
    <div class="head">
      <h2 id="standing-word" class="word">{STANDING_WORDS[first.kind]}</h2>
      <p class="actor" data-who={first.actor.who} data-testid="standing-actor">
        <Icon name={first.actor.who === 'person' ? 'alert' : 'clock'} size={14} />{STANDING_ACTOR_WORDS[
          first.actor.who
        ]}{#if first.actor.who === 'ratchet' && first.actor.at}, <RelativeTime at={first.actor.at} />{/if}
      </p>
      {#if first.since}
        <p class="length" data-testid="standing-since">
          for <strong><Duration from={first.since} /></strong>, {STANDING_PART_WORDS.since.toLowerCase()}
          <LocalTime at={first.since} />
        </p>
      {/if}
      {#if planningOnly(first) && run.moving}<p class="planning-only">{PLANNING_ONLY_WORDS}</p>{/if}
    </div>
    <div class="parts">{@render parts(first, true)}</div>
    {#each rest as other, i (i)}
      <details class="also" data-testid="standing-also" data-kind={other.kind}>
        <summary>
          <span class="also-word">{STANDING_WORDS[other.kind]}</span>
          <span class="dim">· {STANDING_ACTOR_WORDS[other.actor.who]}</span>
        </summary>
        <div class="parts">{@render parts(other, false)}</div>
      </details>
    {/each}
  {/if}
</section>

<style>
  .standing {
    scroll-margin-top: calc(var(--topbar-h) + var(--sp-3));
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--tone, var(--border-strong));
    border-radius: var(--panel-radius);
  }
  .standing[data-kind='moving'] {
    border: 0;
    background: transparent;
  }
  .standing .moving { padding: 0; }
  .standing .moving .word, .standing .moving .told-inline { font-size: var(--fs-13); }
  .standing[data-tone='bad'] {
    --tone: var(--bad);
  }
  .standing[data-tone='warn'] {
    --tone: var(--warn);
  }
  .standing[data-tone='ok'] {
    --tone: var(--ok);
  }
  .standing[data-tone='mute'] {
    --tone: var(--text-faint);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
  }
  .head.moving {
    align-items: center;
  }
  .word {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    margin: 0;
    color: var(--tone);
    font-size: var(--fs-20);
    font-weight: var(--fw-strong);
  }
  .actor {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    font-weight: var(--fw-strong);
  }
  .actor[data-who='person'] {
    color: var(--warn);
  }
  .actor[data-who='ratchet'] {
    color: var(--text-dim);
  }
  .length,
  .planning-only {
    flex-basis: 100%;
    color: var(--text-dim);
    font-size: var(--fs-14);
  }
  .length strong {
    color: var(--text);
  }
  .told-inline {
    color: var(--text-dim);
    font-size: var(--fs-14);
  }
  .nobody {
    color: var(--warn);
  }
  .parts {
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--border);
  }
  .row {
    display: grid;
    grid-template-columns: 7.5rem minmax(0, 1fr);
    gap: var(--sp-3);
    align-items: baseline;
    padding: var(--sp-2) var(--sp-4);
  }
  .row + .row {
    border-top: 1px solid var(--border);
  }
  .label {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    margin: 0;
    font-size: var(--fs-14);
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .changed,
  .said {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  code {
    font-size: var(--fs-12);
    overflow-wrap: anywhere;
  }
  .steps {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    padding-left: 1.25rem;
  }
  .button-way {
    display: block;
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .command {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin-top: 2px;
  }
  .command code {
    min-width: 0;
    padding: 2px var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg);
    overflow-wrap: anywhere;
  }
  .named summary,
  .note {
    margin: 0;
    color: var(--text-dim);
    font-size: var(--fs-12);
  }
  .named summary {
    cursor: pointer;
  }
  .note {
    display: block;
  }
  .records,
  .also {
    border-top: 1px solid var(--border);
  }
  summary {
    padding: var(--sp-2) var(--sp-4);
    color: var(--accent);
    font-size: var(--fs-13);
    cursor: pointer;
  }
  .records ul {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin: 0;
    padding: 0 var(--sp-4) var(--sp-2);
    list-style: none;
    font-size: var(--fs-13);
  }
  .records li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px var(--sp-2);
    min-width: 0;
  }
  .kind,
  .at,
  .dim {
    color: var(--text-dim);
  }
  .technical {
    color: var(--text-faint);
  }
  .detail {
    padding: 0 var(--sp-4) var(--sp-2);
    color: var(--text-dim);
    font-size: var(--fs-13);
    overflow-wrap: anywhere;
  }
  .also summary {
    color: var(--text);
  }
  .also-word {
    font-weight: var(--fw-strong);
  }
  @media (max-width: 699px) {
    .head,
    .row,
    summary {
      padding-left: var(--sp-3);
      padding-right: var(--sp-3);
    }
    /* On a phone the label sits above its text, which keeps the whole width (a command reads in two lines). */
    .row {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
      padding-block: 6px;
    }
    .head { padding-block: var(--sp-2); }
  }
</style>
