/**
 * `CHECKPOINT.md` and the digest (DESIGN.md sections 2, 6.1 step 14 and 10).
 *
 * - `CHECKPOINT.md` is a present-tense summary of where the project stands, rewritten by every tick and
 *   capped at `checkpoint.maxChars`. `renderCheckpoint` is what `ratchet tick` passes to `tick.runTick`.
 * - The digest (`ratchet digest`) is a report of at most 1,500 characters: what was accepted, what is
 *   waiting for the human, open escalations, holds, `self-graded` and `unverified` work, and the headline
 *   metrics.
 *
 * Both are built from the ledger, the state, the open escalations and the metrics of section 10, never
 * from agent text other than a task's title and an escalation's question, which are cut short. A text
 * that would exceed its cap is rendered again with shorter lists until it fits, so the cap never cuts a
 * section in half.
 */
import { discoveryView } from './discovery.mjs'
import { clientDecisions } from './progress.mjs'
import { openEscalations } from './escalations.mjs'
import { exists, readTextIfExists } from './fsx.mjs'
import { flowHeadline, flowMeasures } from './flow.mjs'
import { standingConditions } from './holds.mjs'
import { assuranceCounts, assuranceSentence, elementAcceptance } from './assurance.mjs'
import { suitePending } from './batch.mjs'
import { TASK_STATUSES, awaitsApproval, loadTasks, orderTasks } from './ledger.mjs'
import { WINDOW_HOURS, computeMetrics, metricsHeadline, metricsLines } from './metrics.mjs'
import { notesSummary } from './notes.mjs'
import { pauseSentence, readPause } from './pause.mjs'
import { loadState } from './state.mjs'

/** The cap of `ratchet digest` (section 10). */
export const DIGEST_MAX_CHARS = 1500

/** Flags that mark accepted work the human should look at twice. */
const REVIEW_FLAGS = Object.freeze(['self-graded', 'unverified', 'objection', 'tamper', 'anomalous-end', 'flaky', 'trespass'])

/** How much detail a rendering shows; tried in order until the text fits its cap. */
const CHECKPOINT_LEVELS = Object.freeze([
  { ids: 30, escalations: 20, question: 240, events: 40, metrics: true },
  { ids: 15, escalations: 10, question: 160, events: 20, metrics: true },
  { ids: 8, escalations: 5, question: 100, events: 10, metrics: true },
  { ids: 4, escalations: 3, question: 60, events: 5, metrics: true },
  { ids: 0, escalations: 0, question: 0, events: 3, metrics: true },
  { ids: 0, escalations: 0, question: 0, events: 0, metrics: false },
])

const DIGEST_LEVELS = Object.freeze([
  { ids: 12, accepted: 6, title: 60, escalations: 6, question: 120, lead: 300 },
  { ids: 8, accepted: 4, title: 40, escalations: 4, question: 80, lead: 300 },
  { ids: 5, accepted: 3, title: 24, escalations: 3, question: 50, lead: 200 },
  { ids: 3, accepted: 2, title: 0, escalations: 2, question: 30, lead: 160 },
  { ids: 0, accepted: 0, title: 0, escalations: 0, question: 0, lead: 120 },
])

const DAY_MS = 86_400_000
const MAX_ID_CHARS = 40

/**
 * Cut a text to at most `max` UTF-16 units without splitting a surrogate pair, marking the cut.
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
export function clip(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  if (max <= 3) return ''
  let end = max - 3
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${value.slice(0, end)}...`
}

/**
 * @param {unknown} text
 * @returns {string} the text on one line, whitespace collapsed
 */
function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * @param {readonly string[]} ids
 * @param {number} max how many to name
 * @returns {string} `a, b and 3 more`; the empty string when `max` is 0
 */
function nameIds(ids, max) {
  if (max <= 0 || ids.length === 0) return ''
  const shown = ids.slice(0, max).map((id) => clip(id, MAX_ID_CHARS))
  return ids.length > max ? `${shown.join(', ')} and ${ids.length - max} more` : shown.join(', ')
}

/**
 * Render a text at decreasing levels of detail until it fits; the last resort is a plain cut.
 * @template L
 * @param {(level: L) => string} render
 * @param {readonly L[]} levels most detailed first
 * @param {number} max the cap in characters (UTF-16 units)
 * @returns {string} a text of at most `max` characters
 */
export function fitText(render, levels, max) {
  let text = ''
  for (const level of levels) {
    text = render(level)
    if (text.length <= max) return text
  }
  return clip(text, max)
}

