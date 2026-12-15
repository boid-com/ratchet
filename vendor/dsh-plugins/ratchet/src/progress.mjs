import { projectAuthorized } from './authorization.mjs'
import { discoveryView, discoveryReady, discoveryComplete, loadDiscovery, requirementTrace } from './discovery.mjs'
import { missionHash } from './mission.mjs'
/**
 * `ratchet progress` (DESIGN.md section 10.1): progress toward the human's goal, in plain words. The
 * other reports describe the supervisor (holds, gates, attempts); this one answers "what can I do in the
 * product now that I could not before, what is being built, what is next, and what needs me", grouped by
 * the goal's own areas: the bold labels of the numbered success criteria in GOAL.md
 * ("1. **Menu system**: ..."). A task belongs to the area whose criterion shares the most words with its
 * title and goal, or to the area whose `progress.areas` keywords it names; otherwise to "Other".
 *
 * It also holds the plain words the other human-facing outputs share (section 10.2): the leading lines of
 * `status` and `digest` (`progressHeadline`), what a stop or a notice means (`stopWords`, `noticeWords`),
 * how a try ended (`outcomeWords`), and the notification text of holds and notices (`notifyText`).
 */
import { dispatchCandidates, loadTasks } from './ledger.mjs'
import { activeEscalations, openEscalations } from './escalations.mjs'
import { projectTexts } from './brief.mjs'
import { exists } from './fsx.mjs'
import { standingConditions } from './holds.mjs'
import { planningBlocker } from './planner.mjs'
import { loadState } from './state.mjs'
import { assuranceCounts, assuranceSentence, elementAcceptance } from './assurance.mjs'
import { stoppedSentence, stoppedTime } from './stopped.mjs'

const STOP = new Set(['with', 'from', 'that', 'this', 'into', 'have', 'every', 'each', 'their', 'there', 'them', 'they', 'then', 'than', 'when', 'what', 'which', 'while', 'must', 'should', 'only', 'also', 'more', 'less', 'over', 'under', 'after', 'before', 'about', 'your', 'make', 'made', 'like', 'feel', 'game', 'task', 'tasks', 'test', 'tests', 'file', 'files', 'src', 'edit', 'add', 'adds', 'new', 'per'])

/** The words of a text worth matching on: lower case, at least 4 letters, not a stop word. */
function words(text) {
  return new Set(String(text ?? '').toLowerCase().match(/[a-z][a-z-]{3,}/g)?.map((word) => word.replace(/s$/, '')).filter((word) => !STOP.has(word)) ?? [])
}

/**
 * The goal's areas: each numbered success criterion with a bold label, in order.
 * @param {string} goal the text of GOAL.md
 * @returns {{ name: string, text: string }[]}
 */
export function goalAreas(goal) {
  const areas = []
  for (const line of String(goal ?? '').split('\n')) {
    const found = /^\s*\d+\.\s+\*\*([^*]+)\*\*\s*:?\s*(.*)$/.exec(line)
    if (found !== null) areas.push({ name: found[1].trim(), text: `${found[1]} ${found[2]}` })
    else if (areas.length > 0 && /^\s{2,}\S/.test(line)) areas[areas.length - 1].text += ` ${line.trim()}`
  }
  return areas
}

/**
 * The area a task belongs to.
 * @param {object} task
 * @param {{ name: string, text: string }[]} areas
 * @param {Record<string, string[]>} [keywords] `progress.areas`: extra keywords per area name
 * @returns {string} an area name, or "Other"
 */
export function areaOf(task, areas, keywords = {}) {
  return areaMatcher(areas, keywords)(task)
}

