/** Dependencies, priority and dispatch constraints over the caller’s ledger snapshot. */
import { runsAlone } from './areas.mjs'
import { approvalPolicy, projectAuthorized } from './authorization.mjs'
import { discoveryTaskProblems } from './discovery.mjs'
import { scopesOverlap } from './globs.mjs'
import { DEPENDENCY_DEAD, DEPENDENCY_DONE } from './task-fields.mjs'

/**
 * Index tasks by id.
 * @param {object[]} tasks
 * @returns {Map<string, object>}
 */
export function indexTasks(tasks) {
  return new Map(tasks.map((task) => [task.id, task]))
}

/**
 * The ids of the tasks that lie on a dependency cycle (a task that depends on itself is one).
 * Dependencies on tasks that do not exist are ignored here.
 * @param {object[]} tasks
 * @returns {Set<string>}
 */
export function tasksOnCycles(tasks) {
  const byId = indexTasks(tasks)
  // Keep the adjacency list on its DFS frame. Filtering it on every return from a
  // child makes one wide task quadratic in its number of prerequisites.
  const frameOf = (id) => ({ id, next: 0, deps: byId.get(id)?.deps ?? [] })
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const cyclic = new Set()
  let counter = 0
  // Tarjan's strongly connected components, iterative so a long chain cannot overflow the call stack.
  for (const root of byId.keys()) {
    if (index.has(root)) continue
    const work = [frameOf(root)]
    index.set(root, counter)
    low.set(root, counter)
    counter += 1
    stack.push(root)
    onStack.add(root)
    while (work.length > 0) {
      const frame = work.at(-1)
      const { deps } = frame
      if (frame.next < deps.length) {
        const dep = deps[frame.next]
        frame.next += 1
        if (!byId.has(dep)) continue
        if (!index.has(dep)) {
          index.set(dep, counter)
          low.set(dep, counter)
          counter += 1
          stack.push(dep)
          onStack.add(dep)
          work.push(frameOf(dep))
        } else if (onStack.has(dep)) {
          low.set(frame.id, Math.min(low.get(frame.id), index.get(dep)))
        }
        continue
      }
      work.pop()
      if (work.length > 0) low.set(work.at(-1).id, Math.min(low.get(work.at(-1).id), low.get(frame.id)))
      if (low.get(frame.id) !== index.get(frame.id)) continue
      const component = []
      for (;;) {
        const member = stack.pop()
        onStack.delete(member)
        component.push(member)
        if (member === frame.id) break
      }
      if (component.length > 1 || deps.includes(frame.id)) {
        for (const member of component) cyclic.add(member)
      }
    }
  }
  return cyclic
}

/**
 * What a task's dependencies mean for it (section 6.2).
 * @param {object} task
 * @param {Map<string, object>} byId every task, by id
 * @returns {{ state: 'met' | 'waiting' | 'dead', reason: string | null, waitingOn: string[] }} `met`: every
 *   dependency is accepted, merged or satisfied; `dead`: a dependency is rejected or superseded, and
 *   `reason` is `dependency-<status>` of the first such dependency; `waiting` otherwise
 */
export function dependencyState(task, byId) {
  const waitingOn = []
  for (const dep of task.deps) {
    let other = byId.get(dep)
    const seen = new Set()
    while (other?.status === 'superseded' && other.replacementTaskId) {
      if (seen.has(other.id)) return { state: 'dead', reason: 'dependency-superseded', waitingOn: [dep] }
      seen.add(other.id)
      other = byId.get(other.replacementTaskId)
    }
    if (other && DEPENDENCY_DEAD.includes(other.status)) return { state: 'dead', reason: `dependency-${other.status}`, waitingOn: [dep] }
    if (!other || !DEPENDENCY_DONE.includes(other.status)) waitingOn.push(other?.id ?? dep)
  }
  return waitingOn.length === 0 ? { state: 'met', reason: null, waitingOn } : { state: 'waiting', reason: null, waitingOn }
}

/**
 * Whether a task may be dispatched (section 6.2): status `ready`, every dependency done, and its entry
 * command, if it has one, passed on integration.
 * @param {object} task
 * @param {Map<string, object>} byId
 * @param {{ entry?: 'pass' | 'fail' | 'undetermined' | null }} [options] the state of the task's entry
 *   command on integration (ignored for a task without one)
 * @returns {boolean}
 */
export function isEligible(task, byId, { entry = null } = {}) {
  if (task.status !== 'ready') return false
  if (dependencyState(task, byId).state !== 'met') return false
  return task.entry === null || entry === 'pass'
}

