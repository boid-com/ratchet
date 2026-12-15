/** Human-readable checkpoints, stall notices and status summaries. This layer never starts an attempt. */
import { lastJournalEvent } from './attempt.mjs'
import { discoveryReady } from './discovery.mjs'
import { notify, openEscalations } from './escalations.mjs'
import { exists, readTextIfExists, writeAtomic } from './fsx.mjs'
import { TASK_STATUSES, loadTasks, orderTasks } from './ledger.mjs'
import { restoreRemedy } from './lessons.mjs'
import { pauseSentence, readPause } from './pause.mjs'
import { loadState } from './state.mjs'

const MAX_LISTED_IDS = 30

const MAX_QUESTION_CHARS = 240

/**
 * What a journal event says about a sentinel.
 * @param {object} event
 * @param {'halt' | 'pause'} sentinel
 * @returns {'created' | 'removed' | 'reported' | null}
 */
function sentinelEvent(event, sentinel) {
  const action = event.type === 'human.action' ? event.action : null
  if (event.type === 'sentinel.unexplained') return event.sentinel === (sentinel === 'halt' ? 'HALT' : 'PAUSE') ? 'reported' : null
  if (sentinel === 'halt') {
    if (event.type === 'halt' || action === 'halt') return 'created'
    if (event.type === 'unhalt' || action === 'unhalt') return 'removed'
    return null
  }
  if (action === 'pause') return 'created'
  if (action === 'resume') return 'removed'
  return null
}

/**
 * Whether a journaled event explains a sentinel that exists (section 6.1 step 2): the newest event about
 * that sentinel says it was created (`halt`, or `human.action` with action `halt` or `pause`), or says
 * that an unexplained one was already reported. A sentinel whose newest event is its removal (`unhalt`,
 * `human.action` with action `unhalt` or `resume`), or that has no event at all, is unexplained.
 *
 * @param {object} ctx
 * @param {'halt' | 'pause'} sentinel
 * @returns {boolean}
 */
export function sentinelExplained(ctx, sentinel) {
  const last = lastJournalEvent(ctx, (event) => sentinelEvent(event, sentinel) !== null)
  return last !== null && sentinelEvent(last, sentinel) !== 'removed'
}

/**
 * @param {string} text
 * @param {number} max
 * @returns {string} the text, cut to `max` characters with a note when it was longer
 */
function capText(text, max) {
  if (text.length <= max) return text
  const note = `\n[cut: the checkpoint is capped at ${max} characters]\n`
  return note.length >= max ? text.slice(0, max) : `${text.slice(0, max - note.length)}${note}`
}

/**
 * @param {readonly string[]} ids
 * @returns {string} the ids, comma separated, cut after a few with a count of the rest
 */
function listIds(ids) {
  if (ids.length <= MAX_LISTED_IDS) return ids.join(', ')
  return `${ids.slice(0, MAX_LISTED_IDS).join(', ')} and ${ids.length - MAX_LISTED_IDS} more`
}

/**
 * Counts from the ledger and the state for the auditor's prompt, used when the caller supplies no
 * metrics function: attempts by outcome, accepted tasks, what waits for the human, and the frontier
 * budget. Computed from the ledger only, never from agent text.
 *
 * @param {{ state: object, tasks: readonly object[], escalations: readonly object[] }} facts
 * @returns {object}
 */
export function ledgerCounts({ state, tasks, escalations }) {
  const outcomes = {}
  let attempts = 0
  for (const task of tasks) {
    for (const attempt of task.attempts) {
      attempts += 1
      outcomes[attempt.outcome] = (outcomes[attempt.outcome] ?? 0) + 1
    }
  }
  const count = (status) => tasks.filter((task) => task.status === status).length
  return {
    attempts,
    accepted: outcomes.accepted ?? 0,
    outcomes,
    tasks: Object.fromEntries(TASK_STATUSES.map((status) => [status, count(status)]).filter(([, n]) => n > 0)),
    ticksSinceAccept: state.tick - state.lastAcceptTick,
    failedAttemptsSinceProgress: state.failedAttemptsSinceProgress,
    humanQueue: { awaitingReview: count('accepted'), openEscalations: escalations.length },
    frontier: { day: state.budget.day, calls: state.budget.frontierCalls, usd: state.budget.frontierUsd },
  }
}

