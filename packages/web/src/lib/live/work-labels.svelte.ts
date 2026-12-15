/**
 * Words for requirement and element ids (R07 → "the player can cross moving logs…"), from lane E's work
 * graph (`GET /api/projects/:p/graph`): a requirement's label as the work map shows it, an element's title. Read once per
 * project; only the fields needed are read, so the graph's own shape can grow freely.
 */
import * as v from 'valibot'
import { ApiError, api } from './api.ts'

const GraphSchema = v.object({
  nodes: v.array(
    v.looseObject({
      kind: v.string(),
      requirementId: v.optional(v.string()),
      label: v.optional(v.string()),
      elementId: v.optional(v.string()),
      title: v.optional(v.string()),
    }),
  ),
})

export interface WorkLabels {
  /** The words for an id, or null when none are known. */
  label(id: string): string | null
}

/** The first sentence or line of a quote, at most `max` characters. */
export function shortLabel(text: string, max = 70): string {
  const first = text.trim().split(/\n|(?<=[.!?])\s/)[0] ?? ''
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first
}

/** Waits before asking again for a graph that could not be read (the server restarting, say). */
const RETRY_MS = [5_000, 15_000, 60_000]

export function useWorkLabels(projectId: () => string | null): WorkLabels {
  let labels = $state.raw<Map<string, string>>(new Map())
  $effect(() => {
    const id = projectId()
    labels = new Map()
    if (id === null) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = (attempt: number): void => {
      api
        .get(`/api/projects/${encodeURIComponent(id)}/graph`, GraphSchema, controller.signal)
        .then((graph) => {
          const next = new Map<string, string>()
          for (const node of graph.nodes) {
            if (node.kind === 'requirement' && node.requirementId && node.label)
              next.set(node.requirementId, node.label)
            if (node.kind === 'element' && node.elementId && node.title) next.set(node.elementId, node.title)
          }
          labels = next
        })
        .catch((error: unknown) => {
          // Meanwhile the ids stand alone; a page left open gets its words once the graph can be read again.
          if (error instanceof DOMException && error.name === 'AbortError') return
          // A project without a work graph has none to wait for.
          if (error instanceof ApiError && error.code === 'not_found') return
          const wait = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] as number
          timer = setTimeout(() => read(attempt + 1), wait)
        })
    }
    read(0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  })
  return {
    label: (id) => labels.get(id) ?? null,
  }
}
