/** Command inputs, operator attribution and the shared display rules. These helpers never acquire the supervisor lock. */
import { dispatchWaits } from './areas.mjs'
import { projectAuthorized } from './authorization.mjs'
import { openProject } from './context.mjs'
import { RatchetError } from './errors.mjs'
import { readTextIfExists } from './fsx.mjs'
import { guidanceRefusals } from './guidance.mjs'
import { GUIDANCE_MAX_CHARS, dispatchCandidates, loadTask, loadTasks, orderTasks } from './ledger.mjs'
import { restoreRemedy } from './lessons.mjs'
import { isObject } from './records.mjs'
import { isUnscoped, loadRulings, rulingsInForce } from './rulings.mjs'
import { sentinelOf } from './tick.mjs'
import { AGENT_WORDS, VOUCHING, agentCaller } from './vouch.mjs'

/**
 * A refusal for bad arguments (exit 3).
 * @param {string} message
 * @returns {RatchetError}
 */
export function usage(message) {
  return new RatchetError('E_USAGE', message, {})
}

/**
 * The fields that say who made a change and for which request (section 11.2), for the event that records it.
 * @param {{ by: string | null, request: string | null }} cli
 * @returns {{ by?: string, request?: string }} empty when neither was given
 */
export function actorFields(cli) {
  return { ...(cli.by === null ? {} : { by: cli.by }), ...(cli.request === null ? {} : { request: cli.request }) }
}

/**
 * FLOW.md F24 (NX-21): a command only a person may run, refused before it changes anything when an agent runs
 * it: `vouch.refused` is journaled and the command exits 3. The refusal names the agent, not how it was known.
 * @param {object} cli
 * @param {object} ctx
 * @param {keyof typeof VOUCHING} command
 * @param {{ key: string, change: string }[]} [gates] the gates a `config set` turns down
 */
export function refuseAgent(cli, ctx, command, gates = []) {
  const agent = agentCaller(cli.env, cli.by, { cycle: cli.cycle !== null })
  if (agent === null) return
  // Project initiation delegates the operator's decisions, never a worker's self-approval.
  const role = cli.env.RATCHET_ROLE || (/^(agent:)?(worker|planner|verifier|reviewer|auditor|manager|coach|steward)$/i.test(cli.by ?? '') ? cli.by : null)
  const enablesProject = (command === 'config set' && gates.length === 1 && gates[0].key === 'authorization.mode')
    || (command === 'config preset' && cli.args[0] === 'unattended')
  if (!role && (projectAuthorized(ctx.config) || enablesProject)) {
    ctx.journal.append('authorization.used', { command, agent, mode: 'project', ...actorFields(cli) })
    return
  }
  const keys = gates.map((gate) => gate.key)
  ctx.journal.append('vouch.refused', { command, agent, ...(keys.length === 0 ? {} : { keys }), ...actorFields(cli) })
  const what = gates.length === 0 ? `${command} ${VOUCHING[command]}` : `${command} ${VOUCHING[command]} (${gates.map((gate) => `${gate.key} ${gate.change}`).join('; ')})`
  throw new RatchetError('E_PRECONDITION_PERSON', `${what}; ${projectAuthorized(ctx.config) ? 'implementation and review roles must use the authorized operator or supervisor for this decision' : `only a person may: this command was run by ${AGENT_WORDS[agent]}. Ask the project's owner to run it`}`, { command, agent, ...(keys.length === 0 ? {} : { keys }) })
}

/**
 * How long the command waited for the supervisor lock (FLOW.md F2), for the `human.action` that records it:
 * nothing when it did not wait, so an action outside a cycle is journaled as before.
 * @param {{ waitedMs?: number | null }} cli
 * @returns {{ waitedMs?: number }}
 */
function waitFields(cli) {
  return Number.isFinite(cli.waitedMs) && cli.waitedMs > 0 ? { waitedMs: cli.waitedMs } : {}
}

/**
 * Journal a `human.action` with the actor and the request (section 11.2).
 * @param {object} cli
 * @param {object} ctx
 * @param {{ action: string } & Record<string, unknown>} fields
 * @returns {void}
 */
export function humanAction(cli, ctx, fields) {
  ctx.journal.append('human.action', { ...fields, ...actorFields(cli), ...waitFields(cli) })
}

/**
 * Read a numeric option.
 * @param {object} cli
 * @param {string} name
 * @param {{ fallback?: number | null, min?: number, exclusiveMin?: number, integer?: boolean }} [rules]
 * @returns {number | null} the fallback when the option was not given
 * @throws {RatchetError} `E_USAGE`
 */
export function numberOption(cli, name, { fallback = null, min = -Infinity, exclusiveMin = -Infinity, integer = false } = {}) {
  const raw = cli.options[name]
  if (raw === undefined) return fallback
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || !(value > exclusiveMin)) {
    const want = `${integer ? 'an integer' : 'a number'}${min > -Infinity ? ` of at least ${min}` : ''}${exclusiveMin > -Infinity ? ` greater than ${exclusiveMin}` : ''}`
    throw usage(`--${name} must be ${want}, got ${JSON.stringify(raw)}`)
  }
  return value
}

