<script lang="ts">
  import type { TaskHeld, TaskNode, WorkEdge, WorkNode } from '@ratchet-ui/shared'
  import { appendTo } from '../../../lib/group.ts'
  import { heldSentence } from '../../../lib/standing/held.ts'
  import { projectHref } from '../../../router.ts'
  import { stateLook, taskGuided } from '../states.ts'
  import { bandOf } from './layout.ts'

  /**
   * The map as a list (WRK-1 alternative, UX-2 at phone width): each requirement with the tasks that serve
   * it, Not mapped last; dependencies as "after T…". Same data and layers as the canvas.
   */
  let {
    nodes,
    edges,
    project,
    selected = null,
    held = null,
    onselect,
  }: {
    nodes: readonly WorkNode[]
    edges: readonly WorkEdge[]
    project: string
    selected?: string | null
    /** RS-4: the tasks held while the rest of the run goes on (S5, S6), by task id. */
    held?: ReadonlyMap<string, TaskHeld> | null
    onselect?: ((id: string) => void) | undefined
  } = $props()

  interface Group {
    head: WorkNode
    tasks: TaskNode[]
  }

  // Each task under the band it stands in on the map: the first requirement it names, else Not mapped.
  const groups = $derived.by(() => {
    const heads = nodes.filter((n) => n.kind === 'requirement' || n.kind === 'not-mapped')
    const bands = new Set(heads.map((n) => n.id))
    const members = new Map<string, TaskNode[]>(heads.map((h) => [h.id, []]))
    for (const n of nodes) if (n.kind === 'task') members.get(bandOf(n, bands))?.push(n)
    const result: Group[] = heads.map((head) => ({ head, tasks: members.get(head.id) ?? [] }))
    return result.sort((a, b) => (a.head.kind === 'not-mapped' ? 1 : 0) - (b.head.kind === 'not-mapped' ? 1 : 0))
  })
  const after = $derived.by(() => {
    const map = new Map<string, string[]>()
    for (const e of edges) {
      if (e.kind !== 'depends-on') continue
      appendTo(map, e.to, e.from.replace(/^task:/, ''))
    }
    return map
  })
</script>

<div class="outline" data-testid="map-outline">
  {#each groups as group (group.head.id)}
    <section aria-labelledby="{group.head.id}-h">
      <h3 id="{group.head.id}-h">
        {#if group.head.kind === 'requirement'}
          <span class="mono">{group.head.requirementId}</span>
          <span class="source" title={group.head.source}>{group.head.label}</span>
          <span class="counts">{group.head.finished} done · {group.head.open} open</span>
        {:else}
          <span>Not mapped</span>
          <span class="source">tasks that name no requirement</span>
        {/if}
      </h3>
      {#if group.tasks.length === 0}
        <p class="empty">No task serves this yet.</p>
      {:else}
        <ul>
          {#each group.tasks as task (task.id)}
            {@const look = stateLook(task.status)}
            {@const guided = taskGuided(task)}
            {@const hold = held?.get(task.taskId)}
            <li class:selected={selected === task.id}>
              <span class="pill {look.tone}" title={look.words}><span aria-hidden="true">{look.glyph}</span> {look.label}</span>
              <a
                href={projectHref(project, `tasks/${encodeURIComponent(task.taskId)}`)}
                onclick={(event) => {
                  if (onselect && !event.metaKey && !event.ctrlKey) {
                    event.preventDefault()
                    onselect(task.id)
                  }
                }}
              >
                <span class="mono">{task.taskId}</span>
                {task.title}
              </a>
              <span class="meta">
                {task.tries}
                {task.tries === 1 ? 'try' : 'tries'}{#if hold}{' '}· <span class="held" data-testid="outline-held">{heldSentence(hold.reason)}</span>{/if}{#if guided}{' '}· <span class="guided" title={guided.words}>{guided.text}</span>{/if}{#if after.get(task.id)}{' '}· after {after.get(task.id)?.join(', ')}{/if}{#if task.acceptedCommit}{' '}·
                  <a class="mono" href={projectHref(project, `review/${task.acceptedCommit}`)}>{task.acceptedCommit.slice(0, 8)}</a>{/if}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/each}
</div>

<style>
  .outline {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    padding: var(--sp-4);
  }
  section {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  h3 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-14);
    font-weight: var(--fw-strong);
  }
  .source {
    flex: 1 1 200px;
    font-weight: var(--fw);
    color: var(--text-dim);
    min-width: 0;
  }
  .counts {
    color: var(--text-faint);
    font-weight: var(--fw);
    font-size: var(--fs-12);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 2px 8px;
    padding: var(--sp-2) var(--sp-3);
    border-top: 1px solid var(--border);
  }
  li:first-child {
    border-top: 0;
  }
  li.selected {
    background: var(--surface-2);
  }
  .meta {
    grid-column: 2;
    color: var(--text-faint);
    font-size: var(--fs-12);
  }
  .guided {
    color: var(--wait);
    font-weight: var(--fw-strong);
  }
  .held {
    color: var(--warn);
    font-weight: var(--fw-strong);
  }
  .empty {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    color: var(--text-faint);
  }
  .mono {
    font-family: var(--mono);
    color: var(--text-dim);
  }
  .pill {
    padding: 0 6px;
    border-radius: var(--radius-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-strong);
    white-space: nowrap;
    align-self: start;
  }
  .ok {
    background: var(--ok-bg);
    color: var(--ok);
  }
  .run {
    background: var(--run-bg);
    color: var(--run);
  }
  .wait {
    background: var(--wait-bg);
    color: var(--wait);
  }
  .warn {
    background: var(--warn-bg);
    color: var(--warn);
  }
  .bad {
    background: var(--bad-bg);
    color: var(--bad);
  }
  .mute {
    background: var(--mute-bg);
    color: var(--mute);
  }
  @media (max-width: 700px) {
    .outline {
      padding: var(--sp-3) var(--sp-4);
    }
  }
</style>