/**
 * The tasks that carry each review flag, limited to work that is on (or headed for) the integration
 * branch: `self-graded` for every task that was not rejected or withdrawn, the other flags for accepted
 * and merged tasks.
 * @param {readonly object[]} tasks
 * @returns {[string, string[]][]} flag and task ids, flags without a task left out
 */
export function flaggedWork(tasks) {
  const out = []
  for (const flag of REVIEW_FLAGS) {
    const ids = orderTasks(tasks.filter((task) => {
      if (!(task.flags ?? []).includes(flag)) return false
      if (flag === 'self-graded') return task.status !== 'rejected' && task.status !== 'superseded'
      return task.status === 'accepted' || task.status === 'merged'
    })).map((task) => task.id)
    if (ids.length > 0) out.push([flag, ids])
  }
  return out
}

/**
 * How large `DECISIONS.md` is against `brief.decisionsMaxChars` (section 8.1).
 * @param {object} ctx
 * @returns {{ chars: number, limit: number, overLimit: boolean }}
 */
export function decisionsSize(ctx) {
  const chars = (readTextIfExists(ctx.paths.decisions()) ?? '').length
  const limit = ctx.config.brief.decisionsMaxChars
  return { chars, limit, overLimit: chars > limit }
}

/**
 * @param {object} escalation
 * @param {number} questionChars
 * @returns {string} `E0001 (kind, task T): question`
 */
function escalationLine(escalation, questionChars) {
  const head = `${escalation.id} (${escalation.kind}${escalation.taskId ? `, task ${clip(escalation.taskId, MAX_ID_CHARS)}` : ''})`
  const question = questionChars > 0 ? clip(oneLine(escalation.question), questionChars) : ''
  return question === '' ? head : `${head}: ${question}`
}

/**
 * The digest's word for a pause (FLOW.md F25.2): who, since when, why, and until when.
 * @param {{ at: string | null, by: string | null, reason: string | null, until: string | null }} pause
 * @returns {string}
 */
function pausedWords(pause) {
  const who = [pause.by === null ? null : `by ${clip(pause.by, MAX_ID_CHARS)}`, pause.at === null ? null : `since ${pause.at}`].filter(Boolean).join(' ')
  return `paused${who === '' ? '' : ` ${who}`}${pause.reason === null ? '' : ` (${clip(oneLine(pause.reason), 80)})`}${pause.until === null ? '' : `, until ${pause.until}`}`
}

/**
 * The text of `CHECKPOINT.md`. Pure apart from reading the sentinels and the size of `DECISIONS.md`.
 *
 * @param {object} ctx
 * @param {object} facts what the tick knows at its end (`tick.runTick` passes these), plus the metrics
 * @param {number | null} facts.tick
 * @param {string} facts.at ISO timestamp
 * @param {boolean} facts.idle nothing was due
 * @param {boolean} facts.paused `PAUSE` was found during the tick
 * @param {object} facts.state the state document
 * @param {readonly object[]} facts.tasks every task
 * @param {readonly object[]} facts.escalations the open escalations
 * @param {readonly string[]} facts.events what this tick did, one line each
 * @param {object | null} [facts.metrics] from `metrics.computeMetrics`; null leaves the section out
 * @returns {string} at most `checkpoint.maxChars` characters
 */
