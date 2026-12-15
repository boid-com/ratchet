/** Admit, inspect, edit and guide tasks. Mutations use the ledger and supervisor lock. */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { admitArea, areaAdmissionProblems, areasOn, loadAreas } from './areas.mjs'
import { assuranceOf, elementAcceptance, followUpsOf } from './assurance.mjs'
import { settleSetAsideQuestions, suitePending } from './batch.mjs'
import { requestCancel } from './cancel.mjs'
import {
  actorFields, brief, humanAction, numberOption, open, refuseAgent, table, taskSummary, taskWait, usage,
  waitLine,
} from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { approveTask, contractFromRef, giveContract, integrationTip, refuseRetryWithoutCheck, submitTasks } from './contract.mjs'
import { discoveryTaskProblems } from './discovery.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { openEscalations, resolveEscalation } from './escalations.mjs'
import { ensureDir, jsonText, parseJson, sha256, writeAtomic } from './fsx.mjs'
import { deliverLive, guidanceRefusals, withdrawLive } from './guidance.mjs'
import {
  DEFAULT_LOOK_TIMEOUT, HUMAN_HOLD, TASK_STATUSES, addGuidance, clearGuidance, editTask, loadTask,
  loadTasks, orderTasks, replaceTask, retryTask, transitionTask, updateTask,
} from './ledger.mjs'
import { missionProblems } from './mission.mjs'

/**
 * Print what the contract gate said about submitted tasks, and pick the exit code.
 * @param {object} cli
 * @param {readonly { taskId: string, admitted: boolean, result: string, detail: string, status: string }[]} results
 * @returns {number} 0 when every task was admitted, 4 when one was stored as rejected
 */
function reportAdmission(cli, results) {
  const tasks = results.map((result) => ({ taskId: result.taskId, admitted: result.admitted, result: result.result, detail: result.detail, status: result.status }))
  cli.print(
    { tasks },
    tasks.length === 0
      ? ['no task was given']
      : tasks.map((task) => (task.admitted
        ? `${task.taskId}: admitted, ${task.status}`
        : `${task.taskId}: ${task.status} (${task.result})${task.detail === '' ? '' : `: ${brief(task.detail, 600)}`}`)),
  )
  return tasks.every((task) => task.admitted) ? EXIT.OK : EXIT.NO
}

/**
 * The `--look CMD [--look-timeout SEC]` options of `task add` and `task edit` (FLOW.md F6.4).
 * @param {object} cli
 * @param {string} command for the usage message
 * @returns {{ cmd: string, timeoutSec?: number } | null}
 */
function lookOption(cli, command) {
  const { options } = cli
  const timeout = numberOption(cli, 'look-timeout', { exclusiveMin: 0 })
  if (options.look === undefined) {
    if (timeout !== null) throw usage(`${command}: --look-timeout goes with --look`)
    return null
  }
  if (typeof options.look !== 'string' || options.look.trim() === '') throw usage(`${command}: --look needs a command`)
  return timeout === null ? { cmd: options.look } : { cmd: options.look, timeoutSec: timeout }
}

