/** Read-only operator reports, journal queries and worker output. */
import { areasOn, dispatchWaits } from './areas.mjs'
import { assuranceCounts, assuranceSentence, elementAcceptance } from './assurance.mjs'
import { batchOf, setAsideWork, suitePending } from './batch.mjs'
import { budgetDay, budgetOn } from './budget.mjs'
import { renderDigest } from './checkpoint.mjs'
import { brief, haltInfo, numberOption, open, usage, waitLine } from './cli-common.mjs'
import { sleep } from './clock.mjs'
import { EXIT } from './errors.mjs'
import { feedbackSummary } from './feedback.mjs'
import { flowLines, flowMeasures, parseSince } from './flow.mjs'
import { journalPage } from './journal.mjs'
import { TASK_STATUSES, dispatchCandidates, orderTasks } from './ledger.mjs'
import { restoreRemedy } from './lessons.mjs'
import { readLock } from './lock.mjs'
import { computeMetrics, metricsLines } from './metrics.mjs'
import { notesSummary } from './notes.mjs'
import { pauseWords, readPause } from './pause.mjs'
import { attentionReport, progressHeadline, progressLines, progressReport, reportInputs } from './progress.mjs'
import { providerRecords } from './providers.mjs'
import { regressionSelected } from './regression.mjs'
import { inboxOn, inboxView, requestsOnDisk } from './requests.mjs'
import { digestLine, readRun } from './requirement-audit.mjs'
import { stoppedSentence } from './stopped.mjs'
import { stalledSince, stalledWhile } from './tick.mjs'
import { attemptHeader, readFrom, renderStream, runningAttempts } from './watch.mjs'

/**
 * The document of `status --json` (section 11).
 * @param {object} ctx
 * @param {ReturnType<typeof reportInputs>} [facts] records read for this report
 * @param {Set<string> | null} [pending] tasks awaiting the full suite when known
 * @returns {{ tick: number, halted: { reason: string, at: string | null } | null, paused: boolean, holds: object[],
 *   integration: string | null, tasks: Record<string, string[]>, escalations: string[], budget: object,
 *   canary: object | null, goalMet: object | null }} `tasks` has every status, each with the ids of its
 *   tasks in dispatch order; `budget` is today's
 */
export function statusDocument(ctx, facts = reportInputs(ctx), pending = null) {
  const { state, tasks: records, open, standing } = facts
  const tasks = Object.fromEntries(TASK_STATUSES.map((status) => [status, []]))
  for (const task of orderTasks(records)) tasks[task.status].push(task.id)
  const pause = readPause(ctx)
  return {
    tick: state.tick,
    halted: haltInfo(ctx, state),
    paused: pause !== null,
    // FLOW.md F25.2: who paused, since when, why and until when; only while paused, so the document is
    // unchanged for a run that is not.
    ...(pause === null ? {} : { pause }),
    holds: standing.holds,
    notices: standing.notices,
    stoppedForHuman: facts.stoppedForHuman,
    integration: state.integration,
    tasks,
    escalations: open.map((escalation) => escalation.id),
    attention: attentionReport(ctx, records, undefined, open),
    budget: budgetOn(state.budget, budgetDay(ctx)),
    canary: state.canary,
    goalMet: state.goalMet,
    notes: notesSummary(ctx),
    lock: lockSummary(readLock(ctx)),
    // FLOW.md F1.5: the commands queued for the running cycle, when the inbox is on or a record is on disk.
    ...(inboxOn(ctx.config) || requestsOnDisk(ctx) ? { inbox: inboxView(ctx) } : {}),
    // FLOW.md F9.3: only when there are remarks, so the document is unchanged for a project without them.
    ...remarksSummary(ctx),
    // FLOW.md F5.2: who checked the finished work.
    assurance: assuranceCounts(records, elementAcceptance(ctx), (task) => pending?.has(task.id) ?? false),
    // FLOW.md F3.1: why each eligible task that has not started waits, when areas are on.
    ...(areasOn(ctx.config) ? { waits: dispatchWaits(ctx, records, dispatchCandidates(records, ctx)) } : {}),
  }
}

function remarksSummary(ctx) {
  const summary = feedbackSummary(ctx)
  return summary === null ? {} : { feedback: summary }
}