/**
 * The built-in text of `CHECKPOINT.md`: a present-tense summary of where the project stands, rewritten
 * every tick. The caller caps it at `checkpoint.maxChars`.
 *
 * @param {object} ctx
 * @param {{ tick: number | null, at: string, idle: boolean, paused: boolean, state: object, tasks: readonly object[], escalations: readonly object[], events: readonly string[] }} facts
 *   `events`: what this tick did, one line each
 * @returns {string}
 */
export function checkpointText(ctx, { tick, at, idle, paused, state, tasks, escalations, events }) {
  const lines = ['# Checkpoint', '']
  lines.push(`Tick ${tick ?? '?'} at ${at}. The integration branch ${ctx.config.integrationBranch} is at ${state.integration ?? 'no commit'}.`)
  if (state.halted !== null || exists(ctx.paths.halt())) {
    const remedy = restoreRemedy(state.halted?.reason)
    lines.push(`The supervisor is halted${state.halted?.reason ? `: ${state.halted.reason}` : ''}. Run "ratchet unhalt" to let it work again.${remedy === null ? '' : ` First, ${remedy}.`}`)
  }
  const pause = readPause(ctx)
  if (paused || pause !== null) lines.push(pauseSentence(pause))
  if (state.goalMet !== null) lines.push(`The goal is met: completion checks passed on ${state.goalMet.commit ?? 'the integration branch'} at ${state.goalMet.at ?? 'an unknown time'}.`)

  lines.push('', '## This tick', '')
  if (idle) lines.push('Nothing is due: no task is eligible or gated, and no audit, plan or goal check is due.')
  if (events.length > 0) lines.push(...events.map((event) => `- ${event}`))
  else if (!idle) lines.push('Nothing was started.')

  lines.push('', '## Dispatch holds', '')
  if (state.holds.length === 0) lines.push('No hold is active.')
  else lines.push(...state.holds.map((hold) => `- ${hold.kind}: ${hold.reason ?? ''} (since ${hold.since ?? 'an unknown time'})`))

  lines.push('', '## Tasks', '')
  const byStatus = TASK_STATUSES.map((status) => [status, orderTasks(tasks.filter((task) => task.status === status)).map((task) => task.id)]).filter(([, ids]) => ids.length > 0)
  if (byStatus.length === 0) lines.push('There are no tasks.')
  else lines.push(...byStatus.map(([status, ids]) => `- ${status} (${ids.length}): ${listIds(ids)}`))

  lines.push('', '## Waiting for the human', '')
  if (escalations.length === 0) lines.push('No escalation is open.')
  else {
    for (const escalation of escalations) {
      const question = String(escalation.question ?? '').replace(/\s+/g, ' ')
      lines.push(`- ${escalation.id} (${escalation.kind}${escalation.taskId ? `, task ${escalation.taskId}` : ''}): ${question.length > MAX_QUESTION_CHARS ? `${question.slice(0, MAX_QUESTION_CHARS)}...` : question}`)
    }
  }

  lines.push('', '## Counters', '')
  lines.push(`- failed attempts since the last progress: ${state.failedAttemptsSinceProgress}`)
  lines.push(`- ticks since the last acceptance: ${state.tick - state.lastAcceptTick}`)
  lines.push(`- consecutive runner or setup faults: ${state.consecutiveInfra}`)
  lines.push(`- frontier budget on ${state.budget.day}: ${state.budget.frontierCalls} calls, ${state.budget.frontierUsd} dollars`)
  if (state.canary !== null) lines.push(`- canary: ${state.canary.detail ?? 'unknown'} at ${state.canary.at ?? 'an unknown time'} (${state.canary.runner ?? 'no runner'})`)
  return `${lines.join('\n')}\n`
}

/** FLOW.md F17.4: events that show work moved. */
const MOVED = Object.freeze(['attempt.start', 'attempt.end', 'integrate.result'])