export function checkpointDocument(ctx, { tick, at, idle, paused, state, tasks, escalations, events, metrics = null }) {
  const halted = state.halted !== null || exists(ctx.paths.halt())
  const pause = readPause(ctx)
  const pausedNow = paused || pause !== null
  const decisions = decisionsSize(ctx)
  const discovery = discoveryView(ctx)
  const decisionsDue = clientDecisions(discovery)
  const flagged = flaggedWork(tasks)
  const awaiting = orderTasks(tasks.filter((task) => task.status === 'accepted')).map((task) => task.id)
  // Under human approval a proposed task waits for "ratchet task approve", and so does the requirement
  // auditor's under any approval (FLOW.md F4.5); under contract-gate approval any other proposed task is an
  // admission an interruption cut short, which the supervisor finishes itself (7.7).
  const proposed = orderTasks(tasks.filter((task) => awaitsApproval(ctx.config, task))).map((task) => task.id)
  const byStatus = TASK_STATUSES
    .map((status) => [status, orderTasks(tasks.filter((task) => task.status === status)).map((task) => task.id)])
    .filter(([, ids]) => ids.length > 0)

  const render = (level) => {
    const named = (ids) => {
      const names = nameIds(ids, level.ids)
      return names === '' ? '' : `: ${names}`
    }
    const lines = ['# Checkpoint', '']
    lines.push(`Tick ${tick ?? '?'} at ${at}. The integration branch ${ctx.config.integrationBranch} is at ${state.integration ?? 'no commit'}.`)
    if (halted) lines.push(`The supervisor is halted${state.halted?.reason ? `: ${clip(oneLine(state.halted.reason), 300)}` : ''}. Run "ratchet unhalt" to let it work again.`)
    if (pausedNow) lines.push(pauseSentence(pause))
    if (state.goalMet !== null) lines.push(`The goal is met: goal.doneCmd passed on ${state.goalMet.commit ?? 'the integration branch'} at ${state.goalMet.at ?? 'an unknown time'}.`)

    lines.push('', '## This tick', '')
    // An idle tick may still have done something by itself (ended a timed pause, FLOW.md F25.2): it is said too.
    if (idle) lines.push('Nothing is due: no task is eligible or gated, and no audit, plan or goal check is due.')
    if (events.length === 0) {
      if (!idle) lines.push('Nothing was started.')
    } else if (level.events === 0) lines.push(`${events.length} step(s) were taken; they are in the journal.`)
    else {
      lines.push(...events.slice(0, level.events).map((event) => `- ${clip(oneLine(event), 300)}`))
      if (events.length > level.events) lines.push(`- and ${events.length - level.events} more`)
    }

    if (discovery) {
      lines.push('', '## Product decisions', '')
      if (!decisionsDue.length) lines.push('No product decision is pending.')
      else {
        lines.push(`${decisionsDue.length} decision(s) await client input. Run "ratchet discovery show".`)
        for (const item of decisionsDue.slice(0, level.escalations)) lines.push('- ' + clip(oneLine(item.question), level.question))
      }
    }
    lines.push('', discovery ? '## Operator review' : '## Waiting for the human', '')
    if (awaiting.length === 0 && proposed.length === 0 && escalations.length === 0 && !decisions.overLimit) lines.push(discovery ? 'No operator action is pending.' : 'Nothing waits for the human.')
    if (awaiting.length > 0) lines.push(`- ${awaiting.length} accepted task(s) await review ("ratchet review list")${named(awaiting)}`)
    if (proposed.length > 0) lines.push(`- ${proposed.length} proposed task(s) await approval ("ratchet task approve <id>")${named(proposed)}`)
    if (escalations.length > 0) {
      lines.push(`- ${escalations.length} escalation(s) are open ("ratchet escalations"):`)
      lines.push(...escalations.slice(0, level.escalations).map((escalation) => `  - ${escalationLine(escalation, level.question)}`))
      if (escalations.length > level.escalations && level.escalations > 0) lines.push(`  - and ${escalations.length - level.escalations} more`)
    }
    if (decisions.overLimit) {
      lines.push(`- DECISIONS.md is ${decisions.chars} characters, over brief.decisionsMaxChars (${decisions.limit}): consolidate it and apply it with "ratchet decisions set --file PATH".`)
    }

    lines.push('', '## Dispatch holds', '')
    if (state.holds.length === 0) lines.push('No hold is active.')
    else lines.push(...state.holds.map((hold) => `- ${hold.kind}: ${clip(oneLine(hold.reason), 200)} (since ${hold.since ?? 'an unknown time'})`))
    const notices = state.notices ?? []
    if (notices.length > 0) {
      lines.push('', '## Notices (nothing is stopped)', '')
      lines.push(...notices.map((notice) => `- ${notice.kind}: ${clip(oneLine(notice.reason), 200)} (since ${notice.since ?? 'an unknown time'})`))
    }

    lines.push('', '## Tasks', '')
    if (byStatus.length === 0) lines.push('There are no tasks.')
    else lines.push(...byStatus.map(([status, ids]) => `- ${status} (${ids.length})${named(ids)}`))

    if (flagged.length > 0) {
      lines.push('', '## Flagged work', '')
      lines.push(...flagged.map(([flag, ids]) => `- ${flag} (${ids.length})${named(ids)}`))
    }

    if (metrics !== null && level.metrics) lines.push('', '## Metrics', '', ...metricsLines(metrics))

    lines.push('', '## Counters', '')
    lines.push(`- failed attempts since the last progress: ${state.failedAttemptsSinceProgress}`)
    lines.push(`- ticks since the last acceptance: ${state.tick - state.lastAcceptTick}`)
    lines.push(`- consecutive runner or setup faults: ${state.consecutiveInfra}`)
    lines.push(`- frontier budget on ${state.budget.day}: ${state.budget.frontierCalls} calls, ${state.budget.frontierUsd} dollars`)
    if (state.canary !== null) lines.push(`- canary: ${state.canary.detail ?? 'unknown'} at ${state.canary.at ?? 'an unknown time'} (${state.canary.runner ?? 'no runner'})`)
    return `${lines.join('\n')}\n`
  }
  return fitText(render, CHECKPOINT_LEVELS, ctx.config.checkpoint.maxChars)
}