/** `ratchet task add ...`: create one task and run the contract gate. */
export async function cmdTaskAdd(cli) {
  const { options } = cli
  for (const name of ['title', 'goal', 'check']) {
    if (typeof options[name] !== 'string' || options[name].trim() === '') throw usage(`task add needs --${name}`)
  }
  const input = { title: options.title, goal: options.goal, check: { cmd: options.check } }
  const timeout = numberOption(cli, 'timeout', { exclusiveMin: 0 })
  if (timeout !== null) input.check.timeoutSec = timeout
  const priority = numberOption(cli, 'priority')
  if (priority !== null) input.priority = priority
  if (options.id !== undefined) input.id = options.id
  if (options.accept !== undefined) input.acceptance = options.accept
  if (options.element !== undefined) input.element = options.element
  if (options.area !== undefined) input.area = options.area
  if (options.requirement !== undefined) input.requirements = options.requirement
  if (options.protect !== undefined) input.protected = options.protect
  if (options.scope !== undefined) input.scope = options.scope
  if (options.dep !== undefined) input.deps = options.dep
  // QUALITY.md Q2: the worker's profile for this task, and the tests a test steward may rewrite.
  if (options.profile !== undefined) input.profile = options.profile
  if (options.rewrite !== undefined) input.rewrites = options.rewrite
  // FLOW.md F6.4: the task's look, run on its candidates for the reviewer.
  const look = lookOption(cli, 'task add')
  if (look !== null) input.look = look
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async (signal) => {
    await integrationTip(ctx)
    if (options['contract-ref'] !== undefined) input.contract = await contractFromRef(ctx, { ref: options['contract-ref'] })
    const results = await submitTasks(ctx, [input], { origin: 'human', unprotected: options.unprotected === true, signal })
    humanAction(cli, ctx, { action: 'task.add', taskIds: results.map((result) => result.taskId) })
    return reportAdmission(cli, results)
  })
}

/** `ratchet task import <file.json>`: create tasks from a JSON array of partial task records. */
export async function cmdTaskImport(cli) {
  const file = resolve(cli.cwd, cli.args[0])
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code)) throw error
    throw new RatchetError('E_NOT_FOUND_FILE', `task import: cannot read ${file} (${error.code})`, { file })
  }
  let records
  try {
    records = parseJson(text, file)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    throw usage(`task import: ${file} is not valid JSON`)
  }
  if (!Array.isArray(records)) throw usage(`task import: ${file} must hold a JSON array of task records`)
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async (signal) => {
    await integrationTip(ctx)
    const results = await submitTasks(ctx, records, { signal })
    if (results.length > 0) humanAction(cli, ctx, { action: 'task.import', taskIds: results.map((result) => result.taskId) })
    return reportAdmission(cli, results)
  })
}

/** `ratchet task list [--status S]...`: read the ledger. */
export async function cmdTaskList(cli) {
  const wanted = cli.options.status ?? []
  for (const status of wanted) {
    if (!TASK_STATUSES.includes(status)) throw usage(`task list: unknown status ${JSON.stringify(status)} (one of ${TASK_STATUSES.join(', ')})`)
  }
  const ctx = await open(cli)
  const tasks = orderTasks(loadTasks(ctx)).filter((task) => wanted.length === 0 || wanted.includes(task.status))
  cli.print(
    // Section 11.3: --full prints the whole records.
    { tasks: cli.options.full === true ? tasks : tasks.map(taskSummary) },
    tasks.length === 0
      ? ['no tasks']
      : table([
          ['ID', 'STATUS', 'TIER', 'ATTEMPTS', 'FLAGS', 'TITLE'],
          ...tasks.map((task) => [task.id, `${task.status}${task.statusReason === '' ? '' : ` (${task.statusReason})`}`, String(task.tier), String(task.attempts.length), task.flags.join(',') || '-', brief(task.title, 80)]),
        ]),
  )
  return EXIT.OK
}

/**
 * @param {object} task
 * @param {readonly object[]} escalations the open escalations about the task
 * @returns {string[]} `task show` as text
 */
