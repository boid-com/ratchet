/** Turn confirmed findings into held-out checks or separate tasks without disclosing reviewer prose. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { violationLines } from './brief.mjs'
import { fileType, readTextIfExists, walkFiles } from './fsx.mjs'
import { hideHeldoutNames } from './gate.mjs'
import { addFlags, createTask, loadTask, loadTasks, transitionTask, updateTask } from './ledger.mjs'
import { observationKey, observationLines } from './observations.mjs'

/**
 * Turn the holding observations of a late verification into follow-up tasks (FLOW.md F6.3, the bounds of
 * QUALITY.md Q10): one per observation, no hidden check. `deferralRoom` has made sure there is room for
 * every one of them; an observation whose follow-up exists and is unfinished is carried by it.
 * @param {object} ctx
 * @param {object} task
 * @param {object[]} held the holding observations; each gets `consequence` and `followUp`
 * @returns {{ followUps: string[], notMade: number }} `notMade`: observations whose follow-up could not be
 *   made after all; the candidate is then held back
 */
export function deferObservations(ctx, task, held, reproduced = []) {
  const existing = deferredKeys(ctx, task)
  const followUps = []
  let notMade = 0
  for (const entry of held) {
    const key = observationKey(task, entry)
    const made = existing.has(key) ? carrierOf(ctx, key)?.id ?? null : createObservationFollowUp(ctx, task, entry, key, heldOut(ctx, task.id, reproduced))
    if (made === null) {
      notMade += 1
      continue
    }
    if (!existing.has(key)) ctx.journal.append('task.deferred', { taskId: task.id, followUp: made, observation: true })
    existing.add(key)
    if (!followUps.includes(made)) followUps.push(made)
    Object.assign(entry, { consequence: 'deferred', followUp: made })
  }
  return { followUps, notMade }
}

/**
 * The follow-up task of one observation (FLOW.md F6.3): what it takes from its parent (`followUpFields`), a goal
 * that quotes the observation and its evidence, no hidden check, `ready` at once (the supervisor reproduced it,
 * or a second reviewer agreed).
 * @param {object} ctx
 * @param {object} task the parent
 * @param {object} entry the examined observation
 * @param {string} key from `observationKey`
 * @returns {string | null} the follow-up's id; null when the task could not be made
 */
function createObservationFollowUp(ctx, task, entry, key, held) {
  const { task: created, problems } = createTask(ctx, {
    title: `Follow-up to ${task.id}: ${(entry.title === '' ? entry.statement : entry.title).replace(/\s+/g, ' ').slice(0, 80)}`,
    goal: [
      `A review of ${task.id} ("${task.title}") observed a problem that its check does not cover:`,
      '',
      ...observationLines(entry, { held }),
      '',
      `Make the change so that this no longer holds. What ${task.id} delivered must keep working: its check still has to pass.`,
    ].join('\n'),
    ...followUpFields(task),
    finding: { kind: 'observation', key, paths: [] },
  }, { origin: 'verifier' })
  if (problems.length > 0) {
    transitionTask(ctx, created.id, 'rejected', { reason: 'invalid' })
    return null
  }
  transitionTask(ctx, created.id, 'ready', { reason: 'deferred-finding' })
  return created.id
}

/**
 * Turn the reproduced counterexamples of a verdict into extra checks of the task (section 7.4): each
 * gets an id (`V1`, `V2`, ...), its files are stored sealed under `heldout/<taskId>/<checkId>/`, and an
 * entry with `origin: "verifier"` is appended to `extraChecks`. Nothing is added to the contract, the
 * candidate or the plugin's task file.
 *
 * @param {object} ctx
 * @param {string} taskId
 * @param {object[]} reproduced the reproduced counterexamples; each gets its `checkId`
 * @returns {{ id: string, acceptance: number, cmd: string, timeoutSec: number, origin: 'verifier' }[]} the new entries
 */