/**
 * The supervisor lock as `status --json` shows it (section 11.2): who holds it and since when, never the
 * token.
 * @param {object | null} lock the lock record (`lock.readLock`)
 * @returns {{ holder: number | null, mode: string | null, since: string | null, heartbeatAt: string | null } | null}
 */
export function lockSummary(lock) {
  if (lock === null || typeof lock !== 'object') return null
  const text = (value) => (typeof value === 'string' ? value : null)
  return {
    holder: Number.isInteger(lock.pid) ? lock.pid : null,
    mode: text(lock.mode),
    since: text(lock.startedAt),
    heartbeatAt: text(lock.heartbeatAt),
  }
}

/**
 * FLOW.md F11.7: what waits for the batched suite, for `status --json` when the done gate selects tests: the
 * accepted tasks it has not run on yet, and where and when it last passed.
 * @param {object} state
 * @param {Set<string>} pending
 * @param {readonly object[]} tasks
 * @returns {{ pending: string[], lastGreen: { commit: string | null, at: string | null } }}
 */
function suiteView(state, pending, tasks) {
  const { green, at } = batchOf(state)
  return { pending: orderTasks(tasks.filter((task) => pending.has(task.id))).map((task) => task.id), lastGreen: { commit: green, at } }
}

/** `ratchet status`. */
export async function cmdStatus(cli) {
  const ctx = await open(cli)
  const facts = reportInputs(ctx)
  const pending = await suitePending(ctx, facts)
  const status = statusDocument(ctx, facts, pending)
  if (regressionSelected(ctx.config)) status.suite = suiteView(facts.state, pending, facts.tasks)
  // FLOW.md F17.4: a stop is the first thing said, then a stall; F17.1: the commits kept from outside.
  const remedy = status.halted === null ? null : restoreRemedy(status.halted.reason)
  const stopped = status.halted !== null ? `HALTED: ${status.halted.reason}${status.halted.at === null ? '' : ` (since ${status.halted.at})`}; nothing runs until "ratchet unhalt"${remedy === null ? '' : `; first, ${remedy}`}` : status.pause !== undefined ? pauseWords(status.pause, ctx.clock.now().getTime()) : null
  const stalled = stopped === null ? stalledSince(ctx, facts.tasks, facts) : null
  if (stalled !== null) status.stalled = stalled
  // FLOW.md F21: runners whose provider stopped serving, until when, and which fallback serves meanwhile.
  const providers = providerRecords(facts.state)
  if (Object.keys(providers).length > 0) status.providers = providers
  // FLOW.md F20: each piece of set-aside work, and whether it waits, was adopted, or was dismissed.
  const foreign = await setAsideWork(ctx, facts)
  if (foreign.length > 0) status.foreign = foreign
  if (cli.json) {
    cli.print(status, [])
    return EXIT.OK
  }
  const taskLine = Object.entries(status.tasks).filter(([, ids]) => ids.length > 0).map(([name, ids]) => `${name} ${ids.length}`).join(', ')
  const waitingAside = foreign.filter((entry) => entry.state === 'waiting')
  const settledAside = ['adopted', 'dismissed'].map((state) => [state, foreign.filter((entry) => entry.state === state).length]).filter(([, n]) => n > 0)
  cli.print(status, [
    ...(stopped === null ? [] : [stopped]),
    ...(stalled === null ? [] : [`STALLED: nothing has moved for ${stalled.minutes} minutes (since ${stalled.since}) while ${stalledWhile(stalled.ready)}; the holds, notices and escalations below say why`]),
    ...Object.entries(providers).map(([name, record]) => `runner ${name} (${record.role}) cannot be used until ${record.until}: ${record.cause}${typeof record.fallback === 'string' ? `; ${record.fallback} serves meanwhile` : ''}`),
    ...(waitingAside.length === 0 ? [] : [`set aside, waiting for a person (FLOW.md F20): ${waitingAside.map((entry) => `${entry.ref.replace('refs/heads/', '')} at ${entry.commit.slice(0, 12)}`).join(', ')}; "ratchet integration adopt <commit>" brings one in through the gate, "ratchet integration discard <branch>" records that it is not wanted${settledAside.length === 0 ? '' : ` (also ${settledAside.map(([state, n]) => `${n} ${state}`).join(', ')})`}`]),
    ...(waitingAside.length > 0 || settledAside.length === 0 ? [] : [`set aside earlier, all settled: ${settledAside.map(([state, n]) => `${n} ${state}`).join(', ')}`]),
    ...leadingProgress(ctx, { facts, pending }),
    `tick ${status.tick}; ${ctx.config.integrationBranch} is at ${status.integration ?? 'no commit'}`,
    ...(stopped === null ? ['not halted, not paused'] : []),
    `holds: ${status.holds.length === 0 ? 'none' : status.holds.map((hold) => `${hold.kind} (${brief(hold.reason, 120)})`).join('; ')}`,
    ...(status.notices.length === 0 ? [] : [`notices (nothing is stopped): ${status.notices.map((notice) => `${notice.kind} (${brief(notice.reason, 120)})`).join('; ')}`]),
    stoppedSentence(status.stoppedForHuman, 24),
    `tasks: ${taskLine === '' ? 'none' : taskLine}`,
    ...(status.waits ?? []).map(waitLine),
    ...Object.entries(status.tasks).filter(([name, ids]) => ids.length > 0 && !['merged', 'superseded', 'rejected', 'satisfied'].includes(name)).map(([name, ids]) => `  ${name}: ${ids.slice(0, 40).join(', ')}${ids.length > 40 ? ` and ${ids.length - 40} more` : ''}`),
    ...(status.assurance.done === 0 ? [] : [`who checked it: ${assuranceSentence(status.assurance)}`]),
    `open escalations: ${status.escalations.length === 0 ? 'none' : status.escalations.join(', ')}`,
    `frontier budget (${status.budget.day}): ${status.budget.frontierCalls} calls, ${status.budget.frontierUsd} dollars`,
    `canary: ${status.canary === null ? 'none run' : `${status.canary.detail} at ${status.canary.at} (${status.canary.runner})`}`,
    `goal: ${status.goalMet === null ? 'not met' : `met at ${status.goalMet.at} on ${status.goalMet.commit}`}`,
    `lock: ${status.lock === null ? 'free' : `held by pid ${status.lock.holder} since ${status.lock.since}`}`,
    ...(status.feedback === undefined ? [] : [`owner's remarks: ${status.feedback.count}, ${status.feedback.undisposed.length} waiting for a disposition${status.feedback.undisposed.length > 0 ? ` (${status.feedback.undisposed.join(', ')}; "ratchet feedback")` : ''}`]),
    ...(status.notes.count === 0 ? [] : [
      `notes for the operator: ${status.notes.count} ("ratchet notes"); newest:`,
      ...status.notes.newest.map((note) => `  ${note.at} from ${note.from}: ${brief(note.text.replace(/\s+/g, ' '), 300)}`),
    ]),
  ])
  return EXIT.OK
}