function taskLines(task, escalations) {
  const lines = [
    `${task.id}: ${task.title}`,
    `status: ${task.status}${task.statusReason === '' ? '' : ` (${task.statusReason})`}`,
    `kind: ${task.kind}, priority: ${task.priority}, origin: ${task.origin}, tier: ${task.tier}`,
    `counters: failedInTier ${task.failedInTier}, verifyRounds ${task.verifyRounds}, rebaseRetries ${task.rebaseRetries}, blockedBumped ${task.blockedBumped}`,
    `flags: ${task.flags.join(', ') || 'none'}`,
    `goal: ${task.goal}`,
  ]
  if (task.acceptance.length > 0) lines.push('acceptance:', ...task.acceptance.map((statement, index) => `  ${index}. ${statement}`))
  lines.push(`check: ${task.check.cmd} (timeout ${task.check.timeoutSec} s)`)
  for (const check of task.extraChecks) lines.push(`extra check ${check.id} (${check.origin}${check.acceptance === null ? '' : `, acceptance ${check.acceptance}`}): ${check.cmd} (timeout ${check.timeoutSec} s)`)
  if (task.metric !== null) lines.push(`metric: ${task.metric.cmd} (${task.metric.direction}, minEffect ${task.metric.minEffect}${task.metric.relative ? ' relative' : ''}, ${task.metric.minPairs} to ${task.metric.maxPairs} pairs, alpha ${task.metric.alpha})`)
  if (task.entry !== null) lines.push(`entry: ${task.entry.cmd} (timeout ${task.entry.timeoutSec} s)`)
  if (task.look) lines.push(`look: ${task.look.cmd} (timeout ${task.look.timeoutSec} s)`)
  lines.push(`protected: ${task.protected.join(', ') || 'none of its own'}`)
  lines.push(`scope: ${task.scope.join(', ') || 'anything not forbidden'}`)
  lines.push(`deps: ${task.deps.join(', ') || 'none'}`)
  if (task.contract.files.length > 0) lines.push(`contract: ${task.contract.files.join(', ')} (commit ${task.contract.commit})`)
  if (task.accepted !== null) lines.push(`accepted: ${task.accepted.commit} at ${task.accepted.at} (receipt ${task.accepted.receipt})`)
  if (task.review !== null) lines.push(`reviewed: ${task.review.ackedAt}`)
  if (task.assurance !== undefined) lines.push(`assurance: ${task.assurance.level} (${task.assurance.basis.join('; ')})`)
  if (task.lease !== null) lines.push(`lease: attempt ${task.lease.attempt} since ${task.lease.startedAt}`)
  if (task.attempts.length > 0) {
    lines.push('attempts:')
    lines.push(...table(task.attempts.map((attempt) => [
      `  ${attempt.n}`,
      `tier ${attempt.tier}`,
      String(attempt.runner ?? '-'),
      `${attempt.outcome}${attempt.cause ? ` (${attempt.cause})` : ''}`,
      attempt.ended === null ? 'no worker ran' : `${attempt.ended}${attempt.killReason ? ` (${attempt.killReason})` : ''}`,
      String(attempt.evidence ?? ''),
    ])))
    // FLOW.md F5.3: what the worker said it left open or did not run.
    for (const attempt of task.attempts) {
      for (const item of attempt.open ?? []) lines.push(`  ${attempt.n} open: ${brief(item, 300)}`)
      for (const item of attempt.notVerified ?? []) lines.push(`  ${attempt.n} not verified: ${brief(item, 300)}`)
    }
    // FLOW.md F6.4: what each try's look made, and whether its reviewer was shown it.
    for (const attempt of task.attempts.filter((entry) => entry.look)) {
      const names = attempt.look.images.map((image) => image.name)
      lines.push(`  try ${attempt.n} look (${attempt.look.state}): ${names.length === 0 ? 'no image' : names.join(', ')}${names.length === 0 ? '' : attempt.look.looked ? '; looked at by the reviewer' : '; not looked at (the reviewer runner cannot read images)'}`)
    }
  }
  for (const fix of task.testFixes ?? []) {
    // Section 7.9: the fixes of a test that was found broken.
    const files = [...new Set([...(fix.files ?? []), ...(fix.contractFiles ?? [])])]
    lines.push(`test fix ${fix.n} (${fix.by}, ${fix.at}): ${fix.status}${files.length > 0 ? `, ${files.join(', ')}` : ''}${fix.appliedTo ? ` -> ${fix.appliedTo}` : ''}`)
    for (const problem of fix.problems ?? []) lines.push(`  problem: ${brief(problem.claim, 300)}`)
    if (fix.summary) lines.push(`  fix: ${brief(fix.summary, 300)}`)
    if (fix.review !== null && fix.review !== undefined) lines.push(`  review: ${fix.review.verdict ?? 'undetermined'}${fix.review.findings?.length > 0 ? ` (${brief(fix.review.findings.join('; '), 300)})` : ''}`)
    if (fix.detail) lines.push(`  detail: ${brief(fix.detail, 300)}`)
    if (fix.escalation) lines.push(`  question: ${fix.escalation}`)
    // The diff a waiting test fix would apply, as its question carries it.
    const asked = escalations.find((escalation) => escalation.id === fix.escalation)
    if (fix.status === 'awaiting-approval' && typeof asked?.context?.diff === 'string' && asked.context.diff !== '') {
      lines.push('  diff:', ...asked.context.diff.replace(/\s+$/, '').split('\n').map((line) => `    ${line}`))
    }
  }
  for (const escalation of escalations) lines.push(`open escalation ${escalation.id} (${escalation.kind}): ${brief(escalation.question, 300)}`)
  lines.push(`created ${task.createdAt}, updated ${task.updatedAt}`)
  return lines
}

