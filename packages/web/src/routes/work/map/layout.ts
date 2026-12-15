/**
 * The map's layout (WRK-1, UX §5.3): the whole of the work on one screen, read in two directions.
 *
 * - Down: one horizontal band per requirement (in the plan's order, under their element when several elements
 *   divide the work), then Not mapped. A task stands in the band of the first requirement it names; in the band
 *   of every other requirement it serves it has a reference (a lesser mark at the same column), so each band
 *   shows every task its count counts.
 * - Across: columns by dependency depth. A task stands one column right of the last task it waits for, so every
 *   line runs left to right. Tasks of one depth never wait for each other; when a band holds many of them the
 *   column splits into a few sub-columns, chosen once so that the whole map has about the canvas's proportions.
 *
 * Lines are the direct dependencies among the tasks shown: the transitive reduction of what Ratchet recorded,
 * restricted to the visible tasks (a dependency implied by another path is left out; one implied only through
 * a hidden withdrawn task is kept). Membership is by place, never by a line.
 *
 * Layout depends on topology only (the visible node ids and edges): state changes never move anything. Within a
 * band and column, tasks stand in the order Ratchet created them, so a new task takes the next place and the
 * tasks already shown keep theirs (a band that grows pushes the bands below it down). A live change keeps the map's
 * shape (sub-columns and cell height); the layout says when a fresh shape would show it much larger. Sizes are
 * fixed per kind, so there is no measure-then-layout loop. It is linear in the graph's size (the reduction aside)
 * and deterministic.
 */

import {
  type TaskNode,
  transitiveReduction,
  type WorkEdge,
  type WorkGraph,
  type WorkNode,
  type WorkNodeKind,
  workEdgeId,
  workNodeId,
} from '@ratchet-ui/shared'
import { appendTo } from '../../../lib/group.ts'

export interface Layers {
  /** Show each task's tries. */
  tries: boolean
  /** Show accepted versions as their own chips (they are always marked on their task). */
  commits: boolean
  /** Show withdrawn (rejected or superseded) tasks. */
  withdrawn: boolean
}

export const DEFAULT_LAYERS: Layers = { tries: false, commits: false, withdrawn: false }

/** Kinds drawn on the canvas. Requirements, elements and Not mapped are bands, named in the rail. */
export type CanvasKind = 'task' | 'try' | 'commit'
export const isCanvasKind = (kind: WorkNodeKind): kind is CanvasKind =>
  kind === 'task' || kind === 'try' || kind === 'commit'

/**
 * A task's cell holds its full card; at small scales the card draws compactly in the same box. The height is
 * the least a card takes: a layout makes its cells taller when the map has room below (see `computeLayout`).
 */
export const NODE_SIZE: Readonly<Record<CanvasKind, { width: number; height: number }>> = {
  task: { width: 176, height: 96 },
  try: { width: 38, height: 26 },
  commit: { width: 176, height: 26 },
}

/** A connection point of a card, where `WorkNodeCard` draws it: 1 px, centred on the card's left or right edge. */
export interface CardHandle {
  id: string | null
  type: 'source' | 'target'
  side: 'left' | 'right'
  /** Its top-left corner, relative to the card. */
  x: number
  y: number
}

/**
 * The connection points of a card of this kind, as `WorkNodeCard` draws its `<Handle>`s: a task waits at its
 * left and is waited for at its right. Tries and versions have none (they stand under their task). Given to the
 * canvas with the card's size, they let it draw lines and leave out cards outside the view without first
 * rendering every card to measure it.
 */
export function handlesOf(kind: CanvasKind, size: { width: number; height: number } = NODE_SIZE[kind]): CardHandle[] {
  if (kind !== 'task') return []
  const { width, height } = size
  const y = height / 2 - 0.5
  return [
    { id: null, type: 'target', side: 'left', x: -0.5, y },
    { id: null, type: 'source', side: 'right', x: width - 0.5, y },
  ]
}

export interface VisibleGraph {
  nodes: WorkNode[]
  edges: WorkEdge[]
}

/**
 * What is drawn for these layers: hidden nodes take their edges with them; commits attach to the task when
 * tries are hidden; `depends-on` edges are the direct dependencies among the tasks shown.
 */
