<script lang="ts">
  import {
    ELEMENT_STATE_WORDS,
    type ElementState,
    OUTCOME_WORDS,
    type Outcome,
    type TaskHeld,
    type WorkEdge,
    type WorkNode,
  } from '@ratchet-ui/shared'
  import HeldNote from '../../../lib/standing/HeldNote.svelte'
  import RelativeTime from '../../../lib/ui/RelativeTime.svelte'
  import StatePill from '../../../lib/ui/StatePill.svelte'
  import { projectHref } from '../../../router.ts'
  import FeedbackPanel from '../../review/FeedbackPanel.svelte'
  import TaskPreviews from '../../review/TaskPreviews.svelte'
  import type { Catalogue } from '../catalogue.svelte.ts'
  import { stateLook, taskGuided } from '../states.ts'

  /** What the detail panel shows for a selected map node (WRK-1): its summary and links to its story. */
  let {
    node,
    nodes,
    edges,
    project,
    catalogue = null,
    held = null,
  }: {
    node: WorkNode
    nodes: ReadonlyMap<string, WorkNode>
    edges: readonly WorkEdge[]
    project: string
    catalogue?: Catalogue | null
    /** RS-4: why this task is held and what ends it (S5, S6), from the live tasks. */
    held?: TaskHeld | null
  } = $props()

  const taskHref = (taskId: string, tryN?: number) =>
    projectHref(project, `tasks/${encodeURIComponent(taskId)}${tryN === undefined ? '' : `?try=${tryN}`}`)
  const commitHref = (sha: string) => projectHref(project, `review/${sha}`)
  const outcomeWords = (code: string | null) =>
    code === null ? 'running now' : (OUTCOME_WORDS[code as Outcome] ?? `ended: ${code}`)

  const linked = (kind: WorkEdge['kind'], direction: 'in' | 'out') =>
    edges
      .filter((e) => e.kind === kind && (direction === 'in' ? e.to === node.id : e.from === node.id))
      .map((e) => nodes.get(direction === 'in' ? e.from : e.to))
      .filter((n): n is WorkNode => n !== undefined)
  const taskIdOf = (n: WorkNode) => (n.kind === 'task' ? n.taskId : n.id)
  const guided = $derived(node.kind === 'task' ? taskGuided(node) : null)
</script>