export function adoptCounterexamples(ctx, taskId, reproduced) {
  if (reproduced.length === 0) return []
  const used = new Set(loadTask(ctx, taskId).extraChecks.map((extra) => extra.id))
  const checks = []
  for (const entry of reproduced) {
    let n = 1
    while (used.has(`V${n}`) || fileType(ctx.paths.heldoutCheckDir(taskId, `V${n}`)) !== null) n += 1
    const id = `V${n}`
    used.add(id)
    const dir = ctx.paths.heldoutCheckDir(taskId, id)
    for (const [path, content] of Object.entries(entry.files)) ctx.integrity.write(join(dir, ...path.split('/')), content)
    entry.checkId = id
    checks.push({ id, acceptance: entry.acceptance, cmd: entry.cmd, timeoutSec: entry.timeoutSec, origin: 'verifier' })
  }
  updateTask(ctx, taskId, (stored) => {
    stored.extraChecks = [...stored.extraChecks, ...checks]
  })
  return checks
}

/** How much lower than its parent a follow-up task is ordered (QUALITY.md Q10): new work goes first. */
const DEFERRED_PRIORITY_STEP = 50

/**
 * Whether the findings of this verification are deferred (QUALITY.md Q10): `verification.lateFindings`
 * is `"defer"` and this is at least round `verification.deferFromRound` for the task. A round is one
 * `verify-fail`; the round being decided now is `task.verifyRounds + 1`.
 * @param {object} config `ctx.config`
 * @param {{ verifyRounds: number }} task
 * @returns {boolean}
 */
export function defersLateFindings(config, task) {
  const { lateFindings, deferFromRound } = config.verification
  return lateFindings === 'defer' && task.verifyRounds + 1 >= deferFromRound
}

/**
 * What every follow-up of a task takes from it (QUALITY.md Q10, FLOW.md F6.3): its acceptance statements, check,
 * protected globs, scope, element and requirements, its dependency and a lower order; and (NX-10) its profile,
 * the files it rewrites with their kill set, and its look. A test steward's follow-up must touch the tests it
 * fixes, and a refactorer's faces the whole suite and the licence (QUALITY.md Q2); before, every follow-up was a
 * builder.
 * @param {object} task the parent
 * @returns {object} task input fields
 */
function followUpFields(task) {
  return {
    acceptance: [...task.acceptance],
    check: { cmd: task.check.cmd, timeoutSec: task.check.timeoutSec },
    protected: [...task.protected],
    scope: [...task.scope],
    deps: [task.id],
    priority: task.priority + DEFERRED_PRIORITY_STEP,
    ...(task.element ? { element: task.element } : {}),
    ...(task.requirements ? { requirements: [...task.requirements] } : {}),
    ...(task.profile ? { profile: task.profile } : {}),
    ...((task.rewrites ?? []).length > 0 ? { rewrites: [...task.rewrites], ...(task.preserve ? { preserve: structuredClone(task.preserve) } : {}) } : {}),
    ...(task.look ? { look: { ...task.look } } : {}),
  }
}

/**
 * Turn the reproduced counterexamples of a late verification into follow-up tasks (QUALITY.md Q10)
 * instead of holding the candidate back. Each follow-up carries the parent's acceptance statements, the
 * parent's check and, as a reviewer-added check, the counterexample itself; it depends on the parent and
 * is ordered after it. A follow-up is `ready` at once: its counterexample was just reproduced by the
 * supervisor, which is the proof of a problem that admission asks for.
 *
 * A counterexample that already has an unfinished follow-up is carried by it. `deferralRoom` has made sure
 * that every counterexample can become, join or stay with a follow-up (QUALITY.md Q10: none is ever
 * dropped).
 *
 * @param {object} ctx
 * @param {object} task the task whose candidate was verified
 * @param {object[]} reproduced the reproduced counterexamples
 * @returns {{ followUps: string[], notMade: number }} `notMade`: counterexamples whose follow-up could not
 *   be made after all; the candidate is then held back
 */
export function deferCounterexamples(ctx, task, reproduced) {
  const existing = deferredKeys(ctx, task)
  const followUps = []
  let notMade = 0
  for (const entry of reproduced) {
    const key = deferredKey(task, entry)
    if (existing.has(key)) {
      const carrier = carrierOf(ctx, key)
      if (carrier === null) notMade += 1
      else if (!followUps.includes(carrier.id)) followUps.push(carrier.id)
      continue
    }
    // One follow-up per statement while nobody has started it: the finding joins it as a further check.
    const open = unstartedFollowUp(ctx, task, entry.acceptance)
    if (open !== null) {
      adoptCounterexamples(ctx, open.id, [{ ...entry }])
      ctx.journal.append('task.deferred', { taskId: task.id, followUp: open.id, acceptance: entry.acceptance, joined: true })
      if (!followUps.includes(open.id)) followUps.push(open.id)
      continue
    }
    const followUp = existing.size >= ctx.config.verification.maxDeferred ? null : createFollowUp(ctx, task, entry, key)
    if (followUp === null) {
      notMade += 1
      continue
    }
    ctx.journal.append('task.deferred', { taskId: task.id, followUp, acceptance: entry.acceptance })
    existing.add(key)
    followUps.push(followUp)
  }
  return { followUps, notMade }
}

