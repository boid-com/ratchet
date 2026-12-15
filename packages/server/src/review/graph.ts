/**
 * The work graph behind the map (PRODUCT WRK-1, ARCHITECTURE §5.3, RULINGS 17).
 *
 * A pure function of Ratchet's records: task records, the approved discovery plan or the mission's
 * requirements, and what is running now. Requirement links are resolved with Ratchet's own rule
 * (`discovery.mjs:requirementTrace`): a link names a requirement id, or an acceptance label (`R09-03`) that
 * belongs to exactly one requirement; with discovery, only requirements of the task's element count.
 * Tasks with no resolved link hang under "Not mapped". Dependencies are drawn transitively reduced.
 */
import {
  type CommitNode,
  type ElementNode,
  type RequirementNode,
  type TaskNode,
  type TryNode,
  transitiveReduction,
  type WorkEdge,
  type WorkEdgeKind,
  type WorkGraph,
  type WorkNode,
  workEdgeId,
  workNodeId,
} from '@ratchet-ui/shared'

import type { GraphInput, GraphTask } from './graph-input.ts'
import { chooseGrouping, linkResolver, requirementLabels } from './graph-requirements.ts'

export type { GraphAttempt, GraphElement, GraphInput, GraphRequirement, GraphTask } from './graph-input.ts'
export { requirementLabels, requirementTrace } from './graph-requirements.ts'
export { transitiveReduction }

/** Running tries guidance has reached (`<taskId>/<n>`), from the tasks' summaries (GDN-5). */
export function guidedRunning(
  tasks: readonly { id: string; running: { n: number; steered?: boolean | undefined } | null }[],
): Set<string> {
  return new Set(tasks.flatMap((t) => (t.running?.steered === true ? [`${t.id}/${t.running.n}`] : [])))
}

const FINISHED = new Set(['accepted', 'merged', 'satisfied'])
const WITHDRAWN = new Set(['rejected', 'superseded'])
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const commitOrNull = (value: string | null | undefined): string | null =>
  typeof value === 'string' && COMMIT_ID.test(value) ? value : null
const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** The try that produced an accepted commit: same commit, else the last accepted try. */
function acceptedTry(task: GraphTask, sha: string): number | null {
  const attempts = task.attempts ?? []
  const exact = attempts.find((a) => a.commit === sha)
  if (exact) return exact.n
  return attempts.findLast((a) => a.outcome === 'accepted')?.n ?? null
}