<div class="summary" data-testid="node-summary">
  {#if node.kind === 'task'}
    {@const look = stateLook(node.status)}
    <p><StatePill tone={look.tone} label={look.label} /> <span class="dim">{look.words}</span></p>
    <h3>{node.title}</h3>
    {#if held}<HeldNote {held} {project} />{/if}
    <dl>
      <dt>Task</dt>
      <dd class="mono">{node.taskId}</dd>
      <dt>Tries</dt>
      <dd>
        {node.tries}{#if node.runningTry !== null} (try {node.runningTry} is running now){/if}
        {#if guided}<br /><span class="guided" data-testid="summary-guided">{guided.words}</span>{/if}
        {#if node.lastOutcome}<br /><span class="dim">Last finished try: {outcomeWords(node.lastOutcome)}</span>{/if}
      </dd>
      <dt>Serves</dt>
      <dd>
        {#if node.requirementIds.length > 0}{node.requirementIds.join(', ')}{:else}No requirement (shown under Not mapped){/if}
        {#if node.unresolvedLinks.length > 0}<br /><span class="dim">Links that name no requirement: {node.unresolvedLinks.join(', ')}</span>{/if}
      </dd>
      {#if linked('depends-on', 'in').length > 0}
        <dt>Runs after</dt>
        <dd>{#each linked('depends-on', 'in') as dep, i (dep.id)}{i > 0 ? ', ' : ''}<a href={taskHref(taskIdOf(dep))}>{taskIdOf(dep)}</a>{/each}</dd>
      {/if}
      {#if linked('depends-on', 'out').length > 0}
        <dt>Needed by</dt>
        <dd>{#each linked('depends-on', 'out') as dep, i (dep.id)}{i > 0 ? ', ' : ''}<a href={taskHref(taskIdOf(dep))}>{taskIdOf(dep)}</a>{/each}</dd>
      {/if}
      {#if linked('replaced-by', 'out').length > 0}
        <dt>Replaced by</dt>
        <dd>{#each linked('replaced-by', 'out') as by (by.id)}<a href={taskHref(taskIdOf(by))}>{taskIdOf(by)}</a>{/each}</dd>
      {/if}
      {#if node.acceptedCommit}
        <dt>Finished work</dt>
        <dd><a class="mono" href={commitHref(node.acceptedCommit)}>{node.acceptedCommit.slice(0, 12)}</a></dd>
      {/if}
      {#if node.updatedAt}
        <dt>Last change</dt>
        <dd><RelativeTime at={node.updatedAt} /></dd>
      {/if}
    </dl>
    <p><a class="open" href={taskHref(node.taskId)} data-testid="open-task">Open task {node.taskId}</a></p>
    <TaskPreviews {project} taskId={node.taskId} />
  {:else if node.kind === 'requirement'}
    <h3>{node.label} <span class="dim mono">{node.requirementId}</span></h3>
    <p class="dim">From the approved plan ({node.disposition}):</p>
    <blockquote>{node.source || 'No source text was recorded.'}</blockquote>
    <dl>
      <dt>Tasks</dt>
      <dd>{node.finished} done, {node.open} open</dd>
      <dt>Acceptance</dt>
      <dd>{node.acceptanceCount} {node.acceptanceCount === 1 ? 'statement' : 'statements'}</dd>
    </dl>
    {#if node.finished + node.open === 0}
      <p class="dim">No task serves this requirement yet: nothing for it has started.</p>
    {/if}
    <FeedbackPanel {project} anchor={{ kind: 'requirement', requirementId: node.requirementId }} {catalogue} />
  {:else if node.kind === 'not-mapped'}
    <h3>Not mapped</h3>
    <p>
      {node.count}
      {node.count === 1 ? 'task names' : 'tasks name'} no requirement of the approved plan ({node.finished} done,
      {node.open} open). Ratchet still runs them; they are listed here so nothing is hidden.
    </p>
  {:else if node.kind === 'element'}
    <h3>{node.title}</h3>
    <p class="dim">
      A part of the product reviewed on its own{#if node.reviewState}: {ELEMENT_STATE_WORDS[node.reviewState as ElementState] ?? node.reviewState}{/if}.
    </p>
  {:else if node.kind === 'try'}
    <h3>Try {node.n} of {node.taskId}</h3>
    <dl>
      <dt>Result</dt>
      <dd>{node.running ? 'running now' : outcomeWords(node.outcome)}</dd>
      {#if node.steered}<dt>Guidance</dt><dd data-testid="summary-guided">The operator guided this try.</dd>{/if}
      {#if node.runner}<dt>Agent</dt><dd>{node.runner}</dd>{/if}
      {#if node.startedAt}<dt>Started</dt><dd><RelativeTime at={node.startedAt} /></dd>{/if}
      {#if node.endedAt}<dt>Ended</dt><dd><RelativeTime at={node.endedAt} /></dd>{/if}
    </dl>
    <p><a class="open" href={taskHref(node.taskId, node.n)}>Open try {node.n}</a></p>
    <TaskPreviews {project} taskId={node.taskId} attempt={node.n} />
  {:else if node.kind === 'commit'}
    <h3 class="mono">{node.sha.slice(0, 12)}</h3>
    <dl>
      <dt>Work of</dt>
      <dd><a href={taskHref(node.taskId, node.attempt ?? undefined)}>{node.taskId}{node.attempt ? `, try ${node.attempt}` : ''}</a></dd>
      {#if node.acceptedAt}<dt>Accepted</dt><dd><RelativeTime at={node.acceptedAt} /></dd>{/if}
      {#if node.receipt}<dt>Receipt</dt><dd class="mono">{node.receipt}</dd>{/if}
      {#if node.takenOut}
        <dt>Taken back out</dt>
        <dd>
          by the full-suite run{node.takenOut.batch !== null ? ` ${node.takenOut.batch}` : ''}{#if node.takenOut.at}, <RelativeTime at={node.takenOut.at} />{/if}
        </dd>
      {/if}
    </dl>
    <p><a class="open" href={commitHref(node.sha)}>Review this version</a></p>
  {/if}
</div>

<style>
  .summary {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    font-size: var(--fs-14);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-16);
    font-weight: var(--fw-strong);
  }
  p {
    margin: 0;
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--text-dim);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  blockquote {
    margin: 0;
    padding-left: var(--sp-3);
    border-left: 3px solid var(--border-strong);
    color: var(--text);
  }
  .dim {
    color: var(--text-dim);
  }
  .guided {
    color: var(--wait);
  }
  .mono {
    font-family: var(--mono);
  }
  .open {
    font-weight: var(--fw-strong);
  }
</style>
