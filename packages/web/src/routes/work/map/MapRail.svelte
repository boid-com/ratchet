<script lang="ts">
  import type { WorkNode } from '@ratchet-ui/shared'
  import type { Viewport } from '@xyflow/svelte'
  import type { Band } from './layout.ts'
  import { headLabel, headWords } from './node-words.ts'

  /** Viewport-relative requirement headings, separate from the graph's zoomed nodes. */
  let {
    bands,
    byId,
    viewport,
    domId,
    lit,
    active,
    selected,
    select,
    enter,
    leave,
  }: {
    bands: readonly Band[]
    byId: ReadonlyMap<string, WorkNode>
    viewport: Viewport
    domId: (id: string) => string
    lit: ReadonlySet<string> | null
    active: string | null
    selected: string | null
    select: (id: string | null) => void
    enter: (id: string) => void
    leave: (id: string) => void
  } = $props()
  /** Words over the rail when there is room above the first band: what its rows list. */
  const caption = $derived.by(() => {
    const first = bands[0]
    if (!first) return null
    const top = first.y * viewport.zoom + viewport.y - 22
    return top >= 0 ? top : null
  })
</script>
      <div class="rail" class:focusing={lit!==null} data-testid="map-rail">
        {#if caption !== null}
          <div class="caption" style:top="{caption}px" data-testid="map-rail-caption">
            <span>Requirement</span><span>open · done</span>
          </div>
        {/if}
        <div class="heads" style:transform="translateY({viewport.y}px)">
          {#each bands as band (band.id)}
            {@const node = byId.get(band.id)}
            {#if node}
              {@const h = band.height * viewport.zoom}
              {@const top = band.y * viewport.zoom}
              <!-- The canvas manages the active descendant with its arrow keys. -->
              <button
                type="button" tabindex="-1"
                id={domId(node.id)}
                class="head {node.kind}"
                class:tall={h >= 44}
                class:lit={lit?.has(node.id) === true}
                class:selected={node.id === selected}
                class:active={node.id === active}
                class:empty={(node.kind === 'requirement' || node.kind === 'not-mapped') && node.finished + node.open === 0}
                style:top="{top}px"
                style:height="{h}px"
                style:--shift="{h >= 44 ? Math.max(0, Math.min(-(top + viewport.y), h - 30)) : 0}px"
                aria-pressed={selected===node.id}
                aria-label={headLabel(node,selected)}
                title={headLabel(node,selected)}
                data-testid="map-node"
                data-node={node.id}
                data-kind={node.kind}
                onclick={() => select(node.id === selected ? null : node.id)}
                onpointerenter={()=>enter(node.id)}
                onpointerleave={()=>leave(node.id)}
              >
                {#if node.kind === 'requirement'}<span class="rid">{node.requirementId}</span><span class="label">{node.label}</span>
                {:else if node.kind === 'not-mapped'}<span class="rid">Not mapped</span><span class="label"></span>
                {:else if node.kind === 'element'}<span class="rid">{node.title}</span><span class="label"></span>{/if}
                <span class="counts">{headWords(node)}</span>
              </button>
            {/if}
          {/each}
        </div>
      </div>

<style>
  /* The rail is its heads: above and below the bands there is nothing to frame. */
  .rail {
    position: relative;
    flex: 0 0 var(--rail);
    overflow: hidden;
  }
  .caption {
    position: absolute;
    left: 0;
    right: 0;
    display: flex;
    justify-content: space-between;
    padding: 0 10px;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .heads {
    position: absolute;
    inset: 0 0 auto 0;
  }
  .head {
    font: inherit;
    text-align: left;
    width: 100%;
    border: 0;
    position: absolute;
    left: 0;
    right: 0;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
    overflow: hidden;
    white-space: nowrap;
    border-top: 1px solid var(--border);
    border-right: 1px solid var(--border);
    background: var(--surface);
    font-size: var(--fs-12);
    line-height: 1.25;
    color: var(--text-dim);
    cursor: pointer;
    transition: opacity 120ms;
  }
  /* A band taller than its words keeps them at the top of what is in view. */
  .head.tall {
    align-items: flex-start;
    padding-top: calc(6px + var(--shift));
  }
  .head:hover {
    background: var(--surface-2);
  }
  .rid {
    flex: none;
    font-family: var(--mono);
    font-weight: var(--fw-strong);
    color: var(--text);
  }
  .not-mapped .rid,
  .element .rid {
    font-family: inherit;
  }
  .label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .counts {
    flex: none;
  }
  .empty .counts {
    color: var(--warn);
  }
  .head.selected {
    box-shadow: inset 4px 0 0 var(--accent);
    background: var(--surface-2);
  }
  .head.active {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .rail.focusing .head:not(.lit) {
    opacity: 0.45;
  }
</style>