function compareTasks(a: GraphTask, b: GraphTask): number {
  const ca = a.createdAt ?? ''
  const cb = b.createdAt ?? ''
  if (ca !== cb) return ca < cb ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function buildWorkGraph(input: GraphInput): WorkGraph {
  const grouping = chooseGrouping(input)
  const resolve = linkResolver(grouping)
  const tasks = [...input.tasks].sort(compareTasks)
  const taskIds = new Set(tasks.map((t) => t.id))

  const nodes: WorkNode[] = []
  const edges: WorkEdge[] = []
  const edgeIds = new Set<string>()
  const addEdge = (kind: WorkEdgeKind, from: string, to: string) => {
    const id = workEdgeId(kind, from, to)
    if (edgeIds.has(id)) return
    edgeIds.add(id)
    edges.push({ id, kind, from, to })
  }

  // Requirements and the elements that cover them.
  const links = new Map(tasks.map((task) => [task.id, resolve(task)]))
  const requirementNodes = new Map<string, RequirementNode>()
  const labels = requirementLabels(grouping.requirements)
  for (const r of grouping.requirements) {
    const node: RequirementNode = {
      id: workNodeId.requirement(r.id),
      kind: 'requirement',
      requirementId: r.id,
      label: labels.get(r.id) ?? r.id,
      source: r.source ?? '',
      disposition: r.disposition === 'optional' || r.disposition === 'excluded' ? r.disposition : 'required',
      acceptanceCount: r.acceptance?.length ?? 0,
      finished: 0,
      open: 0,
      elements: [],
    }
    requirementNodes.set(r.id, node)
  }
  for (const element of grouping.elements) {
    const node: ElementNode = {
      id: workNodeId.element(element.id),
      kind: 'element',
      elementId: element.id,
      title: element.title ?? element.id,
      required: element.required === true,
      reviewState: input.elementStates?.[element.id] ?? null,
    }
    nodes.push(node)
    for (const id of new Set(element.requirements)) {
      const requirement = requirementNodes.get(id)
      if (!requirement) continue
      requirement.elements.push(element.id)
      addEdge('covers', node.id, requirement.id)
    }
  }
  nodes.push(...requirementNodes.values())

  // Not mapped: non-withdrawn tasks without a resolved link (Ratchet's `unlinked`), finished and open.
  let finishedUnmapped = 0
  let openUnmapped = 0
  for (const task of tasks) {
    if ((links.get(task.id)?.resolved.length ?? 0) !== 0 || WITHDRAWN.has(task.status ?? '')) continue
    if (FINISHED.has(task.status ?? '')) finishedUnmapped += 1
    else openUnmapped += 1
  }
  nodes.push({
    id: workNodeId.notMapped,
    kind: 'not-mapped',
    count: finishedUnmapped + openUnmapped,
    finished: finishedUnmapped,
    open: openUnmapped,
  })

  // Tasks, their tries and accepted commits.
  let tries = 0
  const commits = new Map<string, CommitNode>()
  const tryNodes: TryNode[] = []
  const recorded: [string, string][] = []
  let dangling = 0
  for (const task of tasks) {
    const status = task.status ?? 'unknown'
    const withdrawn = WITHDRAWN.has(status)
    const { resolved, unresolved } = links.get(task.id) ?? { resolved: [], unresolved: [] }
    const attempts = [...(task.attempts ?? [])]
      .filter((a) => Number.isInteger(a.n) && a.n >= 1)
      .sort((a, b) => a.n - b.n)
    const lease = task.lease
    const leased =
      status === 'running' && lease && Number.isInteger(lease.attempt) && (lease.attempt as number) >= 1
        ? (lease.attempt as number)
        : null
    const runningTry = leased ?? attempts.find((a) => a.running === true)?.n ?? null
    // A lease can appear one refresh before its attempt record. Count that try
    // exactly once in the task, the map and the guidance indicator.
    const live = runningTry === null ? undefined : attempts.find((a) => a.n === runningTry)
    const missingTry = runningTry !== null && !live
    const last = attempts.findLast((a) => a.running !== true && !(a.n === runningTry && !a.outcome))
    const steered = (n: number, recorded: boolean | null | undefined) =>
      recorded === true || (n === runningTry && input.guidedRunning?.has(`${task.id}/${n}`) === true)
    const guidedTries =
      attempts.filter((a) => steered(a.n, a.steered)).length + (missingTry && steered(runningTry, false) ? 1 : 0)
    const deps: string[] = []
    for (const dep of new Set(task.deps)) {
      if (dep === task.id) continue
      if (!taskIds.has(dep)) {
        dangling++
        continue
      }
      deps.push(dep)
      recorded.push([dep, task.id])
    }
    const node: TaskNode = {
      id: workNodeId.task(task.id),
      kind: 'task',
      taskId: task.id,
      title: task.title ?? task.id,
      status,
      statusReason: stringOrNull(task.statusReason),
      priority: typeof task.priority === 'number' && Number.isFinite(task.priority) ? task.priority : 100,
      tries: attempts.length + (missingTry ? 1 : 0),
      guidedTries,
      lastOutcome: stringOrNull(last?.outcome),
      runningTry,
      runningGuided: runningTry !== null && steered(runningTry, live?.steered),
      flags: [...(task.flags ?? [])],
      withdrawn,
      element: stringOrNull(task.element),
      requirementIds: resolved,
      unresolvedLinks: unresolved,
      deps,
      acceptedCommit: commitOrNull(task.accepted?.commit),
      updatedAt: stringOrNull(task.updatedAt),
    }
    nodes.push(node)

    for (const id of resolved) {
      addEdge('serves', workNodeId.requirement(id), node.id)
      const requirement = requirementNodes.get(id)
      if (requirement && !withdrawn) {
        if (FINISHED.has(status)) requirement.finished += 1
        else requirement.open += 1
      }
    }
    if (resolved.length === 0) addEdge('serves', workNodeId.notMapped, node.id)

    for (const attempt of attempts) {
      const running = attempt.running === true || (attempt.n === runningTry && !attempt.outcome)
      tryNodes.push({
        id: workNodeId.try(task.id, attempt.n),
        kind: 'try',
        taskId: task.id,
        n: attempt.n,
        outcome: running ? null : stringOrNull(attempt.outcome),
        running,
        steered: steered(attempt.n, attempt.steered),
        runner:
          stringOrNull(attempt.runner) ??
          (running ? (input.runningRunners?.[`${task.id}/${attempt.n}`] ?? null) : null),
        startedAt: stringOrNull(attempt.startedAt),
        endedAt: stringOrNull(attempt.endedAt),
        commit: commitOrNull(attempt.commit),
      })
      addEdge('try-of', node.id, workNodeId.try(task.id, attempt.n))
      const reverted = attempt.reverted
      const sha = commitOrNull(attempt.commit)
      if (reverted && sha) {
        commits.set(sha, {
          id: workNodeId.commit(sha),
          kind: 'commit',
          sha,
          taskId: task.id,
          attempt: attempt.n,
          acceptedAt: stringOrNull(attempt.endedAt),
          receipt: null,
          takenOut: {
            batch: Number.isInteger(reverted.batch) ? (reverted.batch as number) : null,
            at: stringOrNull(reverted.at),
          },
        })
        addEdge('accepted-as', workNodeId.try(task.id, attempt.n), workNodeId.commit(sha))
      }
    }
    if (missingTry) {
      tryNodes.push({
        id: workNodeId.try(task.id, runningTry),
        kind: 'try',
        taskId: task.id,
        n: runningTry,
        outcome: null,
        running: true,
        steered: steered(runningTry, false),
        runner: input.runningRunners?.[`${task.id}/${runningTry}`] ?? null,
        startedAt: stringOrNull(lease?.startedAt),
        endedAt: null,
        commit: null,
      })
      addEdge('try-of', node.id, workNodeId.try(task.id, runningTry))
    }
    tries += node.tries

    const sha = commitOrNull(task.accepted?.commit)
    if (sha) {
      const n = acceptedTry(task, sha)
      commits.set(sha, {
        id: workNodeId.commit(sha),
        kind: 'commit',
        sha,
        taskId: task.id,
        attempt: n,
        acceptedAt: stringOrNull(task.accepted?.at),
        receipt: stringOrNull(task.accepted?.receipt),
        takenOut: null,
      })
      addEdge('accepted-as', n !== null ? workNodeId.try(task.id, n) : node.id, workNodeId.commit(sha))
    }

    const replacement = task.replacementTaskId
    if (typeof replacement === 'string' && taskIds.has(replacement)) {
      addEdge('replaced-by', node.id, workNodeId.task(replacement))
    }
  }
  nodes.push(...tryNodes, ...commits.values())

  // Dependencies: recorded pairs, then the transitive reduction is what is drawn.
  const reduced = transitiveReduction(recorded)
  for (const [from, to] of reduced) addEdge('depends-on', workNodeId.task(from), workNodeId.task(to))

  return {
    grouping: grouping.kind,
    nodes,
    edges,
    stats: {
      tasks: tasks.length,
      requirements: requirementNodes.size,
      notMapped: finishedUnmapped + openUnmapped,
      tries,
      commits: commits.size,
      dependencyEdges: recorded.length,
      reducedDependencyEdges: reduced.length,
      danglingDependencies: dangling,
    },
    at: input.at,
  }
}
