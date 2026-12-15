<script lang="ts">
  import { TASK_HELD_WORDS, type TaskHeld, type WorkEdge, type WorkGraph, type WorkNode } from '@ratchet-ui/shared'
  import {
    type Edge,
    MiniMap,
    type Node,
    type NodeHandle,
    type NodeTypes,
    Position as Side,
    SvelteFlow,
    type Viewport,
    ViewportPortal,
  } from '@xyflow/svelte'
  import '@xyflow/svelte/dist/base.css'
  import { setContext, tick, untrack } from 'svelte'
  import { MediaQuery } from 'svelte/reactivity'
  import { nav } from '../../../lib/nav/location.svelte.ts'
  import { projectHref } from '../../../router.ts'
  import { detail } from '../../../shell/detail.svelte.ts'
  import type { Catalogue } from '../catalogue.svelte.ts'
  import { keepPlace, placeOf } from '../places.ts'
  import { isOpen, outcomeShort, stateLook, taskGuided } from '../states.ts'
  import Camera from './Camera.svelte'
  import LineEdge from './LineEdge.svelte'
  import { type Box, type LabelTask, placeLabels } from './labels.ts'
  import {
    type Band,
    type CanvasKind,
    computeLayout,
    DEFAULT_LAYERS,
    handlesOf,
    isCanvasKind,
    type Layers,
    NODE_SIZE,
    type Position,
    placeNewNodes,
    type Reference,
    type Shape,
    sizeOf,
    topologyKey,
    visibleGraph,
  } from './layout.ts'
  import MapAnnotations from './MapAnnotations.svelte'
  import MapControls from './MapControls.svelte'
  import MapRail from './MapRail.svelte'
  import NodeSummary from './NodeSummary.svelte'
  import { adjacency, connectedTo, type Direction, moveFocus } from './navigation.ts'
  import { headWords, titleOf } from './node-words.ts'
  import Outline from './Outline.svelte'
  import { FULL_ZOOM, SCALE_KEY, type Scale, tierOf } from './scale.ts'
  import WorkNodeCard from './WorkNodeCard.svelte'

  /**
   * The work map (WRK-1, WRK-2, WRK-9; UX §5.3). It opens with the whole of the work in view: a band per
   * requirement (named in the rail at the left, with its counts), tasks in columns by what they wait for, lines
   * for direct dependencies only. Open work is in colour, finished work quiet. Zooming in shows ids, then the
   * full cards. Pointing at or selecting an item lights it, its lines and its neighbours; the rest recedes.
   *
   * Layout follows topology only: a state change patches a node's data in place; a new node is placed by a fresh
   * layout, unless the user has a node selected or has moved one, in which case it is put below its column and
   * "Tidy" is offered.
   */
  let {
    graph,
    project,
    catalogue = null,
    highlight = null,
    held = null,
  }: {
    graph: WorkGraph
    project: string
    catalogue?: Catalogue | null
    /** Task ids the Work filter keeps (WRK-3); other tasks are dimmed, nothing moves. Null: no filter. */
    highlight?: ReadonlySet<string> | null
    /** RS-4: the tasks held while the rest of the run goes on (S5, S6), by task id, from the live tasks. */
    held?: ReadonlyMap<string, TaskHeld> | null
  } = $props()

  const nodeTypes: NodeTypes = { work: WorkNodeCard }
  const edgeTypes = { line: LineEdge }
  /** Above this many nodes only those in view are rendered (a zoomed-in map of 300 tasks with their tries). */
  const CULL_ABOVE = 250
  /** A kind's connection points at this size, for the canvas (see `handlesOf`). */
  const handles = (kind: CanvasKind, size: { width: number; height: number }): NodeHandle[] =>
    handlesOf(kind, size).map(
      (h): NodeHandle => ({ ...h, position: h.side === 'left' ? Side.Left : Side.Right, width: 1, height: 1 }),
    )
  const MIN_ZOOM = 0.03
  const MAX_ZOOM = 2
  const narrow = new MediaQuery('max-width: 700px', false)

  let layers = $state<Layers>({ ...DEFAULT_LAYERS })
  let asList = $state(false)
  let selected = $state<string | null>(null)
  let active = $state<string | null>(null)
  let hovered = $state<string | null>(null)
  let panning = false
  function enter(id: string): void {
    if (!panning) hovered = id
  }
  function leave(id: string): void {
    if (hovered === id) hovered = null
  }
  let canvasFocused = $state(false)
  let positions = $state.raw<Record<string, Position>>({})
  let bands = $state.raw<Band[]>([])
  let cell = $state.raw<{ width: number; height: number }>(NODE_SIZE.task)
  /** Marks of tasks in the other bands they serve (see `Reference`). */
  let refs = $state.raw<Reference[]>([])
  let shape: Shape | undefined
  let extent = $state({ width: 0, height: 0 })
  let fitted = $state(false)
  let laidOut = $state('')
  let tidyPending = $state(false)
  /** Positions the user dragged nodes to, until the next tidy. */
  let moved = $state.raw<Record<string, Position>>({})
  let flowNodes = $state.raw<Node[]>([])
  let flowEdges = $state.raw<Edge[]>([])
  let viewport = $state<Viewport>({ x: 16, y: 16, zoom: 0.5 })
  let width = $state(0)
  let height = $state(0)
  /** The zoom at which the whole map fits; the mini-map shows only when zoomed well past it. */
  let wholeZoom = $state(0)
  /** Set once the canvas's pan and zoom exist: views are moved through them (`Camera`). */
  let flowReady = $state(false)
  let camera = $state<Camera | undefined>()

  function setView(next: Viewport): void {
    if (camera && flowReady) camera.go(next)
    else viewport = next
    if (fitted) keepPlace(project, 'map', next)
  }

  const tier = $derived(tierOf(viewport.zoom))
  setContext<Scale>(SCALE_KEY, {
    get tier() {
      return tier
    },
  })

  const visible = $derived(visibleGraph(graph, layers))
  const key = $derived(topologyKey(visible))
  const byId = $derived(new Map(visible.nodes.map((n) => [n.id, n])))
  const domId = (id: string) => `wm-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`
  const taskCount = $derived(visible.nodes.filter((n) => n.kind === 'task').length)
  const openCount = $derived(visible.nodes.filter((n) => n.kind === 'task' && isOpen(n.status)).length)

  /**
   * Lay the map out afresh (`Tidy`), or keeping its shape (a live change: what is shown stays where it is). The
   * task nearest the middle of the view stays where it is on screen, so a layer shown or a task arriving never
   * leaves the view looking at another part of the map.
   */
  function tidy(keep = false): void {
    const anchor = fitted ? middleTask() : null
    const layout = computeLayout(visible, keep ? shape : undefined)
    const now = anchor ? layout.positions[anchor.id] : undefined
    if (anchor && now && (now.x !== anchor.at.x || now.y !== anchor.at.y)) {
      const { x, y, zoom } = viewport
      setView({ x: x - (now.x - anchor.at.x) * zoom, y: y - (now.y - anchor.at.y) * zoom, zoom })
    }
    shape = layout.shape
    positions = layout.positions
    bands = layout.bands
    refs = layout.refs
    cell = layout.cell
    extent = { width: layout.width, height: layout.height }
    moved = {}
    // A live change keeps the map's shape; when the map has outgrown it, tidying is offered.
    tidyPending = layout.reshape
  }

  // Re-layout when the topology changes; defer it while the user holds a selection or moved something.
  $effect(() => {
    const k = key
    untrack(() => {
      if (k === laidOut) return
      const deferring = laidOut !== '' && (selected !== null || Object.keys(moved).length > 0)
      if (deferring) {
        positions = placeNewNodes(visible.nodes, positions)
        tidyPending = true
      } else tidy(laidOut !== '')
      laidOut = k
    })
  })

  const placed = $derived({ ...positions, ...moved })
  const bandById = $derived(new Map(bands.map((band) => [band.id, band])))
  const refById = $derived(new Map(refs.map((r) => [r.id, r])))
  /** A reference stands for its task: pointing at it or clicking it is pointing at or clicking the task. */
  const targetOf = (id: string) => refById.get(id)?.task ?? id
  /** What pointing or selecting lights up: the item, its neighbours and its story. Null: nothing is in focus. */
  const focus = $derived(selected ?? (hovered === null ? null : targetOf(hovered)))
  const links = $derived(adjacency(visible.edges))
  const lit = $derived(focus === null ? null : connectedTo(focus, links))
  /** The requirement a task stands under, for its references ("stands under R11"). */
  const homeOf = (task: WorkNode) =>
    task.kind === 'task' ? (task.requirementIds.find((id) => bandById.has(`req:${id}`)) ?? 'Not mapped') : ''

  // Nodes and edges for the canvas; state changes only touch `data`. A node whose drawing has not changed keeps
  // its object, so the canvas re-renders only what changed (pointing at a card touches a handful of nodes). A
  // node the user is dragging keeps the place the drag has taken it to (a live update mid-drag must not snap it
  // back). Each node comes with its size and connection points, so the canvas never renders a node only to
  // measure it.
  $effect(() => {
    const place = placed
    const sizes = { task: cell, try: NODE_SIZE.try, commit: NODE_SIZE.commit }
    const ports = { task: handles('task', cell), try: [], commit: [] }
    const before = untrack(() => new Map(flowNodes.map((n) => [n.id, n])))
    // Tries and versions are drawn from the scale that has room for their words; smaller, they would be specks.
    const chips = tier !== 'far'
    const next = visible.nodes.flatMap((n): Node[] => {
      if (!isCanvasKind(n.kind) || (n.kind !== 'task' && !chips)) return []
      const was = before.get(n.id)
      const data = {
        node: n,
        ref: null,
        held: n.kind === 'task' ? (held?.get(n.taskId)?.reason ?? null) : null,
        dim: highlight !== null && n.kind === 'task' && !highlight.has(n.taskId),
        lit: lit?.has(n.id) === true,
        selected: n.id === selected,
        active: n.id === active,
        domId: domId(n.id),
      }
      const at = flowState(was, place[n.id])
      const size = sizes[n.kind]
      if (was && was.height === size.height && sameDrawing(was, at, data)) return [was]
      return [
        {
          id: n.id,
          type: 'work',
          ...at,
          width: size.width,
          height: size.height,
          measured: was?.height === size.height ? (was.measured ?? size) : size,
          handles: ports[n.kind],
          selectable: false,
          // Open work is drawn larger at small scales; it stays above its quiet neighbours.
          zIndex: n.kind === 'task' && isOpen(n.status) ? 1 : 0,
          data,
        },
      ]
    })
    // References: a lesser mark of a task in each other band it serves, lit with it, opening it.
    for (const r of refs) {
      const n = byId.get(r.task)
      if (n?.kind !== 'task') continue
      const was = before.get(r.id)
      const data = {
        node: n,
        ref: homeOf(n),
        band: r.band,
        dim: highlight !== null && !highlight.has(n.taskId),
        lit: focus !== null && (focus === r.task || focus === r.band),
        selected: false,
        active: false,
        domId: domId(r.id),
      }
      const at = { position: { x: r.x, y: r.y } }
      if (was && was.height === cell.height && sameDrawing(was, at, data)) next.push(was)
      else
        next.push({
          id: r.id,
          type: 'work',
          ...at,
          width: cell.width,
          height: cell.height,
          measured: cell,
          handles: [],
          selectable: false,
          draggable: false,
          data,
        })
    }
    flowNodes = next
    const edgesBefore = untrack(() => new Map(flowEdges.map((e) => [e.id, e])))
    flowEdges = visible.edges.flatMap((e) => {
      if (e.kind !== 'depends-on' && e.kind !== 'replaced-by') return []
      const next = edgeFor(e)
      const was = edgesBefore.get(e.id)
      return [was && was.class === next.class ? was : next]
    })
  })

  /** Where a node is: where a drag in progress has taken it, else its place. */
  function flowState(was: Node | undefined, placed: Position | undefined): Pick<Node, 'position' | 'dragging'> {
    return was?.dragging ? { position: was.position, dragging: true } : { position: placed ?? { x: 0, y: 0 } }
  }

  function sameDrawing(was: Node, at: Pick<Node, 'position' | 'dragging'>, data: Record<string, unknown>): boolean {
    const old = was.data as Record<string, unknown>
    return (
      was.position.x === at.position.x &&
      was.position.y === at.position.y &&
      was.dragging === at.dragging &&
      Object.keys(data).every((k) => old[k] === data[k])
    )
  }

  function edgeFor(e: WorkEdge): Edge {
    const ends = [byId.get(e.from), byId.get(e.to)]
    const open = ends.some((n) => n?.kind === 'task' && isOpen(n.status))
    const on = lit?.has(e.from) === true && lit.has(e.to) && (e.from === focus || e.to === focus)
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      type: 'line',
      class: `${e.kind} ${open ? 'open' : 'quiet'}${on ? ' lit' : ''}`,
      data: { kind: e.kind },
      selectable: false,
      focusable: false,
    }
  }

  /** The zoom at which the whole map fits the canvas. */
  function measureWhole(): number {
    wholeZoom = Math.min((width - 24) / extent.width, (height - 24) / extent.height)
    return wholeZoom
  }

  /** Fit the whole map into the canvas, centred; never larger than full size. */
  function fit(): void {
    if (width === 0 || height === 0 || extent.width === 0) return
    const zoom = Math.min(1, Math.max(MIN_ZOOM, measureWhole()))
    setView({ x: (width - extent.width * zoom) / 2, y: (height - extent.height * zoom) / 2, zoom })
  }

  /** The task drawn nearest the middle of the view, and where it stands. */
  function middleTask(): { id: string; at: Position } | null {
    const middle = { x: (width / 2 - viewport.x) / viewport.zoom, y: (height / 2 - viewport.y) / viewport.zoom }
    let best: { id: string; at: Position; distance: number } | null = null
    for (const [id, at] of Object.entries(placed)) {
      if (!id.startsWith('task:')) continue
      const distance = Math.hypot(at.x + cell.width / 2 - middle.x, at.y + cell.height / 2 - middle.y)
      if (best === null || distance < best.distance) best = { id, at, distance }
    }
    return best && { id: best.id, at: best.at }
  }

  /** The box a node takes on the map. */
  function boxOf(id: string): { x: number; y: number; width: number; height: number } | null {
    const ref = refById.get(id)
    if (ref) return { x: ref.x, y: ref.y, ...cell }
    const at = placed[id]
    const node = byId.get(id)
    if (!at || !node) return null
    if (!isCanvasKind(node.kind))
      return { x: 0, y: at.y, width: extent.width, height: sizeOf(node, { cell, bands }).height }
    return { ...at, ...sizeOf(node, { cell, bands }) }
  }

  /** Bring these nodes into view, as full cards when they fit at that size. */
  function show(ids: readonly string[]): void {
    const boxes = ids.flatMap((id) => boxOf(id) ?? [])
    if (boxes.length === 0 || width === 0 || height === 0) return
    const left = Math.min(...boxes.map((b) => b.x))
    const top = Math.min(...boxes.map((b) => b.y))
    const right = Math.max(...boxes.map((b) => b.x + b.width))
    const bottom = Math.max(...boxes.map((b) => b.y + b.height))
    const zoom = Math.min(
      1,
      Math.max(MIN_ZOOM, Math.min((width - 64) / (right - left), (height - 64) / (bottom - top))),
    )
    setView({ x: width / 2 - ((left + right) / 2) * zoom, y: height / 2 - ((top + bottom) / 2) * zoom, zoom })
  }

  /** Pan just enough to bring a node into view, at the current zoom (the keyboard's active item). */
  function reveal(id: string): void {
    const box = boxOf(id)
    if (!box || width === 0) return
    const { x, y, zoom } = viewport
    const left = box.x * zoom + x
    const top = box.y * zoom + y
    const right = left + Math.min(box.width * zoom, width)
    const bottom = top + Math.min(box.height * zoom, height)
    const dx = left < 8 ? 8 - left : right > width - 8 ? width - 8 - right : 0
    const dy = top < 8 ? 8 - top : bottom > height - 8 ? height - 8 - bottom : 0
    if (dx !== 0 || dy !== 0) setView({ x: x + dx, y: y + dy, zoom })
  }

  /**
   * Ruling 33: the Work filter dims the tasks it leaves out and moves nothing. When none of the tasks it keeps is
   * in view, the map offers to show them (the ids of those on the map; empty while one is in view).
   */
  const matchesAway = $derived.by(() => {
    if (highlight === null || highlight.size === 0 || width === 0) return []
    const { x, y, zoom } = viewport
    // Reuse node positions while panning. Only the viewport changes each frame.
    const place = placed
    const w = cell.width * zoom
    const h = cell.height * zoom
    const onMap: string[] = []
    for (const taskId of highlight) {
      const id = `task:${taskId}`
      const at = place[id]
      if (!at) continue
      const left = at.x * zoom + x
      const top = at.y * zoom + y
      if (left < width && left + w > 0 && top < height && top + h > 0) return []
      onMap.push(id)
    }
    return onMap
  })

  // The first paint shows the whole map, or, on a history entry where the owner had moved it, the view he left.
  $effect(() => {
    if (fitted || !flowReady || width === 0 || height === 0 || extent.width === 0) return
    untrack(() => {
      fitted = true
      const left = placeOf<Viewport>(project, 'map')
      if (left) {
        measureWhole()
        setView(left)
      } else fit()
    })
  })

  // The panel opening beside the map narrows it: the selected item stays in view.
  let lastWidth = 0
  $effect(() => {
    const now = width
    untrack(() => {
      if (fitted && selected !== null && now < lastWidth) reveal(selected)
      lastWidth = now
    })
  })

  const hrefOf = (n: WorkNode): string | undefined => {
    if (n.kind === 'task') return projectHref(project, `tasks/${encodeURIComponent(n.taskId)}`)
    if (n.kind === 'try') return projectHref(project, `tasks/${encodeURIComponent(n.taskId)}?try=${n.n}`)
    if (n.kind === 'commit') return projectHref(project, `review/${n.sha}`)
    return undefined
  }

  function select(id: string | null): void {
    selected = id
    active = id ?? active
    if (id === null) {
      if (detail.content?.key.startsWith('map:')) detail.close()
      return
    }
    const node = byId.get(id)
    if (!node) return
    if (!detail.available) {
      const href = hrefOf(node)
      if (href) nav.navigate(href)
      return
    }
    const href = hrefOf(node)
    detail.open({
      key: `map:${id}`,
      title: titleOf(node),
      ...(href ? { href } : {}),
      body: summary,
      onclose: () => {
        if (selected === id) selected = null
      },
    })
  }

  // The summary in the side panel is this map's: it closes with the map (another page, another project).
  $effect(() => () => {
    if (detail.content?.key.startsWith('map:')) detail.close()
  })

  // Keep the panel's content current when the selected node's state changes.
  $effect(() => {
    if (selected !== null && !byId.has(selected)) untrack(() => select(null))
  })

  // The canvas names its active card to assistive technology only while that card is drawn: cards outside the
  // view are left out of the page (a big map), and the name must point at something there.
  let activeDrawn = $state(false)
  $effect(() => {
    const id = active
    void viewport
    void byId
    void tick().then(() => {
      if (id === active) activeDrawn = id !== null && document.getElementById(domId(id)) !== null
    })
  })

  const KEYS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }

  function onkeydown(event: KeyboardEvent): void {
    const direction = KEYS[event.key]
    if (direction) {
      event.preventDefault()
      const from = active ?? visible.nodes.find((n) => n.kind === 'task')?.id ?? null
      if (from === null) return
      const next = active === null ? from : moveFocus(from, direction, placed, links)
      if (next) {
        active = next
        reveal(next)
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && active) {
      event.preventDefault()
      if (event.key === 'Enter' && selected === active) {
        const node = byId.get(active)
        const href = node ? hrefOf(node) : undefined
        if (href) nav.navigate(href)
      } else select(active)
    } else if (event.key === 'Escape' && selected) {
      event.preventDefault()
      select(null)
    }
  }

  function zoomBy(factor: number): void {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, viewport.zoom * factor))
    // Around the middle of the canvas, so what is in view stays in view.
    const cx = width / 2
    const cy = height / 2
    setView({
      x: cx - ((cx - viewport.x) / viewport.zoom) * zoom,
      y: cy - ((cy - viewport.y) / viewport.zoom) * zoom,
      zoom,
    })
  }

  function minimapClass(node: Node): string {
    const n = (node.data as { node: WorkNode }).node
    return `mm-${n.kind}${n.kind === 'task' && isOpen(n.status) ? ` mm-open mm-${stateLook(n.status).tone}` : ''}`
  }

  /**
   * The words the pointer and the keyboard's active item show: a task's id, state and title (a reference's too,
   * with where the task stands); a requirement's id, counts and whole name.
   */
  const tip = $derived.by(() => {
    const id = hovered ?? (canvasFocused ? active : null)
    const target = id ? byId.get(targetOf(id)) : undefined
    if (!id || !target) return null
    const { x: vx, y: vy, zoom } = viewport
    if (!isCanvasKind(target.kind)) {
      const band = bandById.get(target.id)
      if (!band) return null
      const top = band.y * zoom + vy
      const below = top < 64
      const words =
        target.kind === 'requirement'
          ? target.label
          : target.kind === 'not-mapped'
            ? 'Tasks that name no requirement'
            : ''
      const name = target.kind === 'requirement' ? target.requirementId : titleOf(target)
      return {
        x: 178,
        y: below ? top + band.height * zoom : top,
        below,
        id: name,
        state: headWords(target),
        title: words,
        tone: 'mute',
      }
    }
    const box = boxOf(id)
    if (!box) return null
    // Centred over the item, kept inside the canvas (the tip is at most 340 px wide).
    const x = Math.max(178, Math.min(width - 178, (box.x + box.width / 2) * zoom + vx))
    const top = box.y * zoom + vy
    const below = top < 64
    const y = below ? (box.y + box.height) * zoom + vy : top
    if (target.kind === 'task') {
      const look = stateLook(target.status)
      const where = refById.has(id) ? ` · stands under ${homeOf(target)}` : ''
      const guided = taskGuided(target)
      const heldFor = held?.get(target.taskId)
      return {
        x,
        y,
        below,
        id: target.taskId,
        state: `${look.glyph} ${look.label}${where}${heldFor ? ` · ${TASK_HELD_WORDS[heldFor.reason]}` : ''}${guided ? ` · ${guided.text}` : ''}`,
        title: target.title,
        tone: look.tone,
      }
    }
    const state =
      target.kind === 'try'
        ? [outcomeShort(target.outcome, target.running), target.steered ? 'guided' : null].filter(Boolean).join(' · ')
        : ''
    return { x, y, below, id: titleOf(target), state, title: '', tone: 'mute' }
  })

  /**
   * At the whole-map scale the open tasks carry their ids, each beside its tile where that covers no other tile,
   * reference or id (right, left, above, below, then the corners). Where none of those is free, the id is set off
   * into the nearest free space with a short leader that crosses no tile, id or other leader; where there is none
   * within reach, the tip still tells. Only when the open tasks are few: a map that is mostly open reads by its
   * colours.
   */
  const LABEL_LIMIT = 24
  const labels = $derived.by(() => {
    if (tier !== 'far' || !fitted || width === 0) return []
    if (openCount === 0 || openCount > LABEL_LIMIT) return []
    const place = placed
    const { x: vx, y: vy, zoom } = viewport
    const w = cell.width * zoom
    const h = cell.height * zoom
    // Open tiles are drawn 15 % larger than their cell.
    const tile = (at: Position, grow: number): Box => ({
      x: at.x * zoom + vx - grow * w,
      y: at.y * zoom + vy - grow * h,
      w: w * (1 + 2 * grow),
      h: h * (1 + 2 * grow),
    })
    const tasks: LabelTask[] = []
    const others: Box[] = refs.map((r) => tile(r, 0))
    for (const n of visible.nodes) {
      const at = n.kind === 'task' ? place[n.id] : undefined
      if (!at || n.kind !== 'task') continue
      if (isOpen(n.status))
        tasks.push({ id: n.id, text: n.taskId, tone: stateLook(n.status).tone, tile: tile(at, 0.075) })
      else others.push(tile(at, 0))
    }
    return placeLabels(tasks, others, { width, height })
  })
