import type { WorkGrouping } from '@ratchet-ui/shared'
import type { GraphElement, GraphInput, GraphRequirement, GraphTask } from './graph-input.ts'

const LABEL = /^([A-Za-z0-9_-]{1,64}):\s/

interface Grouping {
  kind: WorkGrouping
  requirements: GraphRequirement[]
  elements: GraphElement[]
}

export function chooseGrouping(input: Pick<GraphInput, 'discovery' | 'missionRequirements'>): Grouping {
  const approved = input.discovery
  if (approved && (approved.requirements?.length ?? 0) > 0) {
    return {
      kind: 'discovery',
      requirements: [...(approved.requirements ?? [])],
      elements: [...(approved.elements ?? [])],
    }
  }
  const mission = input.missionRequirements
  if (mission && Object.keys(mission).length > 0) {
    return { kind: 'mission', requirements: Object.entries(mission).map(([id, r]) => ({ id, ...r })), elements: [] }
  }
  return { kind: 'none', requirements: [], elements: [] }
}

/**
 * Ratchet's label rule: an acceptance statement starting `LABEL: ` names a sub-item of its requirement.
 * A label that is also a requirement id is ignored; a label used by two requirements resolves to nothing.
 */
function labelParents(requirements: readonly GraphRequirement[], ids: ReadonlySet<string>): Map<string, string | null> {
  const parents = new Map<string, string | null>()
  for (const requirement of requirements) {
    for (const statement of requirement.acceptance ?? []) {
      const label = LABEL.exec(statement)?.[1]
      if (!label || ids.has(label)) continue
      if (parents.has(label) && parents.get(label) !== requirement.id) parents.set(label, null)
      else parents.set(label, requirement.id)
    }
  }
  return parents
}

/**
 * A run may contain thousands of tasks. Build membership tables once for this
 * plan so that resolving each task costs only the number of links it names.
 * The first element with a given id wins, as it did in the ordered plan.
 */
export function linkResolver(grouping: Grouping) {
  const ids = new Set(grouping.requirements.map((r) => r.id))
  const parents = labelParents(grouping.requirements, ids)
  const allowed = new Map<string, Set<string>>()
  for (const e of grouping.elements) {
    if (!allowed.has(e.id)) allowed.set(e.id, new Set(e.requirements))
  }
  return (task: Pick<GraphTask, 'element' | 'requirements'>) => {
    const element = task.element == null ? undefined : allowed.get(task.element)
    const resolved = new Set<string>()
    const unresolved = new Set<string>()
    for (const link of task.requirements ?? []) {
      const id = ids.has(link) ? link : parents.get(link)
      if (id != null && (grouping.kind !== 'discovery' || element?.has(id))) resolved.add(id)
      else unresolved.add(link)
    }
    return { resolved: [...resolved], unresolved: [...unresolved] }
  }
}

/**
 * Ratchet's requirement trace for one task at a time (`requirementTrace`, RULINGS 17): the requirement ids
 * it counts under, empty when it is not mapped. Null when the project has no requirements to map to (no
 * approved plan, no mission); Ratchet then reports by the goal's areas.
 */
export function requirementTrace(
  plan: Pick<GraphInput, 'discovery' | 'missionRequirements'>,
): ((task: Pick<GraphTask, 'id' | 'element' | 'requirements'>) => string[]) | null {
  const grouping = chooseGrouping(plan)
  if (grouping.kind === 'none') return null
  const resolve = linkResolver(grouping)
  return (task) => resolve(task).resolved
}

const LABEL_MAX = 90

/**
 * A short label for each requirement (PRODUCT P1: words first). Its source quote, when that quote is not
 * shared with another requirement and is not a shouted heading; otherwise its first acceptance statement
 * without the `R04-01:` prefix. Cut at a word near 90 characters.
 */
export function requirementLabels(requirements: readonly GraphRequirement[]): Map<string, string> {
  const shared = new Map<string, number>()
  for (const r of requirements) {
    const source = (r.source ?? '').trim()
    shared.set(source, (shared.get(source) ?? 0) + 1)
  }
  const cut = (text: string) => {
    const flat = text.replace(/\s+/g, ' ').trim()
    if (flat.length <= LABEL_MAX) return flat
    const at = flat.lastIndexOf(' ', LABEL_MAX)
    return `${flat.slice(0, at > LABEL_MAX / 2 ? at : LABEL_MAX)}…`
  }
  const labels = new Map<string, string>()
  for (const r of requirements) {
    const source = (r.source ?? '').trim()
    const heading = source === source.toUpperCase() && /[A-Z]/.test(source)
    const first = (r.acceptance ?? [])[0]?.replace(LABEL, '').trim() ?? ''
    labels.set(r.id, cut(source && !heading && shared.get(source) === 1 ? source : first || source || r.id))
  }
  return labels
}
