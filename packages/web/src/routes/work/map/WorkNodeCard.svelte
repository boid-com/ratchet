<script lang="ts">
  import type { TaskHeld, WorkNode } from '@ratchet-ui/shared'
  import { Handle, Position } from '@xyflow/svelte'
  import { getContext } from 'svelte'
  import { heldSentence } from '../../../lib/standing/held.ts'
  import { isOpen, outcomeShort, stateLook, taskGuided, tryLook } from '../states.ts'
  import { SCALE_KEY, type Scale } from './scale.ts'

  /**
   * A task, try or version on the map (UX §5.3). How much it draws follows the map's zoom (`scale.ts`): a tile
   * coloured by state with its glyph, then the glyph and the id, then the full card. Open work is drawn in its
   * state's colour; finished and withdrawn work is quiet, so what still needs something stands out.
   */
  let {
    data,
  }: {
    data: {
      node: WorkNode
      /** Set on a reference: the requirement the task stands under (this mark is in another band it serves). */
      ref: string | null
      /** A reference's band. */
      band?: string
      /** RS-4: why the task is held while the rest of the run goes on (S5, S6); null when it is not. */
      held?: TaskHeld['reason'] | null
      dim: boolean
      lit: boolean
      active: boolean
      selected: boolean
      domId: string
    }
  } = $props()

  const scale = getContext<Scale | undefined>(SCALE_KEY)
  const tier = $derived(scale?.tier ?? 'full')
  const node = $derived(data.node)
  const look = $derived(node.kind === 'task' ? stateLook(node.status) : null)
  const tried = $derived(node.kind === 'try' ? tryLook(node.outcome, node.running) : null)
  const loud = $derived(node.kind === 'task' ? isOpen(node.status) : node.kind === 'try' && node.running)
  const guided = $derived(node.kind === 'task' ? taskGuided(node) : null)
  const held = $derived(node.kind === 'task' ? (data.held ?? null) : null)
  /** What a pointer, the keyboard and a screen reader are told about this item. */
  const label = $derived.by(() => {
    const picked = data.selected ? ', selected' : ''
    switch (node.kind) {
      case 'task': {
        if (data.ref !== null)
          return `Reference to task ${node.taskId}, ${look?.label}: ${node.title}. It stands under ${data.ref}.`
        const version = node.acceptedCommit ? `, finished as version ${node.acceptedCommit.slice(0, 8)}` : ''
        const steer = guided ? `. ${guided.words}` : ''
        const hold = held ? `. ${heldSentence(held)}` : ''
        return `Task ${node.taskId}, ${look?.label}: ${node.title}${version}${hold}${steer}${picked}`
      }
      case 'try':
        return `Try ${node.n} of ${node.taskId}: ${node.running ? 'running' : (node.outcome ?? '')}${node.steered ? ', guided' : ''}${picked}`
      case 'commit':
        return `Finished version ${node.sha.slice(0, 8)} of ${node.taskId}${node.takenOut ? ', taken back out' : ''}${picked}`
      default:
        return ''
    }
  })
</script>