/**
 * Whether a proposed task waits for a person's `ratchet task approve` by design (section 7.7): every proposal
 * under `plan.approval: "human"`, and under any approval a task the requirement auditor proposed (FLOW.md
 * F4.5). Under `"contract-gate"` any other proposed task is an admission an interruption cut short, which the
 * supervisor finishes itself.
 * @param {{ plan: { approval: string } }} config
 * @param {{ status: string, origin: string }} task
 * @returns {boolean}
 */
export function awaitsApproval(config, task) {
  return task.status === 'proposed' && (approvalPolicy(config, 'plan') === 'human' || (task.origin === 'auditor' && !projectAuthorized(config)))
}

/**
 * Tasks in dispatch order: by `priority` (lower first), then `createdAt`, then `id`.
 * @param {object[]} tasks
 * @returns {object[]} a sorted copy
 */
export function orderTasks(tasks) {
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  return [...tasks].sort((a, b) => a.priority - b.priority || compare(a.createdAt, b.createdAt) || compare(a.id, b.id))
}

/**
 * The `ready` tasks whose dependencies are done and that no park defers (FLOW.md F22), in dispatch order.
 * Their entry commands have not been looked at: the caller runs each task's `entry` on integration and
 * keeps those that pass.
 * @param {object[]} tasks every task of the ledger
 * @returns {object[]}
 */
export function dispatchCandidates(tasks, ctx = null) {
  const byId = indexTasks(tasks)
  return orderTasks(tasks.filter((task) => readyNow(task, byId) && (!ctx || discoveryTaskProblems(ctx, task, { dispatch: true }).length === 0)))
}

/**
 * FLOW.md F25.4: the `ready` tasks, unparked and with their dependencies done, that dispatch skips because the
 * task itself no longer fits the approved specification (it must be replanned), with what is wrong; a task
 * that waits for the client is not among them. In dispatch order.
 * @param {object} ctx
 * @param {object[]} tasks every task of the ledger
 * @returns {{ task: object, problems: string[] }[]}
 */
export function dispatchSkipped(ctx, tasks) {
  const byId = indexTasks(tasks)
  return orderTasks(tasks.filter((task) => readyNow(task, byId)))
    .map((task) => ({ task, problems: discoveryTaskProblems(ctx, task, { dispatch: true, waits: false }) }))
    .filter((entry) => entry.problems.length > 0)
}

/** A `ready` task that no park defers (FLOW.md F22) and whose dependencies are done. */
function readyNow(task, byId) {
  return task.status === 'ready' && task.parkedUntil === undefined && dependencyState(task, byId).state === 'met'
}

/**
 * Whether `task` depends on `other`, directly or through other tasks.
 * @param {object} task
 * @param {string} otherId
 * @param {Map<string, object>} byId
 * @returns {boolean}
 */
export function dependsOn(task, otherId, byId) {
  const seen = new Set()
  const pending = [...task.deps]
  while (pending.length > 0) {
    const id = pending.pop()
    if (id === otherId) return true
    if (seen.has(id)) continue
    seen.add(id)
    const entry = byId.get(id)
    if (entry?.replacementTaskId) pending.push(entry.replacementTaskId)
    pending.push(...(entry?.deps ?? []))
  }
  return false
}

/**
 * Pick the next batch (section 6.2). With `max` 1 it is the first eligible task. With `max` above 1 it
 * may hold several tasks, in order, as long as every task in it has a non-empty scope, no two scopes
 * overlap and none depends on another; a first task without a scope runs alone.
 *
 * With areas (FLOW.md F3.4, `wait` given) a task joins only when, beside the disjoint-scope rule (kept for every
 * pair), `wait(task, batch)` finds nothing against the members: its area and the areas its paths reach
 * are free and no shared path is held twice. A `shared` task runs alone.
 *
 * @param {object[]} eligible eligible tasks in dispatch order
 * @param {{ max?: number, byId?: Map<string, object>, wait?: ((task: object, batch: object[]) => object | null) | null }} [options]
 *   `max`: `parallel.max`; `byId`: every task, for the dependency test (default: the eligible tasks);
 *   `wait`: the area rule (`areas.areaWait` bound to the record), null without areas
 * @returns {object[]} empty when nothing is eligible
 */
export function selectBatch(eligible, { max = 1, byId = indexTasks(eligible), wait = null } = {}) {
  if (eligible.length === 0) return []
  const areas = wait !== null
  const batch = [eligible[0]]
  if (max <= 1 || runsAlone(eligible[0], areas)) return batch
  for (const task of eligible.slice(1)) {
    if (batch.length >= max) break
    if (runsAlone(task, areas)) continue
    const clash = batch.some((member) => scopesOverlap(member.scope, task.scope) || dependsOn(task, member.id, byId) || dependsOn(member, task.id, byId))
    if (!clash && (!areas || wait(task, batch) === null)) batch.push(task)
  }
  return batch
}