/** The statuses of a follow-up that will still be worked on. */
const UNFINISHED = Object.freeze(['proposed', 'ready', 'running', 'gated', 'blocked'])

/**
 * The follow-up that carries a finding already: the task made for its key, while it is unfinished.
 * @param {object} ctx
 * @param {string} key from `deferredKey` or `observationKey`
 * @returns {object | null}
 */
function carrierOf(ctx, key) {
  return loadTasks(ctx).find((other) => other.finding?.key === key && UNFINISHED.includes(other.status)) ?? null
}

/**
 * Whether every finding of a late verification can become follow-up work (QUALITY.md Q10; the owner's
 * decision: "Hold it back"). A reproduced counterexample or a holding observation that
 * cannot is never dropped: the candidate is then held back as under `"block"`, and nothing is deferred.
 * A finding can when its follow-up exists and is unfinished, when it joins an unstarted follow-up on its
 * statement, or when there is room for a new follow-up within `verification.maxDeferred`. A task that is
 * itself a follow-up has none.
 * @param {object} ctx
 * @param {object} task
 * @param {{ counterexamples: readonly object[], observations: readonly object[] }} findings
 * @returns {{ ok: boolean, why: 'follow-up' | 'max-deferred' | 'finished' | null }} `why` the candidate is
 *   held back: it is a follow-up's, there is no room, or the follow-up of a finding is finished
 */
export function deferralRoom(ctx, task, { counterexamples, observations }) {
  if (counterexamples.length + observations.length === 0) return { ok: true, why: null }
  if (task.origin === 'verifier') return { ok: false, why: 'follow-up' }
  const existing = deferredKeys(ctx, task)
  const statements = new Set()
  let needed = 0
  for (const [key, acceptance] of [
    ...counterexamples.map((entry) => [deferredKey(task, entry), entry.acceptance]),
    ...observations.map((entry) => [observationKey(task, entry), null]),
  ]) {
    if (existing.has(key)) {
      if (carrierOf(ctx, key) === null) return { ok: false, why: 'finished' }
      continue
    }
    // Counterexamples on one statement share a follow-up while nobody has started it.
    if (acceptance !== null && (statements.has(acceptance) || unstartedFollowUp(ctx, task, acceptance) !== null)) continue
    if (acceptance !== null) statements.add(acceptance)
    needed += 1
  }
  return existing.size + needed <= ctx.config.verification.maxDeferred ? { ok: true, why: null } : { ok: false, why: 'max-deferred' }
}

/**
 * The follow-up of a task that a new finding on an acceptance statement joins (QUALITY.md Q10): one that
 * carries a reviewer-added check on the same statement and that no worker has started. A reviewer that
 * looks at the next candidate finds the same defect again, in other words: after a hidden check was split
 * off, and when one verdict has several counterexamples for one statement. One task then carries them all.
 * @param {object} ctx
 * @param {{ id: string }} task the parent
 * @param {number} acceptance the index of the violated statement
 * @returns {object | null}
 */
function unstartedFollowUp(ctx, task, acceptance) {
  const prefix = `deferred:${task.id}:`
  return loadTasks(ctx).find((other) => typeof other.finding?.key === 'string' && other.finding.key.startsWith(prefix)
    && other.status === 'ready' && other.attempts.length === 0
    && other.extraChecks.some((extra) => extra.origin === 'verifier' && extra.acceptance === acceptance)) ?? null
}

/**
 * The key of the follow-up a counterexample of a task gets: one follow-up per counterexample.
 * @param {{ id: string }} task
 * @param {{ cmd: string, files: Record<string, string> }} entry
 * @returns {string} `deferred:<task>:<hash>`
 */
function deferredKey(task, entry) {
  return `deferred:${task.id}:${createHash('sha1').update(JSON.stringify([entry.cmd, entry.files])).digest('hex').slice(0, 12)}`
}