/**
 * Render `CHECKPOINT.md` for a tick: the facts of the tick plus the metrics of section 10. Pass this
 * function as the `checkpoint` option of `tick.runTick`.
 *
 * If the metrics cannot be computed the checkpoint is written without them; a checkpoint must never
 * stop a tick.
 *
 * @param {object} ctx
 * @param {{ tick: number | null, at: string, idle: boolean, paused: boolean, state: object, tasks: object[], escalations: object[], events: string[] }} facts
 * @returns {Promise<string>} at most `checkpoint.maxChars` characters
 */
export async function renderCheckpoint(ctx, facts) {
  let metrics = null
  try {
    metrics = await computeMetrics(ctx, { state: facts.state, tasks: facts.tasks, escalations: facts.escalations })
  } catch (error) {
    ctx.log('warn', `the metrics could not be computed for the checkpoint: ${error?.message ?? error}`)
  }
  return checkpointDocument(ctx, { ...facts, metrics })
}

/**
 * The text of `ratchet digest`: what was accepted, what is waiting for the human, open escalations,
 * holds, `self-graded` and `unverified` work, and the headline metrics, in at most 1,500 characters.
 *
 * @param {object} ctx
 * @param {object} facts
 * @param {object} facts.state the state document
 * @param {readonly object[]} facts.tasks every task
 * @param {readonly object[]} facts.escalations the open escalations
 * @param {object} facts.metrics from `metrics.computeMetrics`
 * @param {string} facts.at ISO timestamp
 * @param {readonly string[]} [facts.lead] plain lines of goal progress to start with (section 10.1); they
 *   count toward the cap
 * @returns {string} at most `DIGEST_MAX_CHARS` characters, ending in a newline
 */
