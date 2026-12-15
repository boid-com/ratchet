/**
 * Where the open tasks' ids stand at the whole-map scale (UX §5.3), in screen pixels. Each id goes beside its tile
 * where that covers no tile, reference or other id (right, left, above, below, then the corners). Where none of
 * those is free, it is set off into the nearest free place within reach, with a short leader that crosses no tile,
 * id or other leader. Where there is none, the id is left out (the tip still tells).
 */

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

/** A short line from a tile to the id set off from it. */
export interface Leader {
  from: Point
  to: Point
}

export interface LabelTask {
  id: string
  text: string
  tone: string
  /** The task's tile on screen. */
  tile: Box
}

export interface IdLabel {
  id: string
  text: string
  tone: string
  x: number
  y: number
  w: number
  /** Set when the id stands away from its tile. */
  leader: Leader | null
}

const LABEL_HEIGHT = 17
/** How far from its tile's centre a set-off id may stand: a short leader, not a long one. */
export const LEADER_REACH = 90
const GRID = 3

/** The places a set-off id is tried at, as offsets of its centre from the tile's, nearest first. */
const OFFSETS: readonly Point[] = (() => {
  const out: (Point & { d: number })[] = []
  for (let x = -LEADER_REACH; x <= LEADER_REACH; x += GRID)
    for (let y = -LEADER_REACH; y <= LEADER_REACH; y += GRID) {
      const d = Math.hypot(x, y)
      if (d <= LEADER_REACH) out.push({ x, y, d })
    }
  return out.sort((a, b) => a.d - b.d)
})()

export const labelWidth = (text: string): number => 10 + text.length * 7.2

export const meets = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const centre = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })

/** Where the line from the centre of `a` towards the centre of `b` leaves `a`. */
export function edgePoint(a: Box, b: Box): Point {
  const from = centre(a)
  const to = centre(b)
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (dx === 0 && dy === 0) return from
  const t = Math.min(dx === 0 ? Infinity : a.w / 2 / Math.abs(dx), dy === 0 ? Infinity : a.h / 2 / Math.abs(dy))
  return { x: from.x + dx * t, y: from.y + dy * t }
}

/** Whether the segment passes through the inside of the box (running along its edge does not count). */
export function crosses(line: Leader, box: Box): boolean {
  const { from, to } = line
  const dx = to.x - from.x
  const dy = to.y - from.y
  let low = 0
  let high = 1
  // Liang–Barsky: clip the segment against each side of the box.
  const sides: [number, number][] = [
    [-dx, from.x - box.x],
    [dx, box.x + box.w - from.x],
    [-dy, from.y - box.y],
    [dy, box.y + box.h - from.y],
  ]
  for (const [p, q] of sides) {
    if (p === 0) {
      if (q <= 0) return false
      continue
    }
    const t = q / p
    if (p < 0) low = Math.max(low, t)
    else high = Math.min(high, t)
    if (low >= high) return false
  }
  return high - low > 1e-6
}

/** Whether two segments cross or touch. */
export function segmentsMeet(a: Leader, b: Leader): boolean {
  const turn = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x))
  const d1 = turn(b.from, b.to, a.from)
  const d2 = turn(b.from, b.to, a.to)
  const d3 = turn(a.from, a.to, b.from)
  const d4 = turn(a.from, a.to, b.to)
  if (d1 !== d2 && d3 !== d4) return true
  const within = (p: Point, q: Point, r: Point) =>
    Math.min(p.x, q.x) <= r.x && r.x <= Math.max(p.x, q.x) && Math.min(p.y, q.y) <= r.y && r.y <= Math.max(p.y, q.y)
  return (
    (d1 === 0 && within(b.from, b.to, a.from)) ||
    (d2 === 0 && within(b.from, b.to, a.to)) ||
    (d3 === 0 && within(a.from, a.to, b.from)) ||
    (d4 === 0 && within(a.from, a.to, b.to))
  )
}

/** The places right beside a tile, in the order they are preferred. */
function besideSpots(own: Box, w: number): Box[] {
  const h = LABEL_HEIGHT
  return [
    { x: own.x + own.w + 3, y: own.y + own.h / 2 - h / 2, w, h },
    { x: own.x - w - 3, y: own.y + own.h / 2 - h / 2, w, h },
    { x: own.x + own.w / 2 - w / 2, y: own.y - h - 2, w, h },
    { x: own.x + own.w / 2 - w / 2, y: own.y + own.h + 2, w, h },
    { x: own.x + own.w + 2, y: own.y - h - 1, w, h },
    { x: own.x + own.w + 2, y: own.y + own.h + 1, w, h },
    { x: own.x - w - 2, y: own.y - h - 1, w, h },
    { x: own.x - w - 2, y: own.y + own.h + 1, w, h },
  ]
}

/**
 * Places the ids of `tasks` among `others` (every other tile and reference on screen) inside a view of this size.
 */
export function placeLabels(
  tasks: readonly LabelTask[],
  others: readonly Box[],
  view: { width: number; height: number },
): IdLabel[] {
  const inView = (b: Box) => b.x >= 0 && b.y >= 0 && b.x + b.w <= view.width && b.y + b.h <= view.height
  const obstacles = [...others, ...tasks.map((t) => t.tile)]
  const taken: Box[] = []
  const leaders: Leader[] = []
  const out: IdLabel[] = []
  const put = (task: LabelTask, box: Box, leader: Leader | null) => {
    taken.push(box)
    if (leader) leaders.push(leader)
    out.push({ id: task.id, text: task.text, tone: task.tone, x: box.x, y: box.y, w: box.w, leader })
  }

  // The tasks with the fewest free places beside them choose first, so one with room to spare does not take the
  // only place another had.
  const candidates = tasks
    .map((task) => ({
      task,
      spots: besideSpots(task.tile, labelWidth(task.text)).filter(
        (b) => inView(b) && !obstacles.some((o) => meets(o, b)),
      ),
    }))
    .sort((a, b) => a.spots.length - b.spots.length)
  const later: LabelTask[] = []
  for (const { task, spots } of candidates) {
    const spot = spots.find((b) => !taken.some((t) => meets(t, b)))
    if (spot) put(task, spot, null)
    else later.push(task)
  }

  for (const task of later) {
    const own = task.tile
    const w = labelWidth(task.text)
    const h = LABEL_HEIGHT
    const c = centre(own)
    const reach = {
      x: c.x - LEADER_REACH - w,
      y: c.y - LEADER_REACH - h,
      w: 2 * (LEADER_REACH + w),
      h: 2 * (LEADER_REACH + h),
    }
    const blocks = obstacles.filter((o) => o !== own && meets(o, reach))
    for (const offset of OFFSETS) {
      const box = { x: c.x + offset.x - w / 2, y: c.y + offset.y - h / 2, w, h }
      if (meets(box, own) || !inView(box) || blocks.some((o) => meets(o, box)) || taken.some((t) => meets(t, box)))
        continue
      const line = { from: edgePoint(own, box), to: edgePoint(box, own) }
      if (blocks.some((o) => crosses(line, o)) || taken.some((t) => crosses(line, t))) continue
      if (leaders.some((other) => segmentsMeet(line, other))) continue
      put(task, box, line)
      break
    }
  }
  return out
}