/** `ratchet task show <id>`. */
export async function cmdTaskShow(cli) {
  const ctx = await open(cli)
  const stored = loadTask(ctx, cli.args[0])
  // FLOW.md F5.2: finished work says who checked it; any other task is shown as it is stored.
  const finished = stored.status === 'accepted' || stored.status === 'merged'
  // FL-11: accepted on its tests while the batched suite has not passed on it: at most `checked`.
  const pending = finished ? await suitePending(ctx, { tasks: [stored] }) : new Set()
  const shown = finished ? { ...stored, assurance: assuranceOf(stored, { elementAccepted: elementAcceptance(ctx)(stored), suitePending: pending.has(stored.id), followUps: followUpsOf(loadTasks(ctx), stored.id) }) } : stored
  // FLOW.md F3.1: why a ready task has not started, when areas are on.
  const task = areasOn(ctx.config) ? { ...shown, area: stored.area ?? null, wait: taskWait(ctx, stored) } : shown
  cli.print(task, [...taskLines(task, openEscalations(ctx, { taskId: task.id })), ...(task.wait ? [waitLine(task.wait)] : [])])
  return EXIT.OK
}

/** `ratchet task approve <id>... | --all`: run the contract gate again and make the tasks ready. */
export async function cmdTaskApprove(cli) {
  const all = cli.options.all === true
  if (all === (cli.args.length > 0)) throw usage('task approve takes task ids, or --all')
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async (signal) => {
    const ids = all ? orderTasks(loadTasks(ctx).filter((task) => task.status === 'proposed')).map((task) => task.id) : [...new Set(cli.args)]
    // Everything is checked before the first task is touched.
    for (const id of ids) {
      const task = loadTask(ctx, id)
      if (task.status !== 'proposed') {
        throw new RatchetError('E_TRANSITION', `task ${id} is ${task.status}; only a proposed task can be approved`, { taskId: id, from: task.status, to: 'ready' })
      }
    }
    if (ids.length > 0) await integrationTip(ctx)
    const results = []
    for (const id of ids) results.push(await approveTask(ctx, id, { signal }))
    if (ids.length > 0) humanAction(cli, ctx, { action: 'task.approve', taskIds: ids })
    if (ids.length === 0) {
      cli.print({ tasks: [] }, ['no task is proposed'])
      return EXIT.OK
    }
    return reportAdmission(cli, results)
  })
}

/**
 * Tell the human which escalations about a task are still open after a command that changed the task.
 * @param {object} ctx
 * @param {string} taskId
 * @returns {string[]} lines for the command's output
 */
function stillOpen(ctx, taskId) {
  return openEscalations(ctx, { taskId }).map((escalation) => `${escalation.id} (${escalation.kind}) is still open: close it with ratchet decide ${escalation.id} "<your ruling>"`)
}

