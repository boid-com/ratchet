import { describe, expect, it } from 'vitest'
import {
  type Box,
  crosses,
  type IdLabel,
  type LabelTask,
  LEADER_REACH,
  labelWidth,
  meets,
  placeLabels,
  segmentsMeet,
} from '../../src/routes/work/map/labels.ts'

const VIEW = { width: 800, height: 600 }
const tile = (x: number, y: number): Box => ({ x, y, w: 24, h: 13 })
const task = (id: string, at: Box): LabelTask => ({ id, text: id, tone: 'wait', tile: at })
const boxOf = (label: IdLabel): Box => ({ x: label.x, y: label.y, w: label.w, h: 17 })

/** A block of finished tiles 28 px by 15 px apart, as the map packs a band's columns. */
function block(cols: number, rows: number, x0: number, y0: number, skip: (c: number, r: number) => boolean): Box[] {
  const out: Box[] = []
  for (let c = 0; c < cols; c++)
    for (let r = 0; r < rows; r++) if (!skip(c, r)) out.push(tile(x0 + c * 28, y0 + r * 15))
  return out
}

/** Every id covers no tile, no other id, and its leader crosses no tile, id or other leader. */
function expectNothingCovered(labels: IdLabel[], tasks: LabelTask[], others: Box[]) {
  const tiles = [...others, ...tasks.map((t) => t.tile)]
  for (const label of labels) {
    const box = boxOf(label)
    expect(
      tiles.some((t) => meets(t, box)),
      `${label.id} covers a tile`,
    ).toBe(false)
    for (const other of labels)
      if (other !== label) expect(meets(boxOf(other), box), `${label.id} covers ${other.id}`).toBe(false)
    if (!label.leader) continue
    const own = tasks.find((t) => t.id === label.id)?.tile
    for (const t of tiles)
      if (t !== own) expect(crosses(label.leader, t), `${label.id}'s leader crosses a tile`).toBe(false)
    for (const other of labels) {
      if (other === label) continue
      expect(crosses(label.leader, boxOf(other)), `${label.id}'s leader crosses ${other.id}`).toBe(false)
      if (other.leader) expect(segmentsMeet(label.leader, other.leader)).toBe(false)
    }
  }
}

describe('ids at the whole-map scale (UX §5.3, FU2 item 2)', () => {
  it('an open task with no free place beside it gets its id set off with a short leader that covers nothing', () => {
    // As at R07's frontier on the real run: tiles left, above, below and at the corners, rows 14 px apart, so an
    // id (17 px tall) beside the tile would cover one; the place one column to the right is empty.
    const others = [328, 356, 384].flatMap((x) =>
      [316, 330, 344].filter((y) => !(x === 356 && y === 330) && !(x === 384 && y === 330)).map((y) => tile(x, y)),
    )
    const open = task('T0097', tile(356, 330))
    const labels = placeLabels([open], others, VIEW)
    expect(labels).toHaveLength(1)
    const [label] = labels as [IdLabel]
    expect(label.leader).not.toBeNull()
    expect(Math.hypot(label.x + label.w / 2 - (356 + 12), label.y + 8.5 - (330 + 6.5))).toBeLessThanOrEqual(
      LEADER_REACH,
    )
    // The leader starts on the task's own tile.
    expect(label.leader?.from.x).toBeGreaterThanOrEqual(356)
    expect(label.leader?.from.x).toBeLessThanOrEqual(380)
    expectNothingCovered(labels, [open], others)
  })

  it('the task with fewer free places beside it chooses first, so both ids stand beside their tiles', () => {
    // A's only free place is to its right; B, below-right of it, would take that place first by plain order.
    const others = [tile(272, 200), tile(300, 185), tile(300, 215), ...block(3, 1, 300, 245, () => false)]
    const a = task('A1', tile(300, 200))
    const b = task('B1', tile(356, 215))
    const labels = placeLabels([b, a], others, VIEW)
    expect(labels.map((l) => l.id).sort()).toEqual(['A1', 'B1'])
    expect(labels.every((l) => l.leader === null)).toBe(true)
    expectNothingCovered(labels, [a, b], others)
  })

  it('leaves the id out when nothing within reach is free (the tip still tells)', () => {
    const others = block(15, 15, 200, 150, (c, r) => c === 7 && r === 7)
    const open = task('T1', tile(200 + 7 * 28, 150 + 7 * 15))
    expect(placeLabels([open], others, VIEW)).toEqual([])
  })

  it('keeps ids inside the view', () => {
    const open = task('T2', tile(800 - 24, 0))
    const [label] = placeLabels([open], [], VIEW) as [IdLabel]
    expect(label.x).toBeGreaterThanOrEqual(0)
    expect(label.x + labelWidth('T2')).toBeLessThanOrEqual(800)
    expect(label.y).toBeGreaterThanOrEqual(0)
  })
})

describe('leader geometry', () => {
  it('a segment crosses a box it passes through, not one it only runs along or misses', () => {
    const box = { x: 10, y: 10, w: 10, h: 10 }
    expect(crosses({ from: { x: 0, y: 15 }, to: { x: 30, y: 15 } }, box)).toBe(true)
    expect(crosses({ from: { x: 0, y: 10 }, to: { x: 30, y: 10 } }, box)).toBe(false)
    expect(crosses({ from: { x: 0, y: 0 }, to: { x: 5, y: 30 } }, box)).toBe(false)
    expect(crosses({ from: { x: 12, y: 12 }, to: { x: 14, y: 14 } }, box)).toBe(true)
  })

  it('two segments meet when they cross or touch', () => {
    const a = { from: { x: 0, y: 0 }, to: { x: 10, y: 10 } }
    expect(segmentsMeet(a, { from: { x: 0, y: 10 }, to: { x: 10, y: 0 } })).toBe(true)
    expect(segmentsMeet(a, { from: { x: 10, y: 10 }, to: { x: 20, y: 0 } })).toBe(true)
    expect(segmentsMeet(a, { from: { x: 0, y: 5 }, to: { x: 4, y: 9 } })).toBe(false)
  })
})