</script>

{#snippet summary()}
  {@const node = selected ? byId.get(selected) : undefined}
  {#if node}
    <!-- One summary per item: a comment being written stays with what it is about. -->
    {#key node.id}<NodeSummary
        {node}
        nodes={byId}
        edges={visible.edges}
        {project}
        {catalogue}
        held={node.kind === 'task' ? (held?.get(node.taskId) ?? null) : null}
      />{/key}
  {/if}
{/snippet}

<div class="map-view" data-testid="work-map">
  <MapControls
    nodes={visible.nodes} narrow={narrow.current}
    bind:asList bind:layers {tier} {tidyPending} {matchesAway}
    {tidy} {show} {zoomBy} {fit}
  />

  {#if narrow.current || asList}
    <Outline nodes={visible.nodes} edges={visible.edges} {project} {selected} {held} onselect={(id) => select(id)} />
  {:else}
    <!-- The canvas is an ARIA application: it owns its arrow keys and points at the active item. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="canvas"
      class:focusing={lit !== null}
      tabindex="0"
      role="application"
      aria-roledescription="work map"
      aria-label="Work map: {taskCount} tasks, {openCount} open, in bands by requirement. Arrow keys move between connected items, Enter selects, Enter again opens."
      aria-activedescendant={active && (activeDrawn || !isCanvasKind(byId.get(active)?.kind ?? 'task')) ? domId(active) : undefined}
      {onkeydown}
      onfocus={() => (canvasFocused = true)}
      onblur={() => (canvasFocused = false)}
      data-testid="map-canvas"
      data-tier={tier}
    >
      <MapRail {bands} {byId} {viewport} {domId} {lit} {active} {selected} {select} {enter} {leave} />
      <div class="flow" class:fitted bind:clientWidth={width} bind:clientHeight={height}>
        <SvelteFlow
          bind:nodes={flowNodes}
          bind:edges={flowEdges}
          bind:viewport
          {nodeTypes}
          {edgeTypes}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          nodesConnectable={false}
          nodesDraggable={tier === 'full'}
          elementsSelectable={false}
          disableKeyboardA11y={true}
          nodesFocusable={false}
          edgesFocusable={false}
          zoomOnDoubleClick={false}
          deleteKey={null}
          onlyRenderVisibleElements={flowNodes.length > CULL_ABOVE}
          proOptions={{ hideAttribution: true }}
          oninit={() => (flowReady = true)}
          onnodeclick={({ node }) => select(targetOf(node.id) === selected ? null : targetOf(node.id))}
          onpaneclick={() => select(null)}
          onnodepointerenter={({ node }) => enter(node.id)}
          onnodepointerleave={({ node }) => leave(node.id)}
          onmovestart={(event) => {
            if (event) {
              panning = true
              hovered = null
            }
          }}
          onmoveend={(_event, at) => {
            panning = false
            if (fitted) keepPlace(project, 'map', at)
          }}
          onnodedragstop={({ targetNode }) => {
            if (targetNode) moved = { ...moved, [targetNode.id]: { ...targetNode.position } }
            tidyPending = true
          }}
        >
          <Camera bind:this={camera} />
          <ViewportPortal target="back">
            {#each bands as band, i (band.id)}
              <div
                class="band"
                class:odd={i % 2 === 1}
                class:lit={band.id === focus}
                style:transform="translate(0px, {band.y}px)"
                style:width="{extent.width}px"
                style:height="{band.height}px"
                data-testid="map-band"
                data-band={band.id}
              ></div>
            {/each}
          </ViewportPortal>
          {#if wholeZoom > 0 && viewport.zoom > wholeZoom * 1.6}
            <MiniMap pannable zoomable nodeClass={minimapClass} ariaLabel="Overview of the map" />
          {/if}
        </SvelteFlow>
        <MapAnnotations {labels} {tip} />
      </div>
    </div>
  {/if}
</div>

<style>
  .map-view {
    /* Finished work: quiet, but plainly there (at least 3:1 against the canvas, both themes). */
    --done-mark: color-mix(in srgb, var(--ok) 65%, var(--surface-2));
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  :global(:root[data-theme='light']) .map-view {
    --done-mark: color-mix(in srgb, var(--ok) 85%, var(--surface-2));
  }
  .canvas {
    --rail: 320px;
    position: relative;
    flex: 1;
    min-height: 320px;
    display: flex;
  }
  @media (max-width: 1359px) {
    .canvas {
      --rail: 240px;
    }
  }
  @media (max-width: 1099px) {
    .canvas {
      --rail: 190px;
    }
  }
  .canvas:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .flow {
    position: relative;
    flex: 1;
    min-width: 0;
  }
  /* Nothing is drawn until the whole map is fitted: no flash of another view. */
  .flow:not(.fitted) :global(.svelte-flow__viewport) {
    visibility: hidden;
  }
  .flow :global(.svelte-flow) {
    background: var(--bg);
    --xy-edge-stroke: var(--text-faint);
    --xy-minimap-background-color: var(--surface);
    --xy-minimap-mask-background-color: var(--scrim);
  }
  .flow :global(.svelte-flow__viewport) {
    will-change: transform;
  }
  .band {
    position: absolute;
    top: 0;
    left: 0;
    box-sizing: border-box;
    border-top: 1px solid var(--border);
    background: var(--bg);
    pointer-events: none;
  }
  .band.odd {
    background: var(--surface);
  }
  .band.lit {
    background: var(--surface-2);
  }
  .flow :global(.svelte-flow__node) {
    transition: transform 200ms ease-out;
  }
  .flow :global(.svelte-flow__node.dragging) {
    transition: none;
  }
  .flow :global(.svelte-flow__edge-path) {
    vector-effect: non-scaling-stroke;
    stroke: var(--text-faint);
    stroke-width: 1.25;
    opacity: 0.6;
    transition: opacity 120ms;
  }
  /* Lines among finished work may stay faint; a line an open task waits on is drawn at full strength. */
  .flow :global(.svelte-flow__edge.quiet .svelte-flow__edge-path) {
    opacity: 0.5;
  }
  .flow :global(.svelte-flow__edge.open .svelte-flow__edge-path) {
    stroke: var(--text-dim);
    stroke-width: 1.75;
    opacity: 1;
  }
  .flow :global(.svelte-flow__edge.replaced-by .svelte-flow__edge-path) {
    stroke-dasharray: 1 5;
    stroke-linecap: round;
    stroke-width: 2;
  }
  .canvas.focusing :global(.card:not(.lit)) {
    opacity: 0.25;
  }
  .canvas.focusing :global(.svelte-flow__edge:not(.lit)) {
    opacity: 0.15;
  }
  .canvas.focusing :global(.svelte-flow__edge.lit .svelte-flow__edge-path) {
    stroke: var(--accent);
    stroke-width: 2.5;
    opacity: 1;
  }
  .flow :global(.svelte-flow__minimap) {
    border: 1px solid var(--border);
  }
  .flow :global(.mm-task) {
    fill: var(--border-strong);
  }
  .flow :global(.mm-open) {
    fill: var(--run);
  }
  .flow :global(.mm-try),
  .flow :global(.mm-commit) {
    fill: var(--text-faint);
  }
  @media (prefers-reduced-motion: reduce) {
    .flow :global(.svelte-flow__node) {
      transition: none;
    }
  }
</style>