/**
 * RR-30: the questions about a task that a command changing it closed (ratchet closes a question about a task's
 * fate once the task reached a final status).
 * @param {object} ctx
 * @param {string} taskId
 * @param {readonly string[]} before the ids of the task's open questions before the command
 * @returns {string[]} the ids no longer open
 */
function settledSince(ctx, taskId, before) {
  const open = new Set(openEscalations(ctx, { taskId }).map(({ id }) => id))
  return before.filter((id) => !open.has(id))
}

/** `ratchet task reject <id>`: status `superseded`, reason `human-reject`. */
export async function cmdTaskReject(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    const before = openEscalations(ctx, { taskId: cli.args[0] }).map(({ id }) => id)
    const task = transitionTask(ctx, cli.args[0], 'superseded', { reason: 'human-reject', by: 'human' })
    const closed = settledSince(ctx, task.id, before)
    humanAction(cli, ctx, { action: 'task.reject', taskId: task.id })
    cli.print({ task: taskSummary(task), closed }, [
      `${task.id}: superseded (human-reject)`,
      ...(closed.length === 0 ? [] : [`closed ${closed.join(', ')}: the task is withdrawn, so nothing is left to decide`]),
      ...stillOpen(ctx, task.id),
    ])
    return EXIT.OK
  })
}

/** `ratchet task replace <old> <accepted>`. */
export async function cmdTaskReplace(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async () => {
    const before = openEscalations(ctx, { taskId: cli.args[0] }).map(({ id }) => id)
    const { task, replacement, resumed } = await replaceTask(ctx, ...cli.args)
    // RR-30: withdrawing the task already closed the questions about its fate; the operator's answer closes the rest.
    for (const { id } of openEscalations(ctx, { taskId: task.id })) {
      resolveEscalation(ctx, id, { answer: `The operator confirmed that accepted task ${replacement.id} replaces ${task.id}.` })
    }
    const closed = settledSince(ctx, task.id, before)
    humanAction(cli, ctx, { action: 'task.replace', taskId: task.id, replacementId: replacement.id, resumed, closed })
    cli.print({ taskId: task.id, replacementId: replacement.id, resumed, closed }, [
      `${task.id} was replaced by accepted work ${replacement.id}.`,
      ...(resumed.length === 0 ? [] : [`Ready to continue: ${resumed.join(', ')}.`]),
    ])
    return EXIT.OK
  })
}

/** `ratchet task retry <id>`: a failed or blocked task returns to ready with its counters reset. */
export async function cmdTaskRetry(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async () => {
    // FLOW.md F25.3: as for "decide --retry", a task held for a check file that is still nowhere is not retried.
    await refuseRetryWithoutCheck(ctx, loadTask(ctx, cli.args[0]), { command: `task retry ${cli.args[0]}` })
    const task = retryTask(ctx, cli.args[0], { reason: 'human-retry' })
    humanAction(cli, ctx, { action: 'task.retry', taskId: task.id })
    cli.print({ task: taskSummary(task) }, [`${task.id}: ready (tier ${task.tier}, counters reset)`, ...stillOpen(ctx, task.id)])
    return EXIT.OK
  })
}

/** The fields `task edit` takes, by option (section 11.4). */
const EDIT_OPTIONS = Object.freeze({ title: 'title', goal: 'goal', accept: 'acceptance', scope: 'scope', protect: 'protected', dep: 'deps', requirement: 'requirements', area: 'area' })

/** Further rule-1 problems of a task record: the mission's and discovery's rules (section 7.1). */
function ruleOneProblems(ctx) {
  return (record) => [...missionProblems(ctx, record), ...discoveryTaskProblems(ctx, record), ...areaAdmissionProblems(ctx, record)]
}