/**
 * @param {readonly (readonly string[])[]} rows
 * @returns {string[]} the rows as aligned lines
 */
export function table(rows) {
  if (rows.length === 0) return []
  const widths = rows[0].map(() => 0)
  for (const row of rows) {
    for (let i = 0; i < widths.length - 1; i += 1) widths[i] = Math.max(widths[i], String(row[i] ?? '').length)
  }
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? String(cell ?? '') : String(cell ?? '').padEnd(widths[column]))).join('  ').trimEnd())
}

/**
 * @param {unknown} text
 * @param {number} max
 * @returns {string} the text on one line, cut to `max` characters
 */
export function brief(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 3))}...` : flat
}

/**
 * Open the project a command is about.
 * @param {object} cli
 * @param {object} [options] passed on to `context.openProject`
 * @returns {Promise<object>} ctx
 */
export function open(cli, options = {}) {
  // FLOW.md F1.4: a queued command applied by the cycle works on the cycle's own context.
  if (cli.cycle !== null) return Promise.resolve(cli.cycle.ctx)
  return openProject({ repo: cli.repo ?? undefined, state: cli.state, env: cli.env, cwd: cli.cwd, log: cli.log, ...options })
}

/**
 * Refuse a command that does not run while the supervisor is halted or paused (`plan`, `canary`, `sync`).
 * @param {object} ctx
 * @returns {void}
 * @throws {RatchetError} `E_HALTED` or `E_PAUSED` (exit 2)
 */
export function refuseIfStopped(ctx) {
  const sentinel = sentinelOf(ctx)
  if (sentinel === 'halt') {
    // FLOW.md F19: a halt about a change outside ratchet is ended by putting the change back first.
    const reason = haltInfo(ctx, { halted: null })?.reason ?? null
    const remedy = restoreRemedy(reason)
    throw new RatchetError('E_HALTED', remedy === null ? 'the supervisor is halted (HALT exists); run "ratchet unhalt" first' : `the supervisor is halted (${reason}); ${remedy}, and then "ratchet unhalt" lets it work again`, {})
  }
  if (sentinel === 'pause') throw new RatchetError('E_PAUSED', 'the supervisor is paused (PAUSE exists); run "ratchet resume" first', {})
}

/**
 * @param {object} task
 * @returns {object} the fields `task list` shows
 */
export function taskSummary(task) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    statusReason: task.statusReason,
    kind: task.kind,
    priority: task.priority,
    origin: task.origin,
    tier: task.tier,
    attemptCount: task.attempts.length,
    flags: task.flags,
    deps: task.deps,
  }
}

/**
 * Text the human gives the planner or the manager (section 11.6), checked like task guidance.
 * @param {object} ctx
 * @param {unknown} raw the option's value
 * @param {string} what the option, for the message
 * @returns {string}
 * @throws {RatchetError} `E_USAGE_GUIDANCE` (exit 3)
 */
export function operatorText(ctx, raw, what) {
  const text = String(raw ?? '').trim()
  if (text === '' || text.length > GUIDANCE_MAX_CHARS) {
    throw new RatchetError('E_USAGE_GUIDANCE', `${what} takes 1 to ${GUIDANCE_MAX_CHARS} characters`, {})
  }
  const refusals = guidanceRefusals(ctx, null, text)
  if (refusals.length > 0) throw new RatchetError('E_USAGE_GUIDANCE', `${what} is refused: ${refusals.join('; ')}`, { refusals })
  return text
}

/**
 * Why the supervisor is halted, or null when `HALT` does not exist.
 * @param {object} ctx
 * @param {object} state
 * @returns {{ reason: string, at: string | null } | null}
 */
export function haltInfo(ctx, state) {
  const text = readTextIfExists(ctx.paths.halt())
  if (text === null) return null
  try {
    const stored = JSON.parse(text)
    if (isObject(stored) && typeof stored.reason === 'string') return { reason: stored.reason, at: typeof stored.at === 'string' ? stored.at : null }
  } catch {
    // A sentinel created by hand holds whatever its author put there.
  }
  if (state.halted !== null && typeof state.halted.reason === 'string') return { reason: state.halted.reason, at: state.halted.at ?? null }
  return { reason: 'HALT was created outside ratchet', at: null }
}

/**
 * Turning `rulings.scoped` off (FLOW.md F7.5): prompts carry `DECISIONS.md` again, which holds only the unscoped
 * rulings, so every scoped ruling in force stops reaching agents. Say how many.
 * @returns {string | null}
 */
export function scopedRulingsLeft(ctx) {
  const scoped = rulingsInForce(loadRulings(ctx)).filter((ruling) => !isUnscoped(ruling.scope)).length
  if (scoped === 0) return null
  return `${scoped} scoped ${scoped === 1 ? 'ruling stops' : 'rulings stop'} reaching agents while rulings.scoped is off: prompts carry DECISIONS.md, which holds only the rulings for everyone. They are kept, and reach agents again when the option is back on.`
}

/**
 * A ruling scoped to areas while no task names one (FLOW.md F7.2: areas come with FL-3) concerns no worker or
 * coach yet: say so rather than let it look in force for them.
 * @returns {string | null}
 */
export function areaWarning(ctx, scope) {
  if (scope === null || scope.areas.length === 0) return null
  if (loadTasks(ctx).some((task) => typeof task.area === 'string' && task.area !== '')) return null
  return 'No task names an area yet (areas come with FL-3), so this ruling reaches no worker or coach until one does; the planner, the manager and the auditor see it.'
}

/** FLOW.md F3.1: one wait in a line (`T0014 waits for area cli (T0012 is in it)`). */
export function waitLine(wait) {
  const by = wait.by === null ? '' : ` (${wait.by} is in it)`
  switch (wait.reason) {
    case 'area': return `${wait.taskId} waits for area ${wait.area}${by}`
    case 'shared': return `${wait.taskId} waits: ${wait.detail === null ? `the shared task ${wait.by} runs alone, or this one must` : `${wait.by} holds the shared path ${wait.detail}`}`
    case 'no-area': return `${wait.taskId} waits for an area: ${wait.detail}`
    case 'serialized': return `${wait.taskId} waits: ${wait.by} holds ${wait.detail}`
    case 'scope': return `${wait.taskId} waits: its scope overlaps the scope of ${wait.by}`
    default: return `${wait.taskId} waits for a worker slot (${wait.detail})`
  }
}

/** FLOW.md F3.1 `task show --json` `wait`: the task's own entry of `waits`, or null. */
export function taskWait(ctx, task) {
  const records = loadTasks(ctx)
  return dispatchWaits(ctx, records, dispatchCandidates(records, ctx)).find((wait) => wait.taskId === task.id) ?? null
}

/** T1-1: the line naming the questions a flaky record asked that `flaky confirm` or `flaky close` settled. */
export function settledLines(settled) {
  if (settled.length === 0) return []
  return [`settled ${settled.join(', ')}: the question${settled.length === 1 ? '' : 's'} this record asked, answered by ratchet with your reason`]
}

/**
 * Resolve an acknowledgment before queueing or applying it. Explicit IDs keep their input
 * order. Only a fresh --all is allowed to select from the current acceptance queue.
 * @param {object} ctx
 * @param {Iterable<string> | null} ids null for a new --all request
 * @returns {object[]} all selected records, or an error before the first write
 */
export function reviewTasks(ctx, ids) {
  if (ids === null) return orderTasks(loadTasks(ctx).filter((task) => task.status === 'accepted'))
  return [...new Set(ids)].map((id) => {
    const task = loadTask(ctx, id)
    if (task.status !== 'accepted' || task.accepted === null) {
      throw new RatchetError('E_TRANSITION', `task ${id} is ${task.status}; only an accepted task can be acknowledged`, { taskId: id, from: task.status, to: 'merged' })
    }
    return task
  })
}
