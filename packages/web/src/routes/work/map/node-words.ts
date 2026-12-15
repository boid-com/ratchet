import type { WorkNode } from '@ratchet-ui/shared'

/** Labels for accessible navigation, tooltips, and map rail headers. */
export const titleOf = (n: WorkNode): string => {
  switch (n.kind) {
    case 'task':
      return `${n.taskId} · ${n.title}`
    case 'requirement':
      return `Requirement ${n.requirementId}`
    case 'element':
      return n.title
    case 'not-mapped':
      return 'Not mapped'
    case 'try':
      return `Try ${n.n} of ${n.taskId}`
    case 'commit':
      return `Version ${n.sha.slice(0, 8)}`
  }
}

export const headWords = (n: WorkNode) => {
  if (n.kind === 'requirement' || n.kind === 'not-mapped') {
    // What is open first; a count of none is left out.
    if (n.finished + n.open === 0) return 'no task yet'
    if (n.open === 0) return `${n.finished} done`
    return n.finished === 0 ? `${n.open} open` : `${n.open} open · ${n.finished} done`
  }
  return ''
}
export const headLabel = (n: WorkNode, selected: string | null): string => {
  if (n.kind === 'requirement') {
    const words = n.finished + n.open === 0 ? 'no task yet' : `${n.finished} done, ${n.open} open`
    return `Requirement ${n.requirementId}: ${n.label}, ${words}${n.id === selected ? ', selected' : ''}`
  }
  if (n.kind === 'not-mapped')
    return `Not mapped, tasks that name no requirement: ${n.finished} done, ${n.open} open${n.id === selected ? ', selected' : ''}`
  if (n.kind === 'element') return `Element ${n.title}${n.id === selected ? ', selected' : ''}`
  return ''
}