/**
 * The keys of the follow-ups a task already has.
 * @param {object} ctx
 * @param {{ id: string }} task
 * @returns {Set<string>}
 */
export function deferredKeys(ctx, task) {
  // FLOW.md F6.3: follow-ups made from observations count against the same maxDeferred.
  const prefixes = [`deferred:${task.id}:`, `observation:${task.id}:`]
  return new Set(loadTasks(ctx).map((other) => other.finding?.key).filter((key) => typeof key === 'string' && prefixes.some((prefix) => key.startsWith(prefix))))
}

/**
 * Make the follow-up task of one counterexample (QUALITY.md Q10): the parent's acceptance statements,
 * check, scope and protected globs, the counterexample as its one reviewer-added check, `ready` at once.
 * @param {object} ctx
 * @param {object} task the parent
 * @param {{ acceptance: number, cmd: string, timeoutSec: number, files: Record<string, string>, violations: string[] }} entry
 * @param {string} key from `deferredKey`
 * @returns {string | null} the follow-up's id; null when the task could not be made
 */
function createFollowUp(ctx, task, entry, key) {
  const statement = task.acceptance[entry.acceptance] ?? ''
  const names = Object.keys(entry.files ?? {})
  const { task: created, problems } = createTask(ctx, {
    title: `Follow-up to ${task.id}: ${statement.replace(/\s+/g, ' ').slice(0, 80)}`,
    goal: [
      `A review of ${task.id} ("${task.title}") found a case in which this acceptance statement does not hold:`,
      statement,
      '',
      ...entry.violations.map((line) => hideHeldoutNames(line, names)),
      '',
      `Make the statement hold in that case too. What ${task.id} delivered must keep working: its check still has to pass.`,
    ].join('\n'),
    ...followUpFields(task),
    finding: { kind: 'deferred', key, paths: [] },
  }, { origin: 'verifier' })
  if (problems.length > 0) {
    transitionTask(ctx, created.id, 'rejected', { reason: 'invalid' })
    return null
  }
  adoptCounterexamples(ctx, created.id, [{ ...entry }])
  transitionTask(ctx, created.id, 'ready', { reason: 'deferred-finding' })
  return created.id
}

/** What the next worker of a task reads after a hidden check was split off. Fixed text (principle 6). */
export const SPLIT_FEEDBACK = 'verify-fail: the previous change passed the task\'s check and failed a hidden check that an earlier review had added. That hidden check has been moved to a task of its own and no longer applies here. Make sure the task\'s check passes on the files in this directory, and stop.'

/**
 * Split a disputed hidden check off its task (QUALITY.md Q10, "A hidden check that keeps failing"): when a
 * candidate failed a reviewer-added check at the done gate and that failure would block the task as
 * `verify-disputed`, the check and its held-out files move to a follow-up task and the task goes on
 * without it. Only under `verification.lateFindings: "defer"`, never for a task that is itself a
 * follow-up, and within `verification.maxDeferred` follow-ups per task.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task the task record before the failed attempt is counted
 * @param {string | null} options.step the done gate's failing step (`extra:<checkId>`)
 * @param {string | null} [options.feedback] the attempt's feedback; its `RATCHET-VIOLATION:` lines go
 *   into the follow-up's goal
 * @returns {{ followUp: string, checkId: string } | null} null when nothing was split
 */
export function splitDisputedCheck(ctx, { task, step, feedback = null }) {
  const { lateFindings, maxRounds, maxDeferred } = ctx.config.verification
  if (lateFindings !== 'defer' || task.verifyRounds < maxRounds || task.origin === 'verifier') return null
  const checkId = typeof step === 'string' && step.startsWith('extra:') ? step.slice('extra:'.length) : null
  const check = task.extraChecks.find((extra) => extra.id === checkId && extra.origin === 'verifier')
  if (check === undefined) return null
  const entry = entryOfCheck(ctx, task, check, violationLines(feedback ?? ''))
  const existing = deferredKeys(ctx, task)
  const key = deferredKey(task, entry)
  if (existing.has(key) || existing.size >= maxDeferred) return null
  const followUp = moveCheckToFollowUp(ctx, task, check, entry, key)
  return followUp === null ? null : { followUp, checkId: check.id }
}