/**
 * Record a field edit (section 11.4): the human action, `task.edited`, and the previous values in
 * `evidence/<id>/0/edit-<seq>.json`, named by the `task.edited` event's sequence number so that two edits
 * made at the same moment (neither takes the lock) never write the same file (not sealed; history only).
 * @param {object} cli
 * @param {object} ctx
 * @param {string} id
 * @param {{ fields: string[], before: Record<string, unknown> }} done
 * @param {Record<string, unknown>} action the `human.action` fields
 * @returns {void}
 */
function recordEdit(cli, ctx, id, done, action) {
  humanAction(cli, ctx, action)
  const event = ctx.journal.append('task.edited', { taskId: id, fields: done.fields, ...actorFields(cli) })
  const dir = ctx.paths.evidenceDir(id, 0)
  ensureDir(dir)
  writeAtomic(join(dir, `edit-${event.seq}.json`), jsonText({ at: ctx.clock.iso(), seq: event.seq, fields: done.fields, before: done.before, ...actorFields(cli) }))
}

/** `ratchet task priority <id> <n>`: set a waiting task's priority (section 11.4); takes no lock. */
export async function cmdTaskPriority(cli) {
  const [id, raw] = cli.args
  const priority = raw.trim() === '' ? Number.NaN : Number(raw)
  if (!Number.isInteger(priority)) throw usage(`task priority needs an integer priority, got ${JSON.stringify(raw)}`)
  const ctx = await open(cli)
  const done = editTask(ctx, id, { priority }, { problemsOf: ruleOneProblems(ctx) })
  if (done.fields.length > 0) recordEdit(cli, ctx, id, done, { action: 'task.priority', taskId: id, before: done.before.priority, after: priority })
  cli.print({ task: taskSummary(done.task), fields: done.fields, before: done.before }, [
    done.fields.length === 0 ? `${id}: priority is already ${priority}` : `${id}: priority ${done.before.priority} -> ${priority}; the next dispatch decision uses it`,
  ])
  return EXIT.OK
}

/** `ratchet task edit <id> [--title T] [--goal G] [--accept S]... ...`: change a waiting task's fields (section 11.4); takes no lock. */
export async function cmdTaskEdit(cli) {
  const [id] = cli.args
  const { options } = cli
  const changes = {}
  for (const [option, field] of Object.entries(EDIT_OPTIONS)) {
    if (options[option] !== undefined) changes[field] = options[option]
  }
  if (options['no-deps'] === true) {
    if (options.dep !== undefined) throw usage('task edit takes --dep or --no-deps, not both')
    changes.deps = []
  }
  const priority = numberOption(cli, 'priority', { integer: true })
  if (priority !== null) changes.priority = priority
  // FLOW.md F6.4: a new look, or none.
  const look = lookOption(cli, 'task edit')
  if (look !== null && options['no-look'] === true) throw usage('task edit takes --look or --no-look, not both')
  if (look !== null) changes.look = { cmd: look.cmd, timeoutSec: look.timeoutSec ?? DEFAULT_LOOK_TIMEOUT }
  if (options['no-look'] === true) changes.look = null
  if (Object.keys(changes).length === 0) {
    throw usage('task edit needs at least one of --title, --goal, --accept, --scope, --protect, --dep, --no-deps, --requirement, --priority, --area, --look, --no-look')
  }
  const ctx = await open(cli)
  if (changes.acceptance !== undefined) refuseAgent(cli, ctx, 'task edit --accept')
  // FLOW.md F3.3: moved into an area with an empty scope, the task takes the area's paths.
  const filled = areasOn(ctx.config) && typeof changes.area === 'string' && (changes.scope ?? loadTask(ctx, id).scope).length === 0
    ? admitArea(loadAreas(ctx), { area: changes.area, scope: [] })
    : null
  if (filled?.scopeFrom === 'area') changes.scope = filled.scope
  const done = editTask(ctx, id, changes, { problemsOf: ruleOneProblems(ctx) })
  if (done.fields.length > 0) recordEdit(cli, ctx, id, done, { action: 'task.edit', taskId: id, fields: done.fields })
  if (done.fields.includes('area')) ctx.journal.append('task.area', { taskId: id, area: done.task.area, by: cli.by ?? 'human', ...(filled?.scopeFrom === 'area' ? { scopeFrom: 'area' } : {}) })
  cli.print({ task: taskSummary(done.task), fields: done.fields, before: done.before }, [
    done.fields.length === 0 ? `${id}: nothing changed` : `${id}: changed ${done.fields.join(', ')}; the next attempt's brief uses the new text`,
  ])
  return EXIT.OK
}