/**
 * FLOW.md F17.4: since when nothing has moved while tasks are ready, once that is `notify.stallMinutes` (0:
 * never), or null. Moving is a try started, ended or integrated; with none on record, the first journal line.
 * RR-9: an empty queue is a stall too, under automatic planning with an approved specification, while no task is
 * running, waiting for its review or proposed and the goal is not met: nothing refills it.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @param {{ state?: object, events?: readonly object[] }} [facts] records already read for this report
 * @returns {{ since: string, minutes: number, ready: number } | null}
 */
export function stalledSince(ctx, tasks, { state, events } = {}) {
  const minutes = ctx.config.notify.stallMinutes
  if (!(minutes > 0)) return null
  const ready = tasks.filter((task) => task.status === 'ready').length
  if (ready === 0) {
    // In flight, waiting for a person's approval, or with nothing that refills the queue by itself: not a stall.
    if (tasks.some((task) => ['running', 'gated', 'proposed'].includes(task.status))) return null
    if (!ctx.config.plan.auto || ctx.config.roles.planner === null || !discoveryReady(ctx)) return null
    let goalMet
    try {
      goalMet = (state ?? loadState(ctx)).goalMet
    } catch {
      return null
    }
    if (goalMet !== null && goalMet !== undefined) return null
  }
  const activity = (event) => MOVED.includes(event.type)
  const moved = events === undefined
    ? lastJournalEvent(ctx, activity) ?? ctx.journal.read()[0] ?? null
    : events.findLast(activity) ?? events[0] ?? null
  if (moved === null) return null
  const still = (Date.parse(ctx.clock.iso()) - Date.parse(moved.ts)) / 60_000
  return still >= minutes ? { since: moved.ts, minutes: Math.floor(still), ready } : null
}

/**
 * What a stall stands still with, in words: the ready tasks, or (RR-9) an empty queue.
 * @param {number} ready
 * @returns {string}
 */
export function stalledWhile(ready) {
  if (ready === 0) return 'no task is ready, running or waiting for its review, and nothing new is planned'
  return `${ready} task${ready === 1 ? ' is' : 's are'} ready`
}

/**
 * FLOW.md F17.4: say so, once a period, when nothing has moved for `notify.stallMinutes` while tasks are
 * ready (RR-9: or the queue is empty): `run.stalled { since, ready, holds }` and `notify.cmd`.
 * @param {object} t the tick
 * @param {readonly object[]} tasks
 * @returns {Promise<void>}
 */
export async function noticeStall(t, tasks) {
  const { ctx, state } = t
  const stalled = stalledSince(ctx, tasks)
  if (stalled === null) return
  const last = lastJournalEvent(ctx, (event) => event.type === 'run.stalled' || MOVED.includes(event.type))
  if (last?.type === 'run.stalled' && Date.parse(ctx.clock.iso()) - Date.parse(last.ts) < ctx.config.notify.stallMinutes * 60_000) return
  const holds = (state?.holds ?? []).map((hold) => hold.kind)
  ctx.journal.append('run.stalled', { since: stalled.since, ready: stalled.ready, holds })
  await notify(ctx, {
    event: 'run.stalled',
    message: `nothing has moved for ${stalled.minutes} minutes while ${stalledWhile(stalled.ready)}${holds.length === 0 ? '' : ` (holds: ${holds.join(', ')})`}; "ratchet status" says why`,
    signal: t.interrupt.signal,
  })
}

/**
 * Write `CHECKPOINT.md`: the caller's text when it supplied a function, else the built-in summary,
 * capped at `checkpoint.maxChars`.
 * @param {object} t the tick
 * @param {{ idle: boolean }} how
 * @returns {Promise<void>}
 */