/** Tokenize the criteria once. A word used by fewer criteria is a stronger match. */
function areaMatcher(areas, keywords) {
  const spread = new Map()
  const criteria = areas.map(({ name, text }) => {
    const terms = words(text)
    for (const term of terms) spread.set(term, (spread.get(term) ?? 0) + 1)
    const extra = (keywords[name] ?? []).map((keyword) => String(keyword).toLowerCase().replace(/s$/, ''))
    return { name, terms, extra }
  })
  return (task) => {
    const own = words(`${task.title} ${task.goal}`)
    const title = words(task.title)
    let best = { name: 'Other', score: 0 }
    for (const { name, terms, extra } of criteria) {
      let score = 0
      for (const term of terms) if (own.has(term)) score += (title.has(term) ? 2 : 1) / spread.get(term)
      for (const keyword of extra) if (own.has(keyword)) score += 3
      if (score > best.score) best = { name, score }
    }
    return best.name
  }
}

/**
 * Why a task's last attempt did not succeed, in plain words.
 * @param {object | undefined} attempt
 * @returns {string}
 */
export function plainReason(attempt) {
  if (attempt === undefined) return 'no attempt yet'
  if (attempt.killReason === 'timeout' || attempt.killReason === 'stall') return 'the worker ran out of time before finishing'
  if (attempt.killReason === 'loop' || attempt.killReason === 'error-loop') return 'the worker got stuck repeating the same step'
  switch (attempt.outcome) {
    case 'gate-fail': return "the change did not pass the task's test, or it broke an existing test"
    case 'verify-fail': return 'an independent review found a case the change gets wrong'
    case 'scope-violation': return 'the change touched files the task was not allowed to change'
    case 'no-change': return 'the worker made no change'
    case 'too-large': return 'the change was far larger than the task allows'
    case 'infra': return 'a problem in the test setup or the machine, not in the change'
    case 'blocked-report': return 'the worker reported it cannot proceed and asked a question'
    default: return attempt.outcome ?? 'unknown'
  }
}

/**
 * What is happening to a task whose test was found wrong (section 7.9), in plain words; null for any
 * other task.
 * @param {object} task
 * @returns {string | null}
 */
export function testFixWords(task, config = {}) {
  if (task.status !== 'blocked' || task.statusReason !== 'check-broken') return null
  const fix = Array.isArray(task.testFixes) ? task.testFixes.at(-1) : undefined
  if (fix?.status === 'awaiting-approval' && projectAuthorized(config)) return 'a repair to the test is waiting for independent review; ratchet retries automatically'
  if (fix?.status === 'awaiting-approval') return 'a repair to the test is ready for the operator to review'
  if (fix?.status === 'failed' || fix?.status === 'declined') return 'the test could not be fixed automatically and needs an operator review'
  return 'the test for this task was wrong and is being fixed'
}

