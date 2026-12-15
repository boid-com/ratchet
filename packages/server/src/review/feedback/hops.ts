/**
 * A feedback item's life after it was routed (REV-6), read from what Ratchet recorded; nothing is stored
 * about it but the routing command's id:
 *
 * - task guidance: the guidance id `ratchet task tell` answered with; `guidance.delivered` (to a running
 *   worker) or `guidance.briefed` (in the brief of try N); then the accept of that try or a later one.
 * - planner guidance: the first plan after the item was received whose prompt (`plans/<n>/planner.prompt.md`) carries the
 *   item's id, and the tasks that plan made (`plans/<n>/result.json`); then the first of them accepted.
 * - a directive (lessons): the first brief written after the item was received that carries its id; then that try's
 *   accept.
 * - a discovery change request: routed (the review reopens; the discovery page follows it).
 */
import {
  type Command,
  type Feedback,
  type FeedbackHop,
  type JournalEvent,
  PENDING_COMMAND_STATES,
} from '@ratchet-ui/shared'

export interface StoredFeedback {
  id: string
  projectId: string
  anchor: Feedback['anchor']
  text: string
  message: string
  author: string
  createdAt: string
  proposedRoute: Feedback['proposedRoute']
  route: Feedback['route']
  commandId: string | null
}

export interface HopFacts {
  /** The routing command as lane D's queue has it, or null when it is not known. */
  command: Command | null
  /** Journal events of one type, oldest first. */
  events(type: string): readonly JournalEvent[]
  /** A file of the state directory (a path relative to it), or null. */
  readText(path: string): Promise<string | null>
}

const PENDING: ReadonlySet<string> = new Set(PENDING_COMMAND_STATES)
const hop = (h: Partial<FeedbackHop> & Pick<FeedbackHop, 'hop' | 'at'>): FeedbackHop => ({
  taskId: null,
  attempt: null,
  plan: null,
  commit: null,
  commandId: null,
  ...h,
})
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The first accept of `taskId` at try `attempt` or later. */
function acceptOf(facts: HopFacts, taskId: string, attempt: number): FeedbackHop | null {
  for (const e of facts.events('integrate.result')) {
    const n = int(e.attempt)
    const to = str(e.to)
    if (e.taskId === taskId && n !== null && n >= attempt && to)
      return hop({ hop: 'accepted', at: e.ts, taskId, attempt: n, commit: to })
  }
  return null
}

export async function feedbackView(item: StoredFeedback, facts: HopFacts): Promise<Feedback> {
  const hops: FeedbackHop[] = [hop({ hop: 'received', at: item.createdAt })]
  const view = (state: Feedback['state'], tasks: string[] = [], problem: string | null = null): Feedback => ({
    id: item.id,
    anchor: item.anchor,
    text: item.text,
    message: item.message,
    author: item.author,
    createdAt: item.createdAt,
    proposedRoute: item.proposedRoute,
    route: item.route,
    commandId: item.commandId,
    state,
    hops,
    tasks,
    problem,
  })
  const command = facts.command
  if (item.route === null || item.commandId === null || command === null || PENDING.has(command.state))
    return view('received')
  // A plan that ran read the guidance even when it came to nothing (Ratchet then answers "no").
  const planRan =
    item.route.kind === 'planner-guidance' && (command.result?.document as { ran?: unknown } | null)?.ran === true
  if (command.state !== 'done' || (command.result?.outcome !== 'ok' && !planRan))
    return view('failed', [], command.result?.message ?? `the command ended ${command.state}`)
  const routedAt = command.finishedAt ?? command.createdAt
  hops.push(hop({ hop: 'routed', at: routedAt, commandId: command.id }))
  const route = item.route

  if (route.kind === 'task-guidance') {
    const guidanceId = str((command.result?.document as { guidanceId?: unknown } | null)?.guidanceId)
    let attempt: number | null = null
    for (const e of [...facts.events('guidance.delivered'), ...facts.events('guidance.briefed')].sort(
      (a, b) => a.seq - b.seq,
    )) {
      const ids = Array.isArray(e.guidanceIds) ? e.guidanceIds : [e.guidanceId]
      if (e.taskId !== route.taskId || guidanceId === null || !ids.includes(guidanceId)) continue
      attempt = int(e.attempt)
      if (attempt !== null) {
        hops.push(hop({ hop: 'in-brief', at: e.ts, taskId: route.taskId, attempt }))
        break
      }
    }
    if (attempt === null) return view('routed', [route.taskId])
    const accepted = acceptOf(facts, route.taskId, attempt)
    if (!accepted) return view('in-brief', [route.taskId])
    hops.push(accepted)
    return view('accepted', [route.taskId])
  }

  if (route.kind === 'planner-guidance') {
    for (const e of facts.events('plan.result')) {
      const n = int(e.n)
      if (n === null || e.ts < item.createdAt) continue
      const prompt = await facts.readText(`plans/${n}/planner.prompt.md`)
      if (!prompt?.includes(item.id)) continue
      hops.push(hop({ hop: 'in-plan', at: e.ts, plan: n }))
      let tasks: string[] = []
      try {
        const result = JSON.parse((await facts.readText(`plans/${n}/result.json`)) ?? '{}') as {
          tasks?: { taskId?: unknown; admitted?: unknown }[]
        }
        tasks = (result.tasks ?? []).flatMap((t) =>
          typeof t.taskId === 'string' && SAFE_ID.test(t.taskId) && t.admitted === true ? [t.taskId] : [],
        )
      } catch {
        tasks = []
      }
      const accepted = tasks
        .map((taskId) => acceptOf(facts, taskId, 1))
        .filter((h): h is FeedbackHop => h !== null)
        .sort((a, b) => a.at.localeCompare(b.at))[0]
      if (!accepted) return view('in-plan', tasks)
      hops.push(accepted)
      return view('accepted', tasks)
    }
    return view('routed')
  }

  if (route.kind === 'directive') {
    for (const e of facts.events('attempt.start')) {
      const taskId = str(e.taskId)
      const attempt = int(e.attempt)
      if (taskId === null || !SAFE_ID.test(taskId) || attempt === null || e.ts < item.createdAt) continue
      const brief = await facts.readText(`evidence/${taskId}/${attempt}/brief.md`)
      if (!brief?.includes(item.id)) continue
      hops.push(hop({ hop: 'in-brief', at: e.ts, taskId, attempt }))
      const accepted = acceptOf(facts, taskId, attempt)
      if (!accepted || accepted.attempt !== attempt) return view('in-brief', [taskId])
      hops.push(accepted)
      return view('accepted', [taskId])
    }
    return view('routed')
  }

  return view('routed')
}
