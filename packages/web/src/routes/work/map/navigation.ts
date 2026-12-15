/** Navigation and focus use the same adjacency index. Panning never rebuilds it. */
import type { WorkEdge } from '@ratchet-ui/shared'
import { appendTo } from '../../../lib/group.ts'
import { HEAD_X, type Position } from './layout.ts'

type Adjacency = {
  out: Map<string, string[]>
  in: Map<string, string[]>
  story: Map<string, string[]>
}

export function adjacency(edges: readonly WorkEdge[]): Adjacency {
  const graph: Adjacency = { out: new Map(), in: new Map(), story: new Map() }
  for (const { kind, from, to } of edges) {
    appendTo(graph.out, from, to)
    appendTo(graph.in, to, from)
    if (kind === 'try-of' || kind === 'accepted-as') appendTo(graph.story, from, to)
  }
  return graph
}

/** Show direct neighbors, then follow only the selected task's own tries and accepted versions. */
export function connectedTo(id: string, graph: Adjacency): Set<string> {
  const result = new Set([id, ...(graph.in.get(id) ?? []), ...(graph.out.get(id) ?? [])])
  // Traverse story edges separately. A neighboring task must not pull in all its attempts.
  const story = new Set([id])
  for (const current of story) {
    for (const next of graph.story.get(current) ?? []) {
      story.add(next)
      result.add(next)
    }
  }
  return result
}

export type Direction = 'left' | 'right' | 'up' | 'down'

/**
 * Keyboard movement on the map (WRK-1, UX-3). Right and left follow lines: right to the nearest task waiting for
 * this one, left to the nearest task it waits for, and from a task that waits for nothing to its requirement in
 * the rail (a band's head; right from a head goes to its tasks). Up and down move to the nearest item above or
 * below in the same column (the rail is one column; a task's tries and versions stand under it).
 */
export function moveFocus(
  from: string,
  direction: Direction,
  positions: Readonly<Record<string, Position>>,
  links: Adjacency,
): string | null {
  const here = positions[from]
  if (!here) return null
  const distance = (id: string) => {
    const p = positions[id] as Position
    return Math.abs(p.y - here.y) + Math.abs(p.x - here.x) / 4
  }
  const isHead = (id: string) => (positions[id] as Position).x === HEAD_X
  let candidates: string[]
  if (direction === 'right' || direction === 'left') {
    const { out, in: into } = links
    const linked = [...(out.get(from) ?? []), ...(into.get(from) ?? [])].filter((id) => positions[id])
    candidates = linked.filter((id) => {
      const p = positions[id] as Position
      return direction === 'right' ? p.x > here.x : p.x < here.x
    })
  } else {
    candidates = Object.keys(positions).filter((id) => {
      const p = positions[id] as Position
      if (id === from || Math.abs(p.x - here.x) > 1) return false
      return direction === 'down' ? p.y > here.y : p.y < here.y
    })
  }
  // Along lines first; a head only when no line leads that way.
  const rank = (id: string) => (direction === 'left' && isHead(id) ? 1 : 0)
  candidates.sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b) || (a < b ? -1 : 1))
  return candidates[0] ?? null
}