const minutesAgo = (now, iso) => Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
const ago = (minutes) => (minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`)

/** Product decisions have explicit discovery records. Technical questions go to the run operator. */
export function clientDecisions(discovery) {
  const userDecisions = []
  if (discovery) {
    for (const q of discovery.questions.filter((q) => q.required && !q.answer)) userDecisions.push({ id: 'discovery:' + q.id, taskId: null, question: q.prompt, command: `ratchet discovery answer ${q.id} "<client answer>"` })
    if (discovery.phase !== 'building' && discovery.revision) userDecisions.push({ id: 'discovery:plan', taskId: null, question: 'Review the product requirements and isolated elements before approving this plan.', command: 'ratchet discovery show' })
    for (const e of discovery.elements.filter((e) => e.state === 'client-review')) userDecisions.push({ id: 'discovery:' + e.id, taskId: null, question: `Review ${e.title} against its checklist and accept the preview or request changes.`, command: 'ratchet discovery show' })
  }
  return userDecisions
}

/** Decisions for the owner and issues for the operator, derived from this report's records. */
export function attentionReport(ctx, tasks, discovery = discoveryView(ctx), open = undefined) {
  const userDecisions = projectAuthorized(ctx.config) ? [] : clientDecisions(discovery)
  const operatorIssues = activeEscalations(ctx, tasks, open).map(({ id, taskId, kind }) => ({ id, taskId, kind }))
  return { userDecisions, operatorIssues }
}

/**
 * Read the large records once per request. A report takes no lock, so a second scan can mix
 * two different ticks. Never retain these inputs between commands or HTTP requests.
 * @param {object} ctx
 * @param {number} [sinceHours] length of the reporting window
 * @returns {{ state: object, tasks: object[], open: object[], events: object[], standing: object, now: number, stoppedForHuman: object }}
 */
export function reportInputs(ctx, sinceHours = 24) {
  const state = loadState(ctx)
  const tasks = loadTasks(ctx)
  const open = openEscalations(ctx)
  const events = ctx.journal.read()
  const now = ctx.clock.now().getTime()
  const { stoppedForHuman } = stoppedTime(events, { since: now - sinceHours * 3_600_000, now })
  return { state, tasks, open, events, standing: standingConditions(ctx, { state, tasks, open }), now, stoppedForHuman }
}

/**
 * The progress report: the facts, grouped by area.
 * @param {object} ctx
 * @param {{ sinceHours?: number, pending?: Set<string> | null, facts?: ReturnType<typeof reportInputs> }} [options]
 * @returns {object}
 */
export function progressReport(ctx, { sinceHours = 24, pending = null, facts = reportInputs(ctx, sinceHours) } = {}) {
  const { state, tasks, open, events, standing, now } = facts
  const since = now - sinceHours * 3600000
  const areas = goalAreas(projectTexts(ctx).goal)
  const classify = areaMatcher(areas, ctx.config.progress?.areas ?? {})
  const doneAt = new Map()
  const running = new Map()
  let lastBatch
  for (const event of events) {
    if (event.type === 'task.status' && ['accepted', 'satisfied'].includes(event.to)) doneAt.set(event.taskId, event.ts)
    if (event.type === 'attempt.start') running.set(event.taskId, event)
    if (event.type === 'batch.result' && typeof event.summary === 'string' && event.summary !== '') lastBatch = event
  }
  const groups = new Map([...areas.map((area) => [area.name, []]), ['Other', []]])
  for (const task of tasks) {
    if (['rejected', 'superseded'].includes(task.status)) continue
    groups.get(classify(task)).push(task)
  }
  const ready = dispatchCandidates(tasks, ctx)
  const nextIds = new Set(ready.slice(0, 6).map((task) => task.id))
  const discovery = discoveryView(ctx)
  const attention = attentionReport(ctx, tasks, discovery, open)
  const report = { areas: [], needsYou: attention.userDecisions, operatorIssues: attention.operatorIssues, struggling: [], fixingTests: [], pace: null }
  if (discovery) {
    report.discovery = discovery
    report.requirementTrace = requirementTrace(loadDiscovery(ctx)?.approved, tasks)
  }
  for (const [name, list] of groups) {
    if (list.length === 0) continue
    const done = list.filter((task) => ['accepted', 'merged', 'satisfied'].includes(task.status))
    report.areas.push({
      name,
      done: done.length,
      awaitingOperatorReview: list.filter((task) => task.status === 'accepted').length,
      queued: list.filter((task) => ['ready', 'proposed', 'blocked'].includes(task.status)).length,
      recent: done.filter((task) => doneAt.has(task.id) && Date.parse(doneAt.get(task.id)) >= since).map((task) => ({ id: task.id, title: task.title, at: doneAt.get(task.id) })).sort((a, b) => b.at.localeCompare(a.at)),
      now: list.filter((task) => task.status === 'running' || task.status === 'gated').map((task) => ({ id: task.id, title: task.title, startedAt: running.get(task.id)?.ts ?? null, attempt: running.get(task.id)?.attempt ?? null })),
      next: list.filter((task) => nextIds.has(task.id)).map((task) => ({ id: task.id, title: task.title })),
    })
  }
  report.struggling = tasks
    .filter((task) => ['ready', 'blocked', 'failed'].includes(task.status) && task.attempts.filter((attempt) => attempt.outcome !== 'aborted').length >= 2)
    .map((task) => ({ id: task.id, title: task.title, attempts: task.attempts.length, reason: testFixWords(task, ctx.config) ?? plainReason(task.attempts.at(-1)) }))
    .slice(0, 5)
  report.fixingTests = tasks.map((task) => ({ id: task.id, title: task.title, words: testFixWords(task, ctx.config) })).filter((entry) => entry.words !== null)
  let finished = 0
  let last = null
  for (const ts of doneAt.values()) {
    if (Date.parse(ts) >= since) finished += 1
    if (last === null || ts > last) last = ts
  }
  report.pace = { sinceHours, finished, lastFinishedMinutesAgo: last === null ? null : minutesAgo(now, last) }
  // Principle 10: how long work stood still waiting for a person, and what stops it now, in plain words.
  report.stopped = { ms: facts.stoppedForHuman.ms, now: stoppedNow(ctx, standing.holds) }
  // Even when work is allowed, a planning limit can leave the queue empty.
  report.planning = planningBlocker(ctx, { state, tasks })?.detail ?? null
  if (discovery && !discoveryReady(ctx) && !discoveryComplete(ctx)) report.stopped.now.push(projectAuthorized(ctx.config) ? 'waiting for a valid discovery specification or passing element checks' : 'waiting for the planned client questions or element reviews')
  if (ctx.config.roles.manager) report.manager = state.manager ?? { result: 'not yet reviewed' }
  if (ctx.config.mission.enforce) {
    const proof = state.missionEvidence
    const fresh = proof?.commit === state.integration && proof?.policyHash === missionHash(ctx.config)
    report.requirements = Object.entries(ctx.config.mission.requirements).map(([id, r]) => ({ id, source: r.source, disposition: r.disposition, state: r.disposition === 'excluded' && r.checks.length === 0 ? 'not-applicable' : fresh ? proof.requirements[id]?.state ?? 'unverified' : 'unverified' }))
  }
  report.suite = lastBatch === undefined ? null : { summary: lastBatch.summary, minutesAgo: minutesAgo(now, lastBatch.ts) }
  // FLOW.md F5: who checked the finished work.
  // `pending`: accepted tasks the batched suite has not passed on yet (FL-11), which are at most `checked`.
  report.assurance = assuranceCounts(tasks, elementAcceptance(ctx), pending === null ? undefined : (task) => pending.has(task.id))
  return report
}

/**
 * Words the human-facing text never uses (section 10.2): ratchet's internal terms. Matched at the start of
 * a word, so "holds" and "gated" count too.
 */
export const INTERNAL_TERMS = Object.freeze(['gate', 'ledger', 'hold', 'dispatch', 'tick', 'tier', 'escalation', 'integration', 'attempt', 'sentinel', 'seal', 'canary', 'baseline'])

/**
 * The internal terms a text uses.
 * @param {string} text
 * @returns {string[]} the terms found, in `INTERNAL_TERMS` order
 */
export function internalTermsIn(text) {
  const lower = String(text ?? '').toLowerCase()
  return INTERNAL_TERMS.filter((term) => new RegExp(`\\b${term}`).test(lower))
}

/** What a stop is, in words for the person who can end it. */
const STOP_WORDS = Object.freeze({
  'review-queue': 'the operator review queue is full',
  escalations: 'the operator issue queue is full',
  'no-progress': 'too many tries failed in a row; see what failed, then run "ratchet resume"',
  audit: 'the review found a serious problem; answer its question above',
  'integration-checked-out': 'the branch with the finished work is checked out in one of your worktrees',
  baseline: 'the project\'s own tests fail on the current version; ratchet checks again by itself',
  infra: 'the worker program does not start; ratchet checks again by itself',
  verification: 'finished work waits for its review; ratchet continues by itself',
  'goal-met': 'the goal is met',
})

/** What a notice is about, in plain words; nothing is stopped by any of them. */
const NOTICE_WORDS = Object.freeze({
  'review-queue': 'finished work is available for operator review',
  escalations: 'several issues are open for operator review',
  'no-progress': 'many tries in a row failed; tasks that have not failed go first',
  'goal-edited': 'GOAL.md was changed and waits for "ratchet goal approve"; work goes on under the approved goal',
  'paused-long': 'the run has been paused for a long time and nobody has resumed it; "ratchet resume" continues',
  'dispatch-skipped': 'some ready tasks will not start as they stand, because they no longer fit the approved specification; replan them',
  planning: 'planning cannot add work now; the notice says why and what lifts it',
  'frontier-budget': 'the day\'s frontier budget refuses some roles until the UTC day rolls over',
})

/**
 * FLOW.md F25: notices whose notification names what ratchet recorded (who paused, since when and why; which
 * ready tasks will not start, and why) and says plainly what stands still, instead of "nothing has stopped".
 */
const NOTICE_LEADS = Object.freeze({
  'paused-long': 'Ratchet is still paused',
  'dispatch-skipped': 'Some ready tasks are not being started',
  planning: 'No new tasks are being planned',
  'frontier-budget': 'The frontier budget limits work today',
})

/**
 * What a stop of new work means, in plain words, for the person who can end it.
 * @param {string} kind a hold kind (section 9.3)
 * @param {string} [fallback] for a kind without words
 * @returns {string}
 */
export function stopWords(kind, fallback = 'new work is stopped for a reason ratchet did not name') {
  return STOP_WORDS[kind] ?? fallback
}

/**
 * What a notice is about, in plain words.
 * @param {string} kind a notice kind (section 9.3)
 * @param {string} [fallback] for a kind without words
 * @returns {string}
 */
export function noticeWords(kind, fallback = 'something you may want to know about; nothing is stopped') {
  return NOTICE_WORDS[kind] ?? fallback
}

/** How a try ended, in plain words, for outcomes `plainReason` does not cover. */
const OUTCOME_WORDS = Object.freeze({
  accepted: 'done: it passed every check and was kept',
  satisfied: 'already done: the task\'s check passed before any change',
  'contract-conflict': 'could not start: its test files clash with the current version',
  'check-missing': 'could not start: its check names a test file that exists nowhere',
  'tamper-reject': 'thrown away: it changed the tests it is judged by',
  'not-improved': 'no measurable improvement',
  trespass: 'stopped: it went looking at ratchet\'s own records',
  'verify-held': 'passed its check; waiting for the independent review',
  'integration-conflict': 'passed, but clashed with work finished in the meantime',
  aborted: 'interrupted (paused, stopped or cancelled)',
  crashed: 'interrupted by a crash',
})

/**
 * How one try ended, in plain words.
 * @param {{ outcome?: string, killReason?: string | null } | undefined} attempt an attempt record
 * @returns {string}
 */
export function outcomeWords(attempt) {
  if (attempt === undefined || attempt === null) return 'not tried yet'
  if (attempt?.outcome === 'accepted' || attempt?.outcome === 'satisfied' || attempt?.outcome === 'verify-held') return OUTCOME_WORDS[attempt.outcome]
  if (attempt?.killReason === 'silence') return 'the worker went silent and was stopped'
  if (attempt?.killReason === 'trespass') return OUTCOME_WORDS.trespass
  if (attempt?.killReason === 'halt') return 'stopped when ratchet stopped'
  if (attempt?.killReason === 'cancel') return 'stopped by hand (task cancel), this try only; not counted as a failure'
  const plain = plainReason(attempt)
  if (plain !== attempt?.outcome) return plain
  return OUTCOME_WORDS[attempt.outcome] ?? 'ended'
}

/**
 * The text of a notification for a hold or a notice that was just set, in plain words (section 10.1).
 * @param {{ event: 'hold' | 'notice', kind: string, reason?: string, escalationId?: string | null }} options
 *   `reason` is the condition as ratchet recorded it, used for a kind without words and for a notice that
 *   names what was recorded (`NOTICE_LEADS`)
 * @returns {string}
 */
export function notifyText({ event, kind, reason = '', escalationId = null }) {
  const question = escalationId === null || escalationId === undefined ? '' : ` A question for you is open (${escalationId}; "ratchet progress" shows it).`
  if (event === 'hold') return `New work has stopped: ${stopWords(kind, reason || 'for a reason ratchet did not name')}.${question}`
  if (Object.hasOwn(NOTICE_LEADS, kind)) return `${NOTICE_LEADS[kind]}: ${reason || noticeWords(kind)}.${question}`
  return `For your information (nothing has stopped): ${noticeWords(kind, reason || 'something you may want to know about')}.${question}`
}

/**
 * Why no new work can start now, in plain words.
 * @param {object} ctx
 * @param {readonly object[]} holds active holds from this report
 * @returns {string[]}
 */
function stoppedNow(ctx, holds) {
  const reasons = []
  if (exists(ctx.paths.halt())) reasons.push('ratchet stopped itself because something changed that it cannot trust; run "ratchet status" and then "ratchet unhalt"')
  if (exists(ctx.paths.pause())) reasons.push('you paused it ("ratchet resume" continues)')
  for (const hold of holds) reasons.push(STOP_WORDS[hold.kind] ?? hold.reason)
  return reasons
}

/**
 * The report as text for a person: plain words, no internal terms.
 * @param {object} report from `progressReport`
 * @param {{ now: number }} options
 * @returns {string[]}
 */
export function progressLines(report, { now }) {
  const lines = ['Progress toward the goal (GOAL.md)', '']
  if (report.discovery) lines.push(`Product planning: ${report.discovery.phase.replaceAll('-', ' ')}. Use ratchet discovery show for review cards.`, '')
  if (report.requirementTrace) {
    const { requirements, unlinked } = report.requirementTrace
    const linked = requirements.filter((r) => r.finished.length)
    lines.push(`Finished tasks reference ${linked.length} of ${requirements.length} required outcomes. ${unlinked.length} current tasks lack explicit requirement links.`)
  }
  for (const area of report.areas) {
    const parts = [`${area.done} finished`]
    if (area.awaitingOperatorReview > 0) parts.push(`${area.awaitingOperatorReview} available for operator review`)
    if (area.now.length > 0) parts.push(`${area.now.length} being built`)
    parts.push(`${area.queued} planned`)
    lines.push(`${area.name}: ${parts.join(', ')}`)
    for (const task of area.recent) lines.push(`  done ${ago(minutesAgo(now, task.at))}: ${task.title}`)
    for (const task of area.now) lines.push(`  being built now${task.startedAt ? ` (${minutesAgo(now, task.startedAt)} min in)` : ''}: ${task.title}`)
    for (const task of area.next) lines.push(`  next: ${task.title}`)
  }
  lines.push('')
  if (report.needsYou.length === 0) lines.push('Nothing needs your decision.')
  else {
    lines.push(`Needs your decision (${report.needsYou.length}):`)
    for (const item of report.needsYou) lines.push(`  ${item.question} (answer with: ${item.command ?? `ratchet decide ${item.id} "<your answer>"`})`)
  }
  if (report.operatorIssues?.length > 0) lines.push(`Open issues for the run operator: ${report.operatorIssues.length}. Details: ratchet escalations.`)
  if (report.struggling.length > 0) {
    lines.push('Not going well:')
    for (const task of report.struggling) lines.push(`  ${task.title}: ${task.attempts} tries; last time ${task.reason}`)
  }
  const struggling = new Set(report.struggling.map((task) => task.id))
  const fixing = (report.fixingTests ?? []).filter((task) => !struggling.has(task.id))
  if (fixing.length > 0) {
    lines.push('Tests being fixed:')
    for (const task of fixing) lines.push(`  ${task.title}: ${task.words}`)
  }
  const pace = report.pace
  lines.push(`Pace: ${pace.finished} finished in the last ${pace.sinceHours} h${pace.lastFinishedMinutesAgo === null ? '' : `; the latest ${ago(pace.lastFinishedMinutesAgo)}`}.`)
  if (report.assurance?.done > 0) lines.push(`Who checked the finished work: ${assuranceSentence(report.assurance)}.`)
  if (report.stopped !== undefined) {
    lines.push(stoppedSentence({ ms: report.stopped.ms, now: false }, pace.sinceHours))
    if (report.stopped.now.length > 0) lines.push(`No new work starts now: ${report.stopped.now.join('; ')}.`)
    if (typeof report.planning === 'string') lines.push(`No new tasks are being planned: ${report.planning}.`)
  }
  if (report.suite !== null && report.suite !== undefined) lines.push(`${report.suite.summary.replace(/\.$/, '')} (${ago(report.suite.minutesAgo)}).`)
  return lines
}

/**
 * Two or three lines of goal progress for the top of `status` and `digest` (section 10.1): what is
 * finished, being built and planned with the pace; the same by area; what needs the human and what
 * stops new work now.
 * @param {object} report from `progressReport`
 * @param {{ areaChars?: number }} [options] the longest the line by area may be
 * @returns {string[]}
 */
export function progressHeadline(report, { areaChars = 400 } = {}) {
  const total = (pick) => report.areas.reduce((sum, area) => sum + pick(area), 0)
  const done = total((area) => area.done)
  const waiting = total((area) => area.awaitingOperatorReview)
  const building = total((area) => area.now.length)
  const planned = total((area) => area.queued)
  const pace = report.pace
  const latest = pace.lastFinishedMinutesAgo === null ? '' : `, the latest ${ago(pace.lastFinishedMinutesAgo)}`
  const lines = []
  if (report.discovery) {
    const d = report.discovery
    lines.push(`Product planning: ${d.phase.replaceAll('-', ' ')}; ${d.questions.filter((q) => q.required && !q.answer).length} client answers needed; ${d.elements.filter((e) => e.state === 'accepted').length}/${d.elements.length} elements accepted.`)
  }
  if (report.requirements) {
    const required = report.requirements.filter((r) => r.disposition === 'required')
    lines.push(`Required behaviors: ${required.filter((r) => r.state === 'pass').length}/${required.length} verified on the current version.`)
  }
  if (report.manager?.result?.summary) lines.push(`Manager: ${report.manager.result.summary}`)
  if (done + building + planned === 0) lines.push(`Goal progress: no tasks yet; ${pace.finished} finished in the last ${pace.sinceHours} h${latest}.`)
  else {
    lines.push(`Goal progress: ${done} of ${done + building + planned} tasks finished${waiting > 0 ? ` (${waiting} available for operator review)` : ''}, ${building} being built, ${planned} planned; ${pace.finished} finished in the last ${pace.sinceHours} h${latest}.`)
    const areas = report.areas.map((area) => {
      const parts = [`${area.done} finished`]
      if (area.now.length > 0) parts.push(`${area.now.length} being built`)
      if (area.queued > 0) parts.push(`${area.queued} planned`)
      return `${area.name} ${parts.join(', ')}`
    }).join('; ')
    const line = `By area: ${areas}.`
    lines.push(line.length <= areaChars ? line : `${line.slice(0, Math.max(0, areaChars - 3))}...`)
  }
  const asks = report.needsYou.length === 0 ? 'Nothing needs your decision' : `${report.needsYou.length} question${report.needsYou.length === 1 ? '' : 's'} for you ("ratchet progress" shows ${report.needsYou.length === 1 ? 'it' : 'them'})`
  const stops = report.stopped?.now ?? []
  const planning = typeof report.planning === 'string' ? ` No new tasks are being planned: ${report.planning}.` : ''
  lines.push((stops.length === 0 ? `${asks}; new work is not stopped.` : `${asks}. No new work starts now: ${stops.join('; ')}.`) + planning)
  return lines
}