export function visibleGraph(graph: WorkGraph, layers: Layers): VisibleGraph {
  const hidden = new Set<string>()
  const withdrawnTasks = new Set<string>()
  const elements = graph.nodes.filter((n) => n.kind === 'element')
  for (const node of graph.nodes) {
    if (node.kind === 'task' && node.withdrawn && !layers.withdrawn) {
      hidden.add(node.id)
      withdrawnTasks.add(node.taskId)
    }
    // One element covering everything is a band of nothing; show elements only when they partition work.
    if (node.kind === 'element' && elements.length < 2) hidden.add(node.id)
  }
  for (const node of graph.nodes) {
    if ((node.kind === 'try' || node.kind === 'commit') && withdrawnTasks.has(node.taskId)) hidden.add(node.id)
    if (node.kind === 'try' && !layers.tries) hidden.add(node.id)
    if (node.kind === 'commit' && !layers.commits) hidden.add(node.id)
  }
  const tryTask = new Map<string, string>()
  for (const edge of graph.edges) if (edge.kind === 'try-of') tryTask.set(edge.to, edge.from)

  const edges: WorkEdge[] = []
  const seen = new Set<string>()
  const push = (edge: WorkEdge) => {
    if (seen.has(edge.id)) return
    seen.add(edge.id)
    edges.push(edge)
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'depends-on') continue
    if (edge.kind === 'accepted-as' && hidden.has(edge.from) && !hidden.has(edge.to)) {
      const task = tryTask.get(edge.from)
      if (task && !hidden.has(task)) push({ ...edge, id: `accepted-as:${task}->${edge.to}`, from: task })
      continue
    }
    if (!hidden.has(edge.from) && !hidden.has(edge.to)) push(edge)
  }
  for (const line of directDependencies(
    graph.nodes.filter((n): n is TaskNode => n.kind === 'task' && !hidden.has(n.id)),
  ))
    push(line)
  const servedFromGroup = edges.some((e) => e.from === workNodeId.notMapped)
  const nodes = graph.nodes.filter((n) => !hidden.has(n.id) && (n.kind !== 'not-mapped' || servedFromGroup))
  return { nodes, edges }
}