{#if node.kind === 'task' && data.ref !== null}
  <!-- A reference: the task in another band it serves. Hollow and smaller, in the task's state colour. -->
  <div
    id={data.domId}
    class="card ref {tier} {look?.tone ?? ''}"
    class:loud
    class:dim={data.dim}
    class:lit={data.lit}
    role="group"
    aria-label={label}
    data-testid="map-ref"
    data-task={node.id}
    data-band={data.band}
    data-state={node.status}
  >
    <!-- A reference to finished work stays an empty outline at the whole-map scale: rows that share many tasks
         would otherwise repeat the finished tasks' ticks. -->
    {#if tier !== 'far' || loud}<span class="glyph" aria-hidden="true">{look?.glyph}</span>{/if}
    {#if tier !== 'far'}<span class="id">↗ {node.taskId}</span>{/if}
    {#if tier === 'full'}<span class="under">under {data.ref}</span>{/if}
  </div>
{:else}
<div
  id={data.domId}
  class="card {node.kind} {tier} {look?.tone ?? tried?.tone ?? ''}"
  class:loud
  class:dim={data.dim}
  class:lit={data.lit}
  class:active={data.active}
  class:selected={data.selected}
  class:withdrawn={node.kind === 'task' && node.withdrawn}
  class:running={(node.kind === 'task' && node.runningTry !== null) || (node.kind === 'try' && node.running)}
  role="group"
  aria-label={label}
  data-testid="map-node"
  data-node={node.id}
  data-kind={node.kind}
  data-state={node.kind === 'task' ? node.status : undefined}
  data-held={held ?? undefined}
>
  {#if node.kind === 'task'}
    <Handle type="target" position={Position.Left} isConnectable={false} />
    <Handle type="source" position={Position.Right} isConnectable={false} />
    {#if held && tier !== 'full'}<span class="held-mark" aria-hidden="true" data-testid="map-held-mark"></span>{/if}
    {#if tier === 'far'}
      <span class="glyph" aria-hidden="true">{look?.glyph}</span>
    {:else if tier === 'mid'}
      <span class="glyph" aria-hidden="true">{look?.glyph}</span>
      <span class="id">{node.taskId}</span>
      {#if node.acceptedCommit}<span class="version" aria-hidden="true">◆</span>{/if}
    {:else}
      <div class="row">
        <span class="pill" title={look?.words}><span class="glyph" aria-hidden="true">{look?.glyph}</span>{look?.label}</span>
        <span class="id">{node.taskId}</span>
      </div>
      <div class="title">{node.title}</div>
      <div class="row foot">
        {#if node.runningTry !== null}<span>try {node.runningTry} running</span>
        {:else if node.tries > 0}<span>{node.tries} {node.tries === 1 ? 'try' : 'tries'}</span>{/if}
        {#if held}<span class="held-pill" title={heldSentence(held)} data-testid="map-held">held</span>{/if}
        {#if guided}<span class="guided" title={guided.words} data-testid="map-guided">{guided.text}</span>{/if}
        {#if node.acceptedCommit}<span class="version" title="Finished version">◆ {node.acceptedCommit.slice(0, 8)}</span>{/if}
      </div>
    {/if}
  {:else if node.kind === 'try'}
    <span class="glyph" aria-hidden="true">{tried?.glyph}</span>
    {#if tier !== 'far'}<span>{node.n}</span>{/if}
    {#if node.steered}<span class="steered" aria-hidden="true" data-testid="try-guided"></span>{/if}
    {#if tier === 'full'}<span class="outcome">{outcomeShort(node.outcome, node.running)}</span>{/if}
  {:else if node.kind === 'commit'}
    <span class="glyph" aria-hidden="true">{node.takenOut ? '↺' : '◆'}</span>
    {#if tier !== 'far'}<span class="sha">{node.sha.slice(0, 8)}</span>{/if}
    {#if tier === 'full' && node.takenOut}<span class="outcome">taken out</span>{/if}
  {/if}
</div>

{/if}
<style>
  .card {
    --tone: var(--mute);
    --tone-bg: var(--mute-bg);
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: var(--fs-13);
    line-height: 1.3;
    overflow: hidden;
    transition:
      opacity 120ms,
      border-color 200ms,
      background-color 200ms;
    animation: enter 200ms ease-out;
  }
  @keyframes enter {
    from {
      opacity: 0;
    }
  }
  .ok {
    --tone: var(--ok);
    --tone-bg: var(--ok-bg);
  }
  .run {
    --tone: var(--run);
    --tone-bg: var(--run-bg);
  }
  .wait {
    --tone: var(--wait);
    --tone-bg: var(--wait-bg);
  }
  .warn {
    --tone: var(--warn);
    --tone-bg: var(--warn-bg);
  }
  .bad {
    --tone: var(--bad);
    --tone-bg: var(--bad-bg);
  }

  /* Far and mid: a tile. Its sizes are in map units, so they scale with the map (a 96-unit tile is 13–30 px). */
  .card.far,
  .card.mid {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    border-width: 4px;
    border-color: var(--border);
    border-radius: 12px;
  }
  .task.far .glyph {
    font-size: 60px;
    line-height: 1;
  }
  .task.mid {
    font-size: 31px;
    font-weight: var(--fw-strong);
  }
  .task.mid .id {
    font-family: var(--mono);
  }
  .task.mid .version {
    font-size: 22px;
  }
  .card.loud.far,
  .card.loud.mid {
    background: var(--tone);
    border-color: var(--tone);
    color: var(--bg);
  }
  /* Finished work: quiet, but its outline and tick are plainly there (--done-mark, at least 3:1). */
  .task.ok.far:not(.loud),
  .task.ok.mid:not(.loud) {
    border-color: var(--done-mark);
    color: var(--done-mark);
  }
  .task.ok.far:not(.loud) {
    border-width: 10px;
  }
  /* What is open is drawn larger than its cell when the map is small, so the eye finds it first. */
  .task.loud.far {
    transform: scale(1.15);
    box-shadow: 0 0 0 6px var(--bg);
  }
  .try.far,
  .try.mid,
  .commit.far,
  .commit.mid {
    border-width: 2px;
    border-radius: 6px;
    font-size: 16px;
  }

  /* Full: the card. */
  .card.full {
    padding: 6px 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .task.full {
    background: var(--surface);
    border-left: 4px solid var(--border-strong);
  }
  .task.full.loud {
    border: 2px solid var(--tone);
    border-left-width: 6px;
    color: var(--text);
  }
  .try.full,
  .commit.full {
    flex-direction: row;
    align-items: center;
    gap: 6px;
    padding: 0 8px;
    font-size: var(--fs-12);
  }
  .try.full.ok .glyph,
  .commit .glyph {
    color: var(--ok);
  }
  .try.full.bad .glyph {
    color: var(--bad);
  }
  .try.full.run .glyph {
    color: var(--run);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
  }
  .foot {
    margin-top: auto;
    justify-content: space-between;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .pill {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    padding: 0 6px;
    border-radius: var(--radius-pill);
    font-weight: var(--fw-strong);
    font-size: var(--fs-12);
    background: var(--tone-bg);
    color: var(--tone);
  }
  .full .id,
  .sha,
  .version {
    font-family: var(--mono);
    color: var(--text-dim);
  }
  .full .id {
    margin-left: auto;
  }
  /* GDN-5: the mark the board, the list and the Task page give a guided try. */
  .guided {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    background: var(--wait-bg);
    color: var(--wait);
    font-weight: var(--fw-strong);
  }
  /* RS-4: a held task (S5, S6) waits for a person while the rest goes on. On the full card a pill; on a tile a
     square in the corner, in the text colour on a ring of the background, so it shows on any state's fill. The
     square is placed against the canvas's node, as the connection points are: making the card the frame would
     move them by its border (E2.3). */
  .held-pill {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    background: var(--warn-bg);
    color: var(--warn);
    border: 1px solid var(--warn);
    font-weight: var(--fw-strong);
  }
  .held-mark {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 30px;
    height: 30px;
    border-radius: 6px;
    background: var(--text);
    box-shadow: 0 0 0 6px var(--bg);
  }
  /* A guided try: a dot in the corner of its chip, in the colour of the guided mark. */
  .try {
    position: relative;
  }
  .steered {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--wait);
    box-shadow: 0 0 0 1.5px var(--bg);
  }
  .outcome {
    margin-left: auto;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .title {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .task.full.loud .title {
    color: var(--text);
  }
  .card.withdrawn {
    border-style: dashed;
    opacity: 0.7;
  }
  .card.running {
    box-shadow: 0 0 0 3px var(--surface), 0 0 0 6px var(--run);
  }
  .card.dim {
    opacity: 0.28;
  }
  .card.selected {
    box-shadow: 0 0 0 3px var(--surface), 0 0 0 7px var(--accent);
  }
  .card.active {
    outline: 4px solid var(--focus);
    outline-offset: 4px;
  }
  .card.full.active {
    outline-width: 2px;
    outline-offset: 2px;
  }
  .card.ref {
    --mark: var(--done-mark);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    background: transparent;
    border: 8px dashed var(--mark);
    border-radius: 12px;
    color: var(--mark);
    transform: scale(0.72);
  }
  .card.ref.loud {
    --mark: var(--tone);
  }
  /* A reference to finished work, at the whole-map scale: a small empty box in the finished colour (at least 3:1;
     a dashed line this small breaks into strokes), so it is there to count and lights with its task, but is
     quieter than the task's own ticked tile. */
  .card.ref.far:not(.loud) {
    border-style: solid;
    transform: scale(0.5);
  }
  /* Hollow whatever the state: a reference is never mistaken for the task. */
  .card.ref.loud.far,
  .card.ref.loud.mid,
  .card.ref.loud.full {
    background: transparent;
    border-color: var(--mark);
  }
  .card.ref.loud.far {
    color: var(--mark);
  }
  .card.ref.far .glyph {
    font-size: 52px;
    line-height: 1;
  }
  .card.ref.mid,
  .card.ref.full {
    border-width: 3px;
    font-size: 26px;
    color: var(--text-dim);
  }
  .card.ref.mid .glyph,
  .card.ref.full .glyph {
    color: var(--mark);
  }
  .card.ref.full {
    flex-direction: column;
    gap: 2px;
    font-size: var(--fs-13);
  }
  .ref .id {
    font-family: var(--mono);
  }
  @media (prefers-reduced-motion: reduce) {
    .card {
      animation: none;
      transition: none;
    }
  }
  .card :global(.svelte-flow__handle) {
    opacity: 0;
    pointer-events: none;
    width: 1px;
    height: 1px;
    min-width: 0;
    min-height: 0;
    border: 0;
  }
</style>
