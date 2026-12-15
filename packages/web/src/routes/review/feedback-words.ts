/** Feedback in words (REV-5, REV-6): where an item goes, and where it has got to. */
import type { Feedback, FeedbackAnchor, FeedbackHop, FeedbackRoute } from '@ratchet-ui/shared'
import type { Tone } from '../../lib/ui/tone.ts'

const short = (commit: string | null) => (commit ? commit.slice(0, 8) : '')

/** The choices a person has for an item, in order: the proposal first, then the others that apply. */
export function routeChoices(
  item: Pick<Feedback, 'proposedRoute' | 'anchor'>,
  discovery: { element: string; presentation: string } | null,
): FeedbackRoute[] {
  const proposed = item.proposedRoute
  const commit =
    proposed.kind === 'planner-guidance'
      ? proposed.commit
      : item.anchor.kind === 'preview' || item.anchor.kind === 'commit'
        ? item.anchor.commit
        : null
  const choices: FeedbackRoute[] = [proposed]
  if (proposed.kind !== 'planner-guidance') choices.push({ kind: 'planner-guidance', commit })
  choices.push({ kind: 'directive' })
  // A formal change request is offered only where a reviewed element is shown, never proposed (ruling 21).
  if (discovery) choices.push({ kind: 'discovery-change', ...discovery })
  return choices
}

export function routeWords(route: FeedbackRoute): { label: string; detail: string } {
  switch (route.kind) {
    case 'task-guidance':
      return {
        label: `Guidance for task ${route.taskId}`,
        detail: 'Its next try reads it; a worker running it now reads it at its next step.',
      }
    case 'planner-guidance':
      return {
        label: 'Guidance for the planner',
        detail: `Runs the planner now with your words${route.commit ? ` about version ${short(route.commit)}` : ''}, as a hypothesis, not a requirement change.`,
      }
    case 'directive':
      return { label: 'A lesson for every worker', detail: 'Every later worker brief includes it.' }
    case 'discovery-change':
      return {
        label: `A formal change request on ${route.element}`,
        detail:
          'Reopens the review of this element: everything that depends on it is held back until you accept a new preview of it.',
      }
  }
}

export const sameRoute = (a: FeedbackRoute, b: FeedbackRoute) => JSON.stringify(a) === JSON.stringify(b)

export function anchorLabel(anchor: FeedbackAnchor, previewLabel?: string): string {
  switch (anchor.kind) {
    case 'task':
      return `task ${anchor.taskId}`
    case 'requirement':
      return `requirement ${anchor.requirementId}`
    case 'commit':
      return `version ${short(anchor.commit)}`
    case 'preview': {
      const where = [
        anchor.time !== null ? `at ${anchor.time.toFixed(1)} s` : '',
        anchor.region !== null ? 'an area of it' : '',
      ].filter(Boolean)
      return `${previewLabel ?? 'the preview'}${where.length ? ` (${where.join(', ')})` : ''}`
    }
  }
}

/** One hop in words. */
export function hopWords(hop: FeedbackHop): string {
  switch (hop.hop) {
    case 'received':
      return 'Received'
    case 'routed':
      return 'Sent'
    case 'in-brief':
      return `In the brief of ${hop.taskId}, try ${hop.attempt}`
    case 'in-plan':
      return `Read by plan ${hop.plan}`
    case 'accepted':
      return `Accepted in ${short(hop.commit)}${hop.taskId ? ` (${hop.taskId})` : ''}`
  }
}

/** Where an item is now, short enough for a pin. */
export function stateWords(item: Feedback): { label: string; tone: Tone } {
  if (item.state === 'failed') return { label: 'Not sent', tone: 'bad' }
  if (item.route === null) return { label: 'Not sent yet', tone: 'wait' }
  const last = item.hops.at(-1)
  if (!last || last.hop === 'received') return { label: 'Sending', tone: 'run' }
  if (last.hop === 'accepted') return { label: hopWords(last), tone: 'ok' }
  return { label: hopWords(last), tone: 'run' }
}