export function digestDocument(ctx, { state, tasks, escalations, metrics, at, lead = [], flow = null, elementAccepted = () => false, suitePending = () => false }) {
  const now = Date.parse(at)
  const recent = orderTasks(tasks.filter((task) => {
    const when = Date.parse(task.accepted?.at ?? '')
    return Number.isFinite(when) && Number.isFinite(now) && now - when <= DAY_MS
  }))
  const awaiting = orderTasks(tasks.filter((task) => task.status === 'accepted')).map((task) => task.id)
  const proposed = orderTasks(tasks.filter((task) => awaitsApproval(ctx.config, task))).map((task) => task.id)
  const flagged = flaggedWork(tasks)
  // FLOW.md F5: who checked the finished work, and what nobody but the gate checked.
  const assured = assuranceCounts(tasks, elementAccepted, suitePending)
  const decisions = decisionsSize(ctx)
  const halted = state.halted !== null || exists(ctx.paths.halt())
  const pause = readPause(ctx)
  const notes = notesSummary(ctx, { newest: 1, clip: 600 })

  const render = (level) => {
    const named = (ids) => {
      const names = nameIds(ids, level.ids)
      return names === '' ? '' : `: ${names}`
    }
    const standing = [halted ? `HALTED${state.halted?.reason ? ` (${clip(oneLine(state.halted.reason), 80)})` : ''}` : null, pause === null ? null : pausedWords(pause), state.goalMet !== null ? 'goal met' : null].filter(Boolean)
    // FLOW.md F17.4: a halt is the first line, before anything that measures progress.
    const stop = halted ? [`HALTED${state.halted?.at ? ` since ${state.halted.at}` : ''}${state.halted?.reason ? `: ${clip(oneLine(state.halted.reason), Math.max(level.lead, 80))}` : ''}. Nothing runs until "ratchet unhalt".`] : []
    const lines = [...stop, ...lead.map((line) => clip(oneLine(line), level.lead)).filter((line) => line !== ''), `ratchet digest, tick ${state.tick}, ${at}: ${standing.length === 0 ? 'running' : standing.join(', ')}`]

    if (notes.count > 0) {
      const newest = notes.newest[0]
      lines.push(`Notes for the operator (${notes.count}, "ratchet notes"); newest, ${newest.at} from ${newest.from}: ${clip(oneLine(newest.text), Math.max(level.question, 40))}`)
    }
    if (recent.length === 0) lines.push(`Accepted in the last ${WINDOW_HOURS} h: none.`)
    else {
      const shown = recent.slice(0, level.accepted).map((task) => (level.title > 0 ? `${clip(task.id, MAX_ID_CHARS)} "${clip(oneLine(task.title), level.title)}"` : clip(task.id, MAX_ID_CHARS)))
      const rest = recent.length - shown.length
      lines.push(`Accepted in the last ${WINDOW_HOURS} h (${recent.length})${shown.length === 0 ? '' : `: ${shown.join('; ')}${rest > 0 ? ` and ${rest} more` : ''}`}`)
    }
    lines.push(awaiting.length === 0 ? 'Awaiting review: none.' : `Awaiting review (${awaiting.length}, "ratchet review list")${named(awaiting)}`)
    if (proposed.length > 0) lines.push(`Awaiting approval (${proposed.length}, "ratchet task approve")${named(proposed)}`)
    if (escalations.length === 0) lines.push('Open escalations: none.')
    else {
      lines.push(`Open escalations (${escalations.length}, "ratchet escalations"):`)
      lines.push(...escalations.slice(0, level.escalations).map((escalation) => `- ${escalationLine(escalation, level.question)}`))
      if (escalations.length > level.escalations && level.escalations > 0) lines.push(`- and ${escalations.length - level.escalations} more`)
    }
    lines.push(state.holds.length === 0 ? 'Holds: none.' : `Holds: ${state.holds.map((hold) => hold.kind).join(', ')}`)
    if ((state.notices ?? []).length > 0) lines.push(`Notices (nothing stopped): ${state.notices.map((notice) => notice.kind).join(', ')}`)
    for (const flag of ['self-graded', 'unverified']) {
      const ids = flagged.find(([name]) => name === flag)?.[1] ?? []
      lines.push(ids.length === 0 ? `${flag}: none.` : `${flag} (${ids.length})${named(ids)}`)
    }
    if (assured.done > 0) lines.push(`Who checked it: ${assuranceSentence(assured)}${assured.checkedOnly.length > 0 ? `; checked only${named(assured.checkedOnly)}` : ''}.`)
    const others = flagged.filter(([name]) => name !== 'self-graded' && name !== 'unverified')
    if (others.length > 0) lines.push(`Other flags: ${others.map(([name, ids]) => `${name} ${ids.length}`).join(', ')}`)
    if (decisions.overLimit) lines.push(`DECISIONS.md is ${decisions.chars} characters (limit ${decisions.limit}): consolidate it, then "ratchet decisions set --file PATH".`)
    lines.push(`Metrics (all time/last ${WINDOW_HOURS} h): ${metricsHeadline(metrics)}`)
    // FLOW.md F2.4: how work moved in the same window; last, and the first thing left out when the digest
    // would be too long (it is only in the first, fullest level).
    if (flow !== null && level.flow === true) lines.push(`Flow (last ${WINDOW_HOURS} h): ${flowHeadline(flow)}`)
    return `${lines.join('\n')}\n`
  }
  return fitText(render, flow === null ? DIGEST_LEVELS : [{ ...DIGEST_LEVELS[0], flow: true }, ...DIGEST_LEVELS], DIGEST_MAX_CHARS)
}

/**
 * Build the digest from the project as it is on disk (`ratchet digest`). Read-only.
 * @param {object} ctx
 * @param {{ state?: object | null, tasks?: object[] | null, escalations?: object[] | null, metrics?: object | null, events?: object[], pending?: Set<string>, lead?: string[] }} [facts]
 *   what the caller already has in memory; `lead`: plain lines of goal progress to start with
 * @returns {Promise<string>} at most `DIGEST_MAX_CHARS` characters
 */
export async function renderDigest(ctx, { state = null, tasks = null, escalations = null, metrics = null, events = ctx.journal.read(), pending = null, lead = [] } = {}) {
  const current = state ?? loadState(ctx)
  const ledger = tasks ?? loadTasks(ctx)
  const open = escalations ?? openEscalations(ctx)
  const numbers = metrics ?? await computeMetrics(ctx, { state: current, tasks: ledger, escalations: open, events })
  const now = ctx.clock.now().getTime()
  const flow = flowMeasures(events, { since: now - WINDOW_HOURS * 3_600_000, now, slots: ctx.config.parallel.max })
  // FL-11: what the batched suite has not passed on yet is at most `checked`.
  pending ??= await suitePending(ctx, { state: current, tasks: ledger })
  // FLOW.md F25.1: the holds and notices as they stand, those read from the records looked at again.
  const standing = { ...current, ...standingConditions(ctx, { state: current, tasks: ledger, open }) }
  return digestDocument(ctx, { state: standing, tasks: ledger, escalations: open, metrics: numbers, at: ctx.clock.iso(), lead, flow, elementAccepted: elementAcceptance(ctx), suitePending: (task) => pending.has(task.id) })
}