/** `ratchet task hold <id> "<why>"`: a ready task waits until it is released (section 11.4); takes the lock. */
export async function cmdTaskHold(cli) {
  const [id, ...words] = cli.args
  const why = words.join(' ').trim()
  if (why === '') throw usage('task hold needs a reason: ratchet task hold <id> "<why>"')
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    const current = loadTask(ctx, id)
    if (current.status !== 'ready') {
      throw new RatchetError('E_TRANSITION', `task ${id} is ${current.status}; only a ready task can be held`, { taskId: id, from: current.status, to: 'blocked' })
    }
    const task = transitionTask(ctx, id, 'blocked', { reason: HUMAN_HOLD, by: 'human' })
    humanAction(cli, ctx, { action: 'task.hold', taskId: id, why })
    cli.print({ task: taskSummary(task), why }, [`${id}: held (${why}); "ratchet task retry ${id}" releases it`])
    return EXIT.OK
  })
}

/**
 * `ratchet task cancel <id> "<reason>" [--attempt N] [--hold]` (section 11.9): stop the worker running the task
 * now; with `--attempt`, only if the try it runs is try N. No lock.
 */
export async function cmdTaskCancel(cli) {
  const [id, ...words] = cli.args
  const reason = words.join(' ').trim()
  if (reason === '') throw usage('task cancel needs a reason: ratchet task cancel <id> "<why>" [--attempt N] [--hold]')
  const attempt = numberOption(cli, 'attempt', { min: 1, integer: true })
  const ctx = await open(cli)
  const hold = cli.options.hold === true
  const entry = requestCancel(ctx, { taskId: id, reason, hold, attempt, actor: actorFields(cli) })
  humanAction(cli, ctx, { action: 'task.cancel', taskId: id, attempt: entry.attempt, hold })
  cli.print({ taskId: id, attempt: entry.attempt, hold }, [
    `${id}: try ${entry.attempt} is cancelled at the run monitor's next check; the task then ${hold ? 'is held' : 'returns to the queue'}`,
  ])
  return EXIT.OK
}

/**
 * `ratchet task tell <id> "<text>"`: guidance for a task (section 11.5), stored in its record and, when a
 * worker that reads its inbox runs the task now, given to it at its next step. `--clear [<guidanceId>]`
 * withdraws what waits. Takes no lock.
 */