export async function writeCheckpoint(t, { idle }) {
  const { ctx, state } = t
  const facts = {
    tick: t.number,
    at: ctx.clock.iso(),
    idle,
    paused: t.paused,
    state,
    tasks: loadTasks(ctx),
    escalations: openEscalations(ctx),
    events: [...t.events],
  }
  let text = null
  if (typeof t.options.checkpoint === 'function') {
    try {
      text = await t.options.checkpoint(ctx, facts)
    } catch (error) {
      ctx.log('warn', `the checkpoint could not be rendered, the built-in summary is written instead: ${error?.message ?? error}`)
    }
  }
  if (typeof text !== 'string') text = checkpointText(ctx, facts)
  writeAtomic(ctx.paths.checkpoint(), capText(text, ctx.config.checkpoint.maxChars))
}

/**
 * Write the checkpoint of a tick that does not end at Close (skipped by a sentinel, or halting itself),
 * so the file says where the project stands; never throws.
 * @param {object} t the tick
 * @param {string} event what this tick did, in one line
 * @returns {Promise<void>}
 */
export async function checkpointQuietly(t, event) {
  if (t.state === null) return
  try {
    t.events.push(event)
    await writeCheckpoint(t, { idle: false })
  } catch (error) {
    t.ctx.log('warn', `the checkpoint could not be written: ${error?.message ?? error}`)
  }
}

/**
 * The metrics of section 10 for the auditor's prompt: the caller's function when it supplied one, else
 * the built-in ledger counts.
 * @param {object} t the tick
 * @param {readonly object[]} tasks
 * @returns {Promise<unknown>}
 */
export async function metricsFor(t, tasks) {
  const { ctx, state } = t
  if (typeof t.options.metrics === 'function') {
    try {
      const metrics = await t.options.metrics(ctx, { state, tasks })
      if (metrics !== null && metrics !== undefined) return metrics
    } catch (error) {
      ctx.log('warn', `the metrics could not be computed, the auditor gets the ledger counts instead: ${error?.message ?? error}`)
    }
  }
  return ledgerCounts({ state, tasks, escalations: openEscalations(ctx) })
}

/**
 * FLOW.md F17.4: whether a tick under a sentinel stays quiet. The first skipped tick after the sentinel
 * appeared reports, and then one every `notify.haltRepeatMinutes`; the ticks in between record nothing (no
 * state write, no journal line) and only apply the commands queued for them. 0: every tick reports, as before.
 * @param {object} ctx
 * @param {'halt' | 'pause'} sentinel
 * @returns {{ quiet: boolean, repeat: boolean }} `repeat`: an earlier tick already reported this sentinel
 */
export function skipReport(ctx, sentinel) {
  const minutes = ctx.config.notify.haltRepeatMinutes
  if (!(minutes > 0)) return { quiet: false, repeat: false }
  const reported = (event) => (event.type === 'tick.skipped' && event.reason === sentinel) || (sentinel === 'halt' && event.type === 'halt.reported')
  const last = lastJournalEvent(ctx, (event) => reported(event) || ['created', 'removed'].includes(sentinelEvent(event, sentinel)))
  if (last === null || !reported(last)) return { quiet: false, repeat: false }
  return { quiet: Date.parse(ctx.clock.iso()) - Date.parse(last.ts) < minutes * 60_000, repeat: true }
}

/**
 * FLOW.md F17.4: a halt that lasts, said once a period: one `halt.reported { reason, since }` line (no cycle
 * line, no state write) and `notify.cmd` with `halt.reminder`. The interface reads the line as the reason no
 * cycle ran.
 * @param {object} ctx
 * @param {AbortSignal | null} signal
 * @returns {Promise<void>}
 */
export async function reportHalt(ctx, signal) {
  let halted = null
  try {
    halted = loadState(ctx).halted ?? null
  } catch {
    halted = null
  }
  const reason = halted?.reason ?? readTextIfExists(ctx.paths.halt())?.trim() ?? ''
  const since = halted?.at ?? null
  ctx.journal.append('halt.reported', { reason, since })
  await notify(ctx, {
    event: 'halt.reminder',
    message: `ratchet is still halted${since ? ` since ${since}` : ''}${reason ? `: ${reason}` : ''}. Nothing runs until "ratchet unhalt"; "ratchet escalations" says what to check first.`,
    signal,
  })
}