/** `ratchet metrics`. */
export async function cmdMetrics(cli) {
  const ctx = await open(cli)
  const metrics = await computeMetrics(ctx)
  cli.print(metrics, [`metrics at ${metrics.at}`, ...metricsLines(metrics)])
  return EXIT.OK
}

/**
 * The line `status` and `digest` start with when a requirement audit has run (FLOW.md F4.8).
 * @param {object} ctx
 * @returns {string[]}
 */
function requirementLead(ctx) {
  const run = readRun(ctx)
  if (run === null) return []
  const minutes = Math.max(0, Math.round((ctx.clock.now().getTime() - Date.parse(run.at)) / 60_000))
  const age = minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`
  return [digestLine(run, age)]
}

/**
 * `ratchet flow [--since …]`: the flow measures of FLOW.md F2, from the journal. Read-only: it takes no lock.
 */
export async function cmdFlow(cli) {
  const ctx = await open(cli)
  const now = ctx.clock.now().getTime()
  let since = null
  if (typeof cli.options.since === 'string') {
    try {
      since = parseSince(cli.options.since, now)
    } catch (error) {
      throw usage(error.message)
    }
  }
  const flow = flowMeasures(ctx.journal.read(), { since, now, slots: ctx.config.parallel.max })
  cli.print(flow, flowLines(flow))
  return EXIT.OK
}

/** `ratchet progress [--since HOURS]`: progress toward the goal, in plain words (section 10.1). */
export async function cmdProgress(cli) {
  const ctx = await open(cli)
  const sinceHours = numberOption(cli, 'since', { fallback: 24, exclusiveMin: 0 })
  const facts = reportInputs(ctx, sinceHours)
  const report = progressReport(ctx, { sinceHours, facts, pending: await suitePending(ctx, facts) })
  cli.print(report, cli.json ? [] : progressLines(report, { now: ctx.clock.now().getTime() }))
  return EXIT.OK
}

/**
 * The plain lines of goal progress `status` and `digest` start with (section 10.1). A report that cannot
 * be built (an unreadable record) leaves them out rather than failing the command; the lines after them
 * report the problem.
 * @param {object} ctx
 * @param {object} [options] records and pending tasks already read for status
 * @returns {string[]}
 */
function leadingProgress(ctx, options = {}) {
  try {
    return [...requirementLead(ctx), ...progressHeadline(progressReport(ctx, options), { areaChars: 300 }), '']
  } catch (error) {
    ctx.log('warn', `the progress toward the goal could not be read: ${error?.message ?? error}`)
    return []
  }
}

/** `ratchet digest`: a report of at most 1,500 characters. */
export async function cmdDigest(cli) {
  const ctx = await open(cli)
  const facts = reportInputs(ctx)
  const pending = await suitePending(ctx, facts)
  const lead = leadingProgress(ctx, { facts, pending }).filter((line) => line !== '')
  const text = await renderDigest(ctx, { ...facts, escalations: facts.open, pending, lead })
  cli.print({ digest: text, chars: text.length }, [text.trimEnd()])
  return EXIT.OK
}

/** Largest page `ratchet journal` prints. */
const JOURNAL_PAGE_MAX = 5000

/**
 * `ratchet journal [--since SEQ] [--limit N] [--type T]...`: journal events after a sequence number, oldest
 * first, across rotated files (section 11.3); takes no lock.
 */
export async function cmdJournal(cli) {
  const since = numberOption(cli, 'since', { fallback: 0, min: 0, integer: true })
  const limit = numberOption(cli, 'limit', { fallback: 500, min: 1, integer: true })
  if (limit > JOURNAL_PAGE_MAX) throw usage(`--limit is at most ${JOURNAL_PAGE_MAX}`)
  const types = cli.options.type ?? []
  const ctx = await open(cli)
  const page = journalPage(ctx.paths, { since, limit, types })
  cli.print(page, cli.json ? [] : page.events.map((event) => JSON.stringify(event)))
  return EXIT.OK
}

/**
 * `ratchet watch [TASK] [--follow] [--lines N] [--thinking]`: what the running worker is doing. Workers
 * are separate headless processes the operator's chat cannot see; this renders the stream each writes to
 * its evidence directory. Read-only, no lock. With --follow it prints new events every 2 s until the
 * attempt ends (or the command is interrupted).
 */
export async function cmdWatch(cli) {
  const ctx = await open(cli)
  const wanted = cli.args[0] ?? null
  const lines = numberOption(cli, 'lines', { fallback: 20, min: 1, integer: true })
  const options = { thinking: cli.options.thinking === true }
  const running = runningAttempts(ctx).filter((entry) => wanted === null || entry.taskId === wanted)
  if (running.length === 0) {
    cli.print({ running: [] }, [wanted === null ? 'no worker is running' : `${wanted} is not running`])
    return EXIT.OK
  }
  const views = running.map((entry) => {
    const { text, next } = readFrom(entry.file, 0)
    const rendered = renderStream(text, options)
    return { ...entry, offset: next, toolCalls: rendered.toolCalls, lines: rendered.lines }
  })
  cli.print(
    { running: views.map(({ offset, ...view }) => ({ ...view, lines: view.lines.slice(-lines) })) },
    views.flatMap((view) => [attemptHeader(ctx, view, view.toolCalls), ...view.lines.slice(-lines).map((line) => `  ${line}`), '']),
  )
  if (!cli.options.follow || cli.json) return EXIT.OK
  const view = views[0]
  for (;;) {
    await sleep(2000)
    const { text, next } = readFrom(view.file, view.offset)
    view.offset = next
    for (const line of renderStream(text, options).lines) cli.print(null, [`  ${line}`])
    if (!runningAttempts(ctx).some((entry) => entry.taskId === view.taskId && entry.attempt === view.attempt)) {
      cli.print(null, [`${view.taskId} attempt ${view.attempt} has ended ("ratchet task show ${view.taskId}" for its outcome)`])
      return EXIT.OK
    }
  }
}