export async function cmdTaskTell(cli) {
  const [id, ...words] = cli.args
  const ctx = await open(cli)
  if (cli.options.clear === true) {
    if (words.length > 1) throw usage('task tell --clear takes at most one guidance id')
    const cleared = clearGuidance(ctx, id, words[0] ?? null)
    // A running worker may not have read them yet: take them out of its inbox too, if still there.
    const live = withdrawLive(ctx, loadTask(ctx, id), cleared)
    if (cleared.length > 0) {
      ctx.journal.append('guidance.cleared', { taskId: id, guidanceIds: cleared, reason: 'operator', ...actorFields(cli) })
      humanAction(cli, ctx, { action: 'task.tell.clear', taskId: id, guidanceIds: cleared })
    }
    cli.print({ taskId: id, cleared, tooLate: live.tooLate }, [
      cleared.length === 0 ? `${id}: no guidance was waiting` : `${id}: cleared ${cleared.join(', ')}`,
      ...(live.tooLate.length === 0 ? [] : [`${id}: the running worker had already read ${live.tooLate.join(', ')}`]),
    ])
    return EXIT.OK
  }
  const text = words.join(' ').trim()
  if (text === '') throw usage('task tell needs the guidance text: ratchet task tell <id> "<text>"')
  const refusals = guidanceRefusals(ctx, loadTask(ctx, id), text)
  if (refusals.length > 0) {
    throw new RatchetError('E_USAGE_GUIDANCE', `the guidance is refused: ${refusals.join('; ')}. Nothing was stored.`, { taskId: id, refusals })
  }
  const { task, entry } = addGuidance(ctx, id, { text, by: cli.by ?? 'human' })
  const live = deliverLive(ctx, task, entry)
  ctx.journal.append('task.told', { taskId: id, guidanceId: entry.id, chars: entry.text.length, sha256: sha256(entry.text), live, ...actorFields(cli) })
  humanAction(cli, ctx, { action: 'task.tell', taskId: id, guidanceId: entry.id, live })
  cli.print({ taskId: id, guidanceId: entry.id, live, state: entry.state }, [
    live ? `${id}: ${entry.id} sent to the running worker; it reads it at its next step` : `${id}: ${entry.id} waits for the next try's brief`,
  ])
  return EXIT.OK
}

/** `ratchet task drop-check <id> <checkId>`: remove a verifier-added extra check and its held-out files. */
export async function cmdTaskDropCheck(cli) {
  const [id, checkId] = cli.args
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'task drop-check')
  return locked(cli, ctx, {}, () => {
    const before = loadTask(ctx, id)
    const check = before.extraChecks.find((entry) => entry.id === checkId)
    if (check === undefined) throw new RatchetError('E_NOT_FOUND_CHECK', `task ${id} has no extra check ${JSON.stringify(checkId)}`, { taskId: id, checkId })
    if (check.origin !== 'verifier') {
      throw new RatchetError('E_USAGE_CHECK', `extra check ${checkId} of task ${id} was not added by the verifier (origin ${check.origin}); drop-check removes verifier-added checks only`, { taskId: id, checkId })
    }
    const task = updateTask(ctx, id, (stored) => {
      stored.extraChecks = stored.extraChecks.filter((entry) => entry.id !== checkId)
    })
    ctx.integrity.removeTree(ctx.paths.heldoutCheckDir(id, checkId))
    humanAction(cli, ctx, { action: 'task.drop-check', taskId: id, checkId })
    cli.print({ task: taskSummary(task), dropped: checkId, extraChecks: task.extraChecks.map((entry) => entry.id) }, [`${id}: dropped extra check ${checkId} (${task.extraChecks.length} left)`])
    return EXIT.OK
  })
}

/** `ratchet task contract <id> --contract-ref REF` (FLOW.md F15.4). Under the lock. */
export async function cmdTaskContract(cli) {
  const [id] = cli.args
  const ref = cli.options['contract-ref']
  if (ref === undefined || ref === '') throw usage('task contract needs --contract-ref REF: the commit that adds the test files')
  const ctx = await open(cli)
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const given = await giveContract(ctx, id, { ref, by: cli.by ?? 'human', signal })
    // `commit`: the commit the person named (FLOW.md F20: set-aside work given to a task); `contract`: the one built from it.
    humanAction(cli, ctx, { action: 'task.contract', taskId: id, files: given.files, commit: await ctx.git.resolveCommit(ref), contract: given.commit })
    // FLOW.md F20: set-aside work given to a task is settled; its question closes once all of it is.
    const settled = settleSetAsideQuestions(ctx)
    cli.print({ task: taskSummary(given.task), commit: given.commit, files: given.files, ...(settled.length === 0 ? {} : { settled }) }, [
      `${id}: contract ${given.files.join(', ')} (${given.commit}); the task is ${given.task.status}`,
      'the files reach the integration branch only when the task is accepted',
      ...(settled.length === 0 ? [] : [`closed ${settled.join(', ')}: all the set-aside work it asked about is settled`]),
    ])
    return EXIT.OK
  })
}