/**
 * A reviewer-added check of a task as the counterexample it was adopted from: its command, its held-out
 * files and the violation lines the follow-up's goal will show.
 * @param {object} ctx
 * @param {{ id: string }} task
 * @param {{ id: string, acceptance: number, cmd: string, timeoutSec: number }} check
 * @param {string[]} violations
 * @returns {{ acceptance: number, cmd: string, timeoutSec: number, files: Record<string, string>, violations: string[] }}
 */
function entryOfCheck(ctx, task, check, violations) {
  const dir = ctx.paths.heldoutCheckDir(task.id, check.id)
  const files = Object.fromEntries(walkFiles(dir).map((path) => [path, readTextIfExists(join(dir, ...path.split('/'))) ?? '']))
  return { acceptance: check.acceptance, cmd: check.cmd, timeoutSec: check.timeoutSec, files, violations }
}

/**
 * Move one reviewer-added check of a task to a follow-up task of its own: the follow-up is made, the check
 * and its held-out files leave the task, and the task gets the flag `deferred`.
 * @param {object} ctx
 * @param {object} task
 * @param {{ id: string, acceptance: number }} check
 * @param {object} entry from `entryOfCheck`
 * @param {string} key from `deferredKey`
 * @param {object} [fields] further fields of the `task.deferred` event
 * @returns {string | null} the follow-up's id; null when it could not be made (nothing was moved)
 */
function moveCheckToFollowUp(ctx, task, check, entry, key, fields = {}) {
  const followUp = createFollowUp(ctx, task, entry, key)
  if (followUp === null) return null
  updateTask(ctx, task.id, (stored) => {
    stored.extraChecks = stored.extraChecks.filter((extra) => extra.id !== check.id)
  })
  ctx.integrity.removeTree(ctx.paths.heldoutCheckDir(task.id, check.id))
  addFlags(ctx, task.id, ['deferred'])
  ctx.journal.append('task.deferred', { taskId: task.id, followUp, acceptance: check.acceptance, checkId: check.id, disputed: true, ...fields })
  return followUp
}

/**
 * The `RATCHET-VIOLATION:` lines the supervisor last showed a worker for a reviewer-added check: the lines
 * of the paragraph that starts `Extra check <id> (` in the newest feedback that has one (the round that
 * adopted the check, or a done gate it failed since). The feedback of an attempt is in the sealed task
 * record; `verify.json` is evidence, which code run in a gate can write, and is not read here.
 * @param {{ attempts: readonly { feedback?: string | null }[] }} task
 * @param {string} checkId
 * @param {readonly (string | null)[]} [newer] feedback texts newer than the task's attempts, newest first
 * @returns {string[]} empty when no feedback names the check
 */
export function violationsOfCheck(task, checkId, newer = []) {
  const texts = [...newer, ...task.attempts.map((attempt) => attempt.feedback).reverse()]
  for (const text of texts) {
    if (typeof text !== 'string') continue
    const lines = text.split('\n')
    const start = lines.findIndex((line) => line.startsWith(`Extra check ${checkId} (`))
    if (start === -1) continue
    const blank = lines.findIndex((line, index) => index > start && line.trim() === '')
    const found = violationLines(lines.slice(start, blank === -1 ? lines.length : blank).join('\n'))
    if (found.length > 0) return found
  }
  return []
}

/**
 * What the next worker of a task reads after its hidden checks were moved away because a worker reported
 * that it could not go on. Fixed text (principle 6): nothing of the report is carried over.
 */
export const REPORT_SPLIT_FEEDBACK = 'blocked-report: the previous worker reported that it could not go on while this task carried hidden checks from an earlier review. Those hidden checks have been moved to tasks of their own and no longer apply here. Make sure the task\'s check passes on the files in this directory, and stop.'

