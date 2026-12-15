/**
 * Planned work names its requirements, and accepted work can be linked to them (FLOW.md F14, FL-14). With
 * `requirementLinks.mode: "ask"`:
 *
 * - the planner is shown the requirements, by id with their statements numbered, and asked to name in every
 *   task the ids it serves (or why none), copying the statements its check proves (F14.2);
 * - accepted work can be linked to the statements its check proves, by the planner (`links` in a plan) or a
 *   person (`ratchet link add`), in the sealed `links.json` (F14.3). A link is a claim: it is recorded with
 *   who proposed it and why, it marks nothing met, and the requirement audit judges the statements it names
 *   by that task's check, by F4's rules, as it judges a task's own claim.
 */
import { RatchetError } from './errors.mjs'
import { loadDiscovery } from './discovery.mjs'
import { parseJson, readTextIfExists } from './fsx.mjs'
import { requirementsOf } from './requirement-table.mjs'

/** Task statuses whose work counts as accepted (F4.3). */
const ACCEPTED = Object.freeze(['accepted', 'merged', 'satisfied'])
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Characters of a link's reason. */
export const MAX_REASON_CHARS = 500
/** Links one plan may make. */
export const MAX_PLAN_LINKS = 40
/** What the planner's section shows: requirements, statements of each, characters of a statement. */
const SHOWN_REQUIREMENTS = 40
const SHOWN_STATEMENTS = 8
const STATEMENT_CHARS = 300
/** Accepted tasks named as possibly serving one requirement in a hand-back. */
const SHOWN_CANDIDATES = 5

/**
 * @param {object} config
 * @returns {boolean} whether planned work is asked to name its requirements and links are taken (F14)
 */
export function linksOn(config) {
  return config.requirementLinks?.mode === 'ask'
}

/**
 * The requirements links and planned tasks may name (F4.2's sources), excluded ones left out.
 * @param {object} ctx
 * @returns {ReturnType<typeof requirementsOf>}
 */
export function linkableRequirements(ctx) {
  return requirementsOf({ mission: ctx.config.mission?.requirements, plan: loadDiscovery(ctx)?.approved ?? null })
}

/**
 * The links on record, oldest first.
 * @param {object} ctx
 * @returns {{ n: number, taskId: string, requirement: string, statements: number[], by: string, plan: number | null, reason: string, at: string }[]}
 */
export function loadLinks(ctx) {
  const file = ctx.paths.links()
  const text = readTextIfExists(file)
  if (text === null) return []
  const record = parseJson(text, file)
  return Array.isArray(record?.links) ? record.links : []
}

/**
 * Why a proposed link cannot be recorded, or null (F14.3).
 * @param {{ task: unknown, requirement: unknown, statements: unknown, reason: unknown }} proposed
 * @param {{ tasks: Map<string, object>, requirements: Map<string, { acceptance: string[] }> }} known
 * @returns {string | null}
 */
function linkProblem({ task, requirement, statements, reason }, { tasks, requirements }) {
  if (typeof task !== 'string' || !TASK_ID.test(task)) return 'task must be a task id'
  if (typeof requirement !== 'string' || requirement === '') return 'requirement must be a requirement id'
  const record = tasks.get(task)
  if (record === undefined) return `no task ${task}`
  if (!ACCEPTED.includes(record.status)) return `task ${task} is ${record.status}: only accepted work is linked (planned work names its requirements itself)`
  const target = requirements.get(requirement)
  if (target === undefined) return `no requirement ${requirement}`
  if (!Array.isArray(statements) || statements.length === 0) return 'statements must name at least one statement, by its number'
  if (!statements.every((s) => Number.isInteger(s) && s >= 1 && s <= target.acceptance.length)) {
    return `statements are numbers from 1 to ${target.acceptance.length}, the statements of ${requirement}`
  }
  if (new Set(statements).size !== statements.length) return 'statements name each statement once'
  if (typeof reason !== 'string' || reason.trim() === '') return 'reason must say what in the task\'s check proves them'
  if (reason.length > MAX_REASON_CHARS) return `reason is at most ${MAX_REASON_CHARS} characters`
  return null
}

/**
 * Record links (F14.3) in the sealed `links.json`; each is journaled `requirement.linked`, or
 * `requirement.link.refused` with why. A link whose task, requirement and statements are all on record
 * already is returned as `existing`, without another record or event. The caller holds the supervisor lock.
 * @param {object} ctx
 * @param {readonly object[]} proposed `{ task, requirement, statements, reason }` (statements numbered from 1)
 * @param {{ by: string, plan?: number | null, tasks: readonly object[] }} options
 * @returns {{ made: object[], existing: object[], refused: { task: unknown, requirement: unknown, reason: string }[] }}
 */