/** The direct dependencies among these tasks: what they recorded, without what another path among them implies. */
export function directDependencies(tasks: readonly TaskNode[]): WorkEdge[] {
  const shown = new Set(tasks.map((t) => t.taskId))
  const pairs = tasks.flatMap((t) =>
    t.deps.filter((dep) => shown.has(dep)).map((dep) => [workNodeId.task(dep), t.id] as const),
  )
  return transitiveReduction(pairs)
    .map(([from, to]) => ({ id: workEdgeId('depends-on', from, to), kind: 'depends-on' as const, from, to }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** A string that changes exactly when the layout must: the visible node ids and edges. */
export function topologyKey(visible: VisibleGraph): string {
  const ids = visible.nodes.map((n) => n.id).sort()
  const edges = visible.edges.map((e) => e.id).sort()
  return `${ids.join('|')}#${edges.join('|')}`
}

export interface Position {
  x: number
  y: number
}

/** One band of the map: a requirement, an element or Not mapped, from `y` down `height` map units. */
export interface Band {
  id: string
  y: number
  height: number
}

/** The choices that give a map its shape; kept from one layout to the next so that live changes do not reshape it. */
export interface Shape {
  /** The most sub-columns a depth column splits into. */
  subColumns: number
  cellHeight: number
}

/** A task's mark in a band it serves but does not stand in. */
export interface Reference extends Position {
  /** `ref:<band>|<task node id>` */
  id: string
  /** The task's node id. */
  task: string
  band: string
}

export const referenceId = (band: string, task: string) => `ref:${band}|${task}`

export interface Layout {
  /** Top-left corner of each canvas node; a band's head stands at `HEAD_X`, at its band's top (keyboard order). */
  positions: Record<string, Position>
  /** References, each in a cell of its own (they are not in `positions`: the keyboard moves between tasks). */
  refs: Reference[]
  /** The size of a task's cell in this layout. */
  cell: { width: number; height: number }
  shape: Shape
  /** A fresh shape would show this map much larger (offered as "Tidy"). */
  reshape: boolean
  /** The bands, top to bottom, each the full width of the map. */
  bands: Band[]
  width: number
  height: number
}

const MARGIN = 28
/** Room between depth columns, where lines run. */
const COLUMN_GAP = 32
/** Room between the sub-columns of one depth (no line runs between them). */
const SUB_GAP = 12
const ROW_GAP = 12
/** The tallest a task's cell grows to fill room below a wide map (it is then about square). */
const MAX_TASK_HEIGHT = 168
/** Above and below a band's tasks. */
const BAND_PAD = 16
const CHIP_GAP = 6
const TRIES_PER_ROW = 4
/** Where the bands' heads stand for keyboard movement: left of every column, all in one column. */
export const HEAD_X = -240
/** The proportions the sub-column count is tuned for: a 1440×900 window less the shell and the rail. */
const TARGET = { width: 1040, height: 620 }
const MAX_SUB_COLUMNS = 6
/** A fresh shape is worth offering when it shows the map this much larger than the kept one. */
const RESHAPE_GAIN = 1.25

/** The first band a task can stand in: the first requirement it names that has a band, else Not mapped. */
export function bandOf(task: TaskNode, bands: ReadonlySet<string>): string {
  for (const id of task.requirementIds) {
    const band = workNodeId.requirement(id)
    if (bands.has(band)) return band
  }
  return workNodeId.notMapped
}

/** Longest path from a task with no prerequisite shown; ties and cycles resolved in the server's order. */
function depthsOf(tasks: readonly TaskNode[], lines: readonly WorkEdge[]): Map<string, number> {
  const ids = new Set(tasks.map((t) => t.id))
  const out = new Map<string, string[]>()
  const indegree = new Map(tasks.map((t) => [t.id, 0]))
  for (const line of lines) {
    if (!ids.has(line.from) || !ids.has(line.to)) continue
    appendTo(out, line.from, line.to)
    indegree.set(line.to, (indegree.get(line.to) ?? 0) + 1)
  }
  const depth = new Map<string, number>()
  const ready = tasks.filter((t) => indegree.get(t.id) === 0).map((t) => t.id)
  for (const id of ready) depth.set(id, 0)
  for (let i = 0; i < ready.length; i++) {
    const from = ready[i] as string
    for (const to of out.get(from) ?? []) {
      depth.set(to, Math.max(depth.get(to) ?? 0, (depth.get(from) ?? 0) + 1))
      const left = (indegree.get(to) ?? 0) - 1
      indegree.set(to, left)
      if (left === 0) ready.push(to)
    }
  }
  // A cycle (never written by Ratchet, but records are read leniently) stays where its known prerequisites put it.
  for (const t of tasks) if (!depth.has(t.id)) depth.set(t.id, 0)
  return depth
}

/** What takes a cell: a task where it stands, or a reference to it in another band it serves. */
interface Item {
  task: TaskNode
  ref: boolean
}

/** The heads in band order: each element followed by its requirements, other requirements, then Not mapped. */
function bandHeads(nodes: readonly WorkNode[], edges: readonly WorkEdge[]): string[] {
  const requirements = nodes.filter((n) => n.kind === 'requirement').map((n) => n.id)
  // A requirement can be covered by more than one element. Keep the first
  // element in plan order, even when the incoming edge order is different.
  const elements = nodes.filter((node) => node.kind === 'element')
  const rank = new Map(elements.map((node, i) => [node.id, i]))
  const owner = new Map<string, number>()
  for (const edge of edges) {
    if (edge.kind !== 'covers') continue
    const i = rank.get(edge.from)
    if (i !== undefined && i < (owner.get(edge.to) ?? Infinity)) owner.set(edge.to, i)
  }
  const covered = new Map<number, string[]>()
  for (const id of requirements) appendTo(covered, owner.get(id) ?? -1, id)
  const heads: string[] = []
  for (const [i, element] of elements.entries()) {
    heads.push(element.id)
    for (const id of covered.get(i) ?? []) heads.push(id)
  }
  for (const id of covered.get(-1) ?? []) heads.push(id)
  if (nodes.some((n) => n.kind === 'not-mapped')) heads.push(workNodeId.notMapped)
  return heads
}

/** How much room a task's tries and versions take under its card, when their layers are on. */
function chipsHeight(tries: number, commits: number): number {
  const rows = Math.ceil(tries / TRIES_PER_ROW) + commits
  return rows === 0 ? 0 : rows * (NODE_SIZE.try.height + CHIP_GAP) + CHIP_GAP
}

/** Lay out a visible graph in bands and depth columns (see the module comment), in `keep`'s shape when given. */
export function computeLayout(visible: VisibleGraph, keep?: Shape): Layout {
  const tasks = visible.nodes.filter((n): n is TaskNode => n.kind === 'task')
  const lines = visible.edges.filter((e) => e.kind === 'depends-on')
  const depth = depthsOf(tasks, lines)
  const heads = bandHeads(visible.nodes, visible.edges)
  const headSet = new Set(heads)

  const triesOf = new Map<string, WorkNode[]>()
  const commitsOf = new Map<string, WorkNode[]>()
  for (const node of visible.nodes) {
    if (node.kind === 'try') appendTo(triesOf, workNodeId.task(node.taskId), node)
    if (node.kind === 'commit') appendTo(commitsOf, workNodeId.task(node.taskId), node)
  }

  // Who stands where: band → depth → tasks and references, in the order Ratchet created the tasks.
  const cells = new Map<string, Map<number, Item[]>>(heads.map((h) => [h, new Map()]))
  const put = (band: string, d: number, item: Item) => {
    const byDepth = cells.get(band) ?? new Map<number, Item[]>()
    cells.set(band, byDepth)
    appendTo(byDepth, d, item)
  }
  let deepest = -1
  for (const task of tasks) {
    const band = bandOf(task, headSet)
    const d = depth.get(task.id) ?? 0
    deepest = Math.max(deepest, d)
    put(band, d, { task, ref: false })
    for (const id of new Set(task.requirementIds)) {
      const other = workNodeId.requirement(id)
      if (other !== band && headSet.has(other)) put(other, d, { task, ref: true })
    }
  }
  if (!headSet.has(workNodeId.notMapped) && (cells.get(workNodeId.notMapped)?.size ?? 0) > 0)
    heads.push(workNodeId.notMapped)
  const columns = deepest + 1

  // Sub-columns per depth: as many as the fullest band needs, up to `k`, with `k` chosen for the target shape.
  const widthsFor = (k: number) =>
    Array.from({ length: columns }, (_, d) =>
      Math.max(1, ...heads.map((h) => Math.min(k, cells.get(h)?.get(d)?.length ?? 0))),
    )
  const rowsOf = (band: string, widths: readonly number[]) =>
    Math.max(
      1,
      ...[...(cells.get(band)?.entries() ?? [])].map(([d, list]) => Math.ceil(list.length / (widths[d] ?? 1))),
    )
  const spanOf = (widths: readonly number[]) =>
    widths.reduce((sum, w) => sum + w * NODE_SIZE.task.width + (w - 1) * SUB_GAP, 0) +
    Math.max(0, widths.length - 1) * COLUMN_GAP +
    2 * MARGIN
  const tallOf = (widths: readonly number[], cellHeight: number) =>
    heads.reduce((sum, h) => sum + rowsOf(h, widths) * (cellHeight + ROW_GAP) - ROW_GAP + 2 * BAND_PAD, 0)
  const scaleOf = (shape: Shape) => {
    const widths = widthsFor(shape.subColumns)
    return Math.min(TARGET.width / spanOf(widths), TARGET.height / tallOf(widths, shape.cellHeight))
  }
  // The fresh shape: sub-columns for the target proportions, then cells as tall as the room below allows (a map
  // wider than the canvas's proportions leaves room below: taller cells use it, so tiles are larger on screen).
  let fresh: Shape = { subColumns: 1, cellHeight: NODE_SIZE.task.height }
  let best = 0
  for (let k = 1; k <= MAX_SUB_COLUMNS; k++) {
    const scale = scaleOf({ subColumns: k, cellHeight: NODE_SIZE.task.height })
    if (scale > best * 1.02) {
      best = scale
      fresh = { subColumns: k, cellHeight: NODE_SIZE.task.height }
    }
  }
  const freshWidths = widthsFor(fresh.subColumns)
  for (let h = fresh.cellHeight + 8; h <= MAX_TASK_HEIGHT; h += 8)
    if (tallOf(freshWidths, h) / spanOf(freshWidths) <= TARGET.height / TARGET.width)
      fresh = { ...fresh, cellHeight: h }
  const shape = keep ?? fresh
  const reshape = keep !== undefined && scaleOf(keep) * RESHAPE_GAIN < scaleOf(fresh)
  const widths = widthsFor(shape.subColumns)
  const cell = { width: NODE_SIZE.task.width, height: shape.cellHeight }

  const columnX: number[] = []
  let x = MARGIN
  for (const w of widths) {
    columnX.push(x)
    x += w * NODE_SIZE.task.width + (w - 1) * SUB_GAP + COLUMN_GAP
  }
  const width = Math.max(columns > 0 ? x - COLUMN_GAP + MARGIN : 0, 2 * MARGIN + NODE_SIZE.task.width)

  // Bands top to bottom; each band's rows are as tall as its tallest card with its chips.
  const bands: Band[] = []
  const rowPitch = new Map<string, number>()
  let y = 0
  for (const head of heads) {
    const members = [...(cells.get(head)?.values() ?? [])].flat().filter((item) => !item.ref)
    const chips = Math.max(
      0,
      ...members.map(({ task: t }) => chipsHeight(triesOf.get(t.id)?.length ?? 0, commitsOf.get(t.id)?.length ?? 0)),
    )
    const pitch = cell.height + chips + ROW_GAP
    rowPitch.set(head, pitch)
    const height = rowsOf(head, widths) * pitch - ROW_GAP + 2 * BAND_PAD
    bands.push({ id: head, y, height })
    y += height
  }
  const bandAt = new Map(bands.map((b) => [b.id, b]))

  // Within a band and column, tasks stand in the order Ratchet created them (the server's order): a new task
  // takes the next place and the ones already shown keep theirs.
  const positions: Record<string, Position> = {}
  const refs: Reference[] = []
  for (const head of heads) {
    const band = bandAt.get(head)
    if (!band) continue
    const pitch = rowPitch.get(head) ?? cell.height + ROW_GAP
    for (const [d, list] of cells.get(head) ?? []) {
      const w = widths[d] ?? 1
      list.forEach(({ task, ref }, i) => {
        const at = {
          x: (columnX[d] ?? MARGIN) + (i % w) * (NODE_SIZE.task.width + SUB_GAP),
          y: band.y + BAND_PAD + Math.floor(i / w) * pitch,
        }
        if (ref) refs.push({ id: referenceId(head, task.id), task: task.id, band: head, ...at })
        else positions[task.id] = at
      })
    }
  }

  // Tries, then versions, under their task's card.
  for (const task of tasks) {
    const at = positions[task.id]
    if (!at) continue
    let top = at.y + cell.height + CHIP_GAP
    const tries = triesOf.get(task.id) ?? []
    tries.forEach((t, i) => {
      positions[t.id] = {
        x:
          at.x +
          (i % TRIES_PER_ROW) *
            (NODE_SIZE.try.width + (NODE_SIZE.task.width - TRIES_PER_ROW * NODE_SIZE.try.width) / (TRIES_PER_ROW - 1)),
        y: top + Math.floor(i / TRIES_PER_ROW) * (NODE_SIZE.try.height + CHIP_GAP),
      }
    })
    top += Math.ceil(tries.length / TRIES_PER_ROW) * (NODE_SIZE.try.height + CHIP_GAP)
    for (const commit of commitsOf.get(task.id) ?? []) {
      positions[commit.id] = { x: at.x, y: top }
      top += NODE_SIZE.commit.height + CHIP_GAP
    }
  }
  // A version whose task is not shown (records read leniently) stands below everything.
  for (const node of visible.nodes) {
    if (positions[node.id] || !isCanvasKind(node.kind)) continue
    positions[node.id] = { x: MARGIN, y }
    y += NODE_SIZE[node.kind].height + ROW_GAP
  }
  for (const band of bands) positions[band.id] = { x: HEAD_X, y: band.y }

  return { positions, refs, cell, shape, reshape, bands, width, height: Math.max(y, 1) }
}

/** The size of a node in a layout: its card, or its band (a head is as tall as its band, and has no width). */
export function sizeOf(node: WorkNode, layout: Pick<Layout, 'cell' | 'bands'>): { width: number; height: number } {
  if (node.kind === 'task') return layout.cell
  if (isCanvasKind(node.kind)) return NODE_SIZE[node.kind]
  return { width: 1, height: layout.bands.find((b) => b.id === node.id)?.height ?? layout.cell.height }
}

/**
 * Where to put nodes that appeared while re-layout is deferred (a node is selected or being dragged):
 * below the lowest node of the same kind, so nothing that is already on screen moves.
 */
export function placeNewNodes(
  nodes: readonly WorkNode[],
  positions: Readonly<Record<string, Position>>,
): Record<string, Position> {
  const next: Record<string, Position> = { ...positions }
  const left = new Map<WorkNodeKind, number>()
  const bottom = new Map<WorkNodeKind, number>()
  const height = (kind: WorkNodeKind) => (isCanvasKind(kind) ? NODE_SIZE[kind].height : NODE_SIZE.task.height)
  for (const node of nodes) {
    const at = positions[node.id]
    if (!at) continue
    left.set(node.kind, Math.min(left.get(node.kind) ?? at.x, at.x))
    bottom.set(node.kind, Math.max(bottom.get(node.kind) ?? 0, at.y + height(node.kind)))
  }
  for (const node of nodes) {
    if (next[node.id]) continue
    const y = (bottom.get(node.kind) ?? 0) + ROW_GAP
    next[node.id] = { x: left.get(node.kind) ?? (isCanvasKind(node.kind) ? MARGIN : HEAD_X), y }
    bottom.set(node.kind, y + height(node.kind))
  }
  return next
}