/**
 * Split the reviewer-added checks off a task whose worker filed a blocked report (QUALITY.md Q10, "A worker
 * that reports a block"). A worker cannot see a hidden check, and a real worker that finds it cannot
 * satisfy one together with the task's check does not fail it at the done gate: it reports a block. That
 * report would put the dispute before a person and hold the task back, which is what `lateFindings:
 * "defer"` is chosen to avoid. So every reviewer-added check moves to a follow-up task of its own and the
 * task goes on without them. The report decides nothing about the checks: each still has to pass, in a task
 * that can block and be ruled on by itself.
 *
 * All of the checks or none: a task that kept one hidden check would stop its next worker the same way.
 * Never for a task that is itself a follow-up, and only within `verification.maxDeferred` follow-ups.
 * Only from round `verification.deferFromRound` on (`defersLateFindings`): before it, a reviewer's finding
 * holds the candidate back and is the task's own work, so a report about it asks a person as section 6.3
 * says. And only for a report about a hidden check (`reportNamesHiddenCheck`): a block about anything else
 * leaves the checks where they are (NX-9; before, every report moved them, at any round).
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task the task record before the attempt is counted
 * @param {object | null} options.report the worker's valid blocked report
 * @param {string | null} [options.feedback] the done gate's feedback of this attempt, when it has one: the
 *   newest violation lines of a check that failed there
 * @returns {{ followUp: string, checkId: string }[] | null} null when nothing was split (the task is then
 *   blocked as before); otherwise one entry per check, and the task carries no reviewer-added check
 */
export function splitReportedChecks(ctx, { task, report, feedback = null }) {
  const { maxDeferred } = ctx.config.verification
  if (!defersLateFindings(ctx.config, task) || task.origin === 'verifier') return null
  const checks = task.extraChecks.filter((extra) => extra.origin === 'verifier')
  if (checks.length === 0 || !reportNamesHiddenCheck(report, checks)) return null
  const existing = deferredKeys(ctx, task)
  const entries = checks.map((check) => {
    const entry = entryOfCheck(ctx, task, check, violationsOfCheck(task, check.id, [feedback]))
    return { check, entry, key: deferredKey(task, entry) }
  })
  const keys = new Set(entries.map(({ key }) => key))
  if (keys.size < entries.length || existing.size + entries.length > maxDeferred || entries.some(({ key }) => existing.has(key))) return null
  const moved = []
  for (const { check, entry, key } of entries) {
    const followUp = moveCheckToFollowUp(ctx, task, check, entry, key, { reported: true })
    // A follow-up that could not be made leaves its check with the task: the split is not complete.
    if (followUp === null) return null
    moved.push({ followUp, checkId: check.id })
  }
  return moved
}

/**
 * Whether a worker's blocked report is about a hidden check (QUALITY.md Q10): it names one by its id (`V1`) or
 * by what the supervisor calls it ("hidden check", "extra check"). A worker never sees a hidden check, only
 * those names in its feedback, so they are the only way it can say that its block is about one.
 * @param {{ summary?: string, blocker?: string, request?: string, resumeCondition?: string, verification?: string[] } | null} report
 * @param {readonly { id: string }[]} checks the task's reviewer-added checks
 * @returns {boolean}
 */
export function reportNamesHiddenCheck(report, checks) {
  if (report === null) return false
  const text = [report.summary, report.blocker, report.request, report.resumeCondition, ...(report.verification ?? [])].filter((part) => typeof part === 'string').join('\n')
  if (/\b(hidden|extra) checks?\b/i.test(text)) return true
  return checks.some((check) => new RegExp(`(^|[^A-Za-z0-9_])${check.id.replace(/[^A-Za-z0-9_]/g, '\\$&')}($|[^A-Za-z0-9_])`).test(text))
}

/**
 * What no worker may see of a task (principle 6), for telling it observations: the files of its hidden checks
 * and of the counterexamples reproduced in this review, by path and by content.
 * @param {object} ctx
 * @param {string} taskId
 * @param {readonly { files?: Record<string, string> }[]} reproduced
 * @returns {{ paths: string[], contents: string[] }}
 */
export function heldOut(ctx, taskId, reproduced) {
  const paths = new Set()
  const contents = new Set()
  for (const extra of loadTask(ctx, taskId).extraChecks) {
    if (extra.origin !== 'verifier') continue
    const dir = ctx.paths.heldoutCheckDir(taskId, extra.id)
    for (const rel of walkFiles(dir)) {
      paths.add(rel)
      const content = readTextIfExists(join(dir, ...rel.split('/')))
      if (content) contents.add(content)
    }
  }
  for (const entry of reproduced) {
    for (const [path, content] of Object.entries(entry.files ?? {})) {
      paths.add(path)
      if (content) contents.add(content)
    }
  }
  return { paths: [...paths], contents: [...contents] }
}