export function addLinks(ctx, proposed, { by, plan = null, tasks }) {
  const known = {
    tasks: new Map(tasks.map((task) => [task.id, task])),
    requirements: new Map(linkableRequirements(ctx).map((requirement) => [requirement.id, requirement])),
  }
  const made = []
  const existing = []
  const refused = []
  const at = ctx.clock.iso()
  ctx.integrity.updateJson(ctx.paths.links(), (stored) => {
    const links = Array.isArray(stored?.links) ? [...stored.links] : []
    const claimed = new Set(links.flatMap((link) => link.statements.map((s) => `${link.taskId}\u0000${link.requirement}\u0000${s}`)))
    let n = links.reduce((max, link) => Math.max(max, link.n), 0)
    for (const item of proposed.slice(0, MAX_PLAN_LINKS)) {
      const entry = item !== null && typeof item === 'object' ? item : {}
      const problem = linkProblem(entry, known)
      if (problem !== null) {
        refused.push({ task: entry.task ?? null, requirement: entry.requirement ?? null, reason: problem })
        continue
      }
      const fresh = entry.statements.filter((s) => !claimed.has(`${entry.task}\u0000${entry.requirement}\u0000${s}`))
      if (fresh.length === 0) {
        existing.push({ taskId: entry.task, requirement: entry.requirement, statements: [...entry.statements].sort((a, b) => a - b) })
        continue
      }
      n += 1
      const link = { n, taskId: entry.task, requirement: entry.requirement, statements: [...fresh].sort((a, b) => a - b), by, plan, reason: entry.reason.trim(), at }
      for (const s of link.statements) claimed.add(`${link.taskId}\u0000${link.requirement}\u0000${s}`)
      links.push(link)
      made.push(link)
    }
    for (const item of proposed.slice(MAX_PLAN_LINKS)) refused.push({ task: item?.task ?? null, requirement: item?.requirement ?? null, reason: `at most ${MAX_PLAN_LINKS} links at once` })
    return made.length === 0 ? undefined : { version: 1, links }
  })
  for (const link of made) ctx.journal.append('requirement.linked', { n: link.n, taskId: link.taskId, requirement: link.requirement, statements: link.statements, by })
  for (const refusal of refused) ctx.journal.append('requirement.link.refused', { taskId: refusal.task, requirement: refusal.requirement, reason: refusal.reason, by })
  return { made, existing, refused }
}

/**
 * Withdraw a link (F14.3): `ratchet link drop`. The caller holds the supervisor lock.
 * @param {object} ctx
 * @param {number} n
 * @param {{ by: string }} options
 * @returns {object} the link that was withdrawn
 * @throws {RatchetError} `E_NOT_FOUND_LINK`
 */
export function dropLink(ctx, n, { by }) {
  let dropped = null
  ctx.integrity.updateJson(ctx.paths.links(), (stored) => {
    const links = Array.isArray(stored?.links) ? stored.links : []
    dropped = links.find((link) => link.n === n) ?? null
    if (dropped === null) throw new RatchetError('E_NOT_FOUND_LINK', `no link ${n}`, { n })
    return { version: 1, links: links.filter((link) => link.n !== n) }
  })
  ctx.journal.append('requirement.unlinked', { n, taskId: dropped.taskId, requirement: dropped.requirement, by })
  return dropped
}

/**
 * The planner's section on requirements (F14.2), or null when the option is off or there are none.
 * Under `mission.enforce` the index is already in the goal, so only the instructions are given.
 * @param {object} ctx
 * @returns {string | null}
 */
export function plannerRequirements(ctx) {
  if (!linksOn(ctx.config)) return null
  const requirements = linkableRequirements(ctx)
  if (requirements.length === 0) return null
  const clip = (text) => (text.length <= STATEMENT_CHARS ? text : `${text.slice(0, STATEMENT_CHARS - 1)}…`)
  const listed = ctx.config.mission?.enforce === true ? [] : [
    ...requirements.slice(0, SHOWN_REQUIREMENTS).flatMap((requirement) => [
      `- ${requirement.id}:`,
      ...requirement.acceptance.slice(0, SHOWN_STATEMENTS).map((text, index) => `  ${index + 1}. ${clip(text.replace(/\s+/g, ' '))}`),
      ...(requirement.acceptance.length > SHOWN_STATEMENTS ? [`  and ${requirement.acceptance.length - SHOWN_STATEMENTS} more statements`] : []),
    ]),
    ...(requirements.length > SHOWN_REQUIREMENTS ? [`and ${requirements.length - SHOWN_REQUIREMENTS} more requirements`] : []),
  ]
  return [
    `The project states ${requirements.length === 1 ? 'one requirement' : `${requirements.length} requirements`}${listed.length === 0 ? ' (the approved requirement index above)' : ''}. Every task names in "requirements" the ids it serves, and copies into "acceptance", word for word, each statement of theirs its check proves: that is how the requirement audit finds what proves what. A task that serves none says why instead: "noRequirement": "why".`,
    ...listed,
    'Work already accepted (see "Tasks so far") that serves a requirement is linked, not planned again. Beside "tasks", write "links": [{ "task": "T0010", "requirement": "API-1", "statements": [1, 2], "reason": "what in its check proves them" }]. A link names the statements that task\'s check proves; the audit judges them by that check, as it judges a task\'s own. A link marks nothing met.',
  ].join('\n')
}

/**
 * Accepted tasks that may serve a requirement (F14.4): those that serve it already (some of its statements may
 * be theirs to prove), then those whose title, goal or acceptance names one of its terms, or, when it has no
 * terms, those that serve no requirement.
 * @param {object} ctx
 * @param {{ id: string, tasks?: { accepted: string[] } }} row a row of a requirement audit run
 * @param {readonly object[]} tasks every task
 * @param {ReadonlySet<string>} unlinked ids of the tasks that serve no requirement
 * @returns {object[]} at most `SHOWN_CANDIDATES` tasks
 */
export function linkCandidates(ctx, row, tasks, unlinked) {
  const serving = new Set(row.tasks?.accepted ?? [])
  const terms = (ctx.config.mission?.requirements?.[row.id]?.terms ?? []).map((term) => term.toLocaleLowerCase('en'))
  const accepted = tasks.filter((task) => ACCEPTED.includes(task.status))
  const matches = (task) => {
    const text = [task.title, task.goal, ...(task.acceptance ?? [])].join('\n').toLocaleLowerCase('en')
    return terms.some((term) => text.includes(term))
  }
  const others = accepted.filter((task) => !serving.has(task.id) && (terms.length > 0 ? matches(task) : unlinked.has(task.id)))
  return [...accepted.filter((task) => serving.has(task.id)), ...others].slice(0, SHOWN_CANDIDATES)
}
