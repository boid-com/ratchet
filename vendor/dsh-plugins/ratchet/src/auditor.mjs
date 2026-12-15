/**
 * The audit (DESIGN.md section 7.6): a fresh-context auditor steps back and judges the whole project
 * against the goal. Its findings count only with evidence the supervisor reproduces.
 *
 * - **Due** when `roles.auditor` is set and `state.activeTicksSinceAudit >= audit.everyTicks` or
 *   `state.acceptedSinceAudit >= audit.everyAccepted` (0 switches a rule off).
 * - **Inputs**: `GOAL.md`, `DECISIONS.md`, a table of tasks, the metrics of section 10 and the diff stat
 *   since the last audit. No worker transcript, no earlier audit.
 * - **Evidence**: a `file` item shows only that a reference resolves and never supports a finding. A
 *   `cmd` item supports its finding when the supervisor's own run, in a fresh scratch repository of
 *   integration after `project.setup`, ends in the stated `expect` state; for `expect: "fail"` the output
 *   must also contain a `RATCHET-VIOLATION:` line, so a command that cannot run supports nothing. After
 *   the commands ran the integrity manifest is verified, before any finding takes effect (section 9.6).
 * - A finding without a supported item is discarded and counted (`unsupportedFindings`).
 * - **Effects**: a supported `critical` finding adds the hold `audit` and opens an `audit` escalation
 *   listing the supported findings and the questions; a verdict `escalate` without one opens an `audit`
 *   escalation carrying the questions and adds no hold; a verdict `replan` makes a plan due on this tick.
 *
 * An audit without parseable output is `undetermined` and has no effect beyond the role retry cap.
 */
import { isObject } from './records.mjs'
import { join } from 'node:path'
import { auditorPrompt, projectTexts, taskTable, violationLines } from './brief.mjs'
import { budgetStatus, journalBudgetBlock } from './budget.mjs'
import { boundedTimeout } from './config.mjs'
import { isRatchetError } from './errors.mjs'
import { assertSealed, openEscalation, openEscalations, resolveEscalation } from './escalations.mjs'
import { ensureDir, listDir, readFileLimited, readJsonIfExists, writeAtomic, writeJson } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { hasHold, noteRoleResult, refreshHolds } from './holds.mjs'
import { integrationRef, loadTasks } from './ledger.mjs'
import { changeState, runStep } from './regression.mjs'
import { loadState } from './state.mjs'
import { nextRecordNumber, runFreshRole } from './verifier.mjs'

/** The most evidence commands of one audit the supervisor runs; further ones support nothing. */
export const MAX_EVIDENCE_COMMANDS = 20

/** The longest one evidence command may run, in seconds (never more than `audit.timeoutSec`). */
export const EVIDENCE_TIMEOUT_SEC = 300

const MAX_OUTPUT_READ_BYTES = 4 * 1024 * 1024
const MAX_STAT_FILES = 200

/**
 * Whether an audit is due (section 7.6).
 * @param {object} ctx
 * @param {{ state: object }} options
 * @returns {boolean}
 */
export function auditDue(ctx, { state }) {
  const { roles, audit } = ctx.config
  if (roles.auditor === null) return false
  // An unanswered critical audit already holds dispatch and says what a new audit would: nothing has run
  // since. Auditing again would only spend frontier calls (the first overnight run made 16 such audits).
  if (Array.isArray(state.holds) && state.holds.some((hold) => hold.kind === 'audit')) return false
  // RR-9: nor while the day's budget would refuse the auditor: the audit would be due, and refused, on every tick.
  if (!budgetStatus(ctx, { runner: roles.auditor, role: 'auditor', state }).available) return false
  return (audit.everyTicks > 0 && state.activeTicksSinceAudit >= audit.everyTicks)
    || (audit.everyAccepted > 0 && state.acceptedSinceAudit >= audit.everyAccepted)
}

/**
 * Whether the supervisor's own run of an evidence command supports its finding (section 7.6): the run
 * ends in the stated `expect` state, and for `expect: "fail"` it printed a `RATCHET-VIOLATION:` line.
 * @param {'pass' | 'fail'} expect
 * @param {'pass' | 'fail' | 'undetermined'} state the tri-state result of the supervisor's run
 * @param {string} output what the command printed
 * @returns {boolean}
 */
export function evidenceSupports(expect, state, output) {
  if (state !== expect) return false
  return expect !== 'fail' || violationLines(output).length > 0
}

/**
 * The integration commit the last recorded audit looked at, or null.
 * @param {object} ctx
 * @returns {string | null}
 */
function lastAuditedCommit(ctx) {
  const numbers = listDir(ctx.paths.auditsDir()).filter((name) => /^[1-9]\d{0,8}$/.test(name)).map(Number).sort((a, b) => b - a)
  for (const n of numbers) {
    let record = null
    try {
      record = readJsonIfExists(join(ctx.paths.auditDir(n), 'result.json'), null)
    } catch (error) {
      if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    }
    if (isObject(record) && record.result !== 'undetermined' && typeof record.integration === 'string') return record.integration
  }
  return null
}

/**
 * The diff stat of the integration branch since the last audit, as text for the auditor's prompt. Before
 * the first audit it is the work integration has that the main branch does not.
 * @param {object} ctx
 * @param {string} tip the integration tip
 * @returns {Promise<{ from: string | null, text: string }>}
 */
async function diffStatSince(ctx, tip) {
  let from = lastAuditedCommit(ctx)
  if (from !== null && (await ctx.git.resolveCommit(from)) === null) from = null
  if (from === null) {
    const main = await ctx.git.resolveRef(`refs/heads/${ctx.config.mainBranch}`)
    from = main === null ? null : await ctx.git.mergeBase(main, tip)
  }
  if (from === null) return { from, text: 'No earlier point to compare with is known.' }
  if (from === tip) return { from, text: '' }
  const stat = await ctx.git.numstat(from, tip)
  const lines = stat.files.slice(0, MAX_STAT_FILES).map((file) => `${file.binary ? 'bin' : `+${file.added} -${file.deleted}`}\t${file.path}`)
  if (stat.files.length > MAX_STAT_FILES) lines.push(`... and ${stat.files.length - MAX_STAT_FILES} more files`)
  lines.push(`${stat.files.length} files changed, ${stat.added} lines added, ${stat.deleted} lines deleted (${from.slice(0, 12)}..${tip.slice(0, 12)})`)
  return { from, text: lines.join('\n') }
}

/**
 * @param {string} file
 * @param {string} tail
 * @returns {string} the stored output of a command, as far as it is read back
 */
function storedOutput(file, tail) {
  try {
    const read = readFileLimited(file, MAX_OUTPUT_READ_BYTES)
    if (read === null) return tail
    const text = read.data.toString('utf8')
    return read.truncated ? `${text}\n${tail}` : text
  } catch (error) {
    if (!isRatchetError(error, 'E_FILE_NOT_REGULAR')) throw error
    return tail
  }
}

/**
 * Check every evidence item of every finding (section 7.6) and say which findings are supported.
 *
 * Each `cmd` item runs in its own fresh scratch repository of `commit`, after `project.setup`, for at
 * most `EVIDENCE_TIMEOUT_SEC`; its output is stored as `evidence-<finding>-<item>.out`. At most
 * `MAX_EVIDENCE_COMMANDS` commands are run per audit. A `file` item is looked up in the commit's tree.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.commit the integration tip
 * @param {readonly { index: number, severity: string, claim: string, evidence: object[] }[]} options.findings
 *   the findings of a validated audit (`structured.readStructured`)
 * @param {(name: string) => string} options.recordFile where the command output is stored
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ findings: object[], aborted: boolean }>} each finding with `supported` and, per
 *   evidence item, `{ ..., supported, state, detail, violations, tail, output }` (`cmd`) or
 *   `{ ..., supported: false, resolves }` (`file`)
 */
export async function checkEvidence(ctx, { commit, findings, recordFile, signal = null }) {
  const timeoutSec = boundedTimeout(ctx.config, 'auditor', EVIDENCE_TIMEOUT_SEC)
  const checked = []
  let commands = 0
  let aborted = false
  for (const finding of findings) {
    const evidence = []
    for (const [at, item] of finding.evidence.entries()) {
      if (item.type === 'file') {
        const resolves = item.valid && (await ctx.git.run(['cat-file', '-e', `${commit}:${item.path}`])).state === 'pass'
        evidence.push({ type: 'file', path: item.path, supported: false, resolves, detail: item.valid ? '' : item.problems.join('; ') })
        continue
      }
      const entry = { type: 'cmd', cmd: item.cmd, expect: item.expect, supported: false, state: null, detail: '', violations: [], tail: '', output: null }
      evidence.push(entry)
      if (aborted) {
        entry.detail = 'not run: the supervisor was interrupted'
        continue
      }
      if (commands >= MAX_EVIDENCE_COMMANDS) {
        entry.detail = `not run: only the first ${MAX_EVIDENCE_COMMANDS} evidence commands of an audit are run`
        continue
      }
      commands += 1
      const name = `evidence-${finding.index + 1}-${at + 1}.out`
      const scratch = ctx.paths.scratch({ purpose: 'audit-check' })
      await ctx.git.withScratch({ commit, dir: scratch }, async (cwd) => {
        const setup = await runSetup(ctx, { cwd, signal })
        if (setup.aborted === true) {
          aborted = true
          entry.detail = 'not run: the supervisor was interrupted'
          return
        }
        if (setup.state !== 'skipped' && setup.state !== 'pass') {
          entry.state = 'undetermined'
          entry.detail = `the command could not be run: project.setup did not pass (${setup.detail})`
          return
        }
        const ran = await runStep(ctx, { cmd: item.cmd, timeoutSec, cwd, outputFile: recordFile(name), signal })
        aborted = ran.aborted === true
        const output = storedOutput(recordFile(name), ran.tail)
        entry.state = ran.state
        entry.detail = ran.detail
        entry.tail = ran.tail
        entry.output = name
        entry.violations = violationLines(output)
        entry.supported = !aborted && evidenceSupports(item.expect, ran.state, output)
      })
    }
    checked.push({ index: finding.index, severity: finding.severity, claim: finding.claim, tasks: finding.tasks ?? [], evidence, supported: evidence.some((item) => item.supported) })
  }
  return { findings: checked, aborted }
}

/**
 * A finding as an escalation shows it: the claim and the evidence that supported it.
 * @param {object} finding from `checkEvidence`
 * @returns {object}
 */
function shownFinding(finding) {
  return {
    severity: finding.severity,
    claim: finding.claim,
    tasks: finding.tasks ?? [],
    evidence: finding.evidence
      .filter((item) => item.supported)
      .map((item) => ({ cmd: item.cmd, expect: item.expect, state: item.state, violations: item.violations, output: item.tail })),
  }
}

/**
 * Run an audit (section 7.6) and apply its effects.
 *
 * The auditor runs in a scratch repository of the integration tip. The record goes to `audits/<n>/`:
 * `auditor.prompt.md`, `auditor.out`, `auditor.err`, `audit.json` (what the auditor wrote),
 * `evidence-<finding>-<item>.out` and `result.json`. Journals
 * `audit.result { n, result, verdict, findings, supportedFindings, unsupportedFindings, critical }`,
 * where `result` is the verdict (`continue`, `replan`, `escalate`) or `undetermined`.
 *
 * A parseable result sets `activeTicksSinceAudit` and `acceptedSinceAudit` to 0. An undetermined one
 * changes nothing but `state.roleFailures.audit` (and, at the cap, opens one escalation). An audit the
 * frontier budget does not allow does not start, is not counted and stays due (`result: "blocked"`).
 *
 * @param {object} ctx
 * @param {object} [options]
 * @param {object | null} [options.state] the caller's state document, kept in step with the file
 * @param {object[] | null} [options.tasks] every task (default: read from disk)
 * @param {unknown} [options.metrics] the metrics of section 10, computed by the caller: an object (shown
 *   as JSON) or a text
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ ran: boolean, n: number | null, result: string, verdict: string | null, detail: string,
 *   findings: object[], supportedFindings: number, unsupportedFindings: number, critical: boolean,
 *   planDue: boolean, escalation: object | null, holds: object | null, aborted: boolean }>}
 *   `planDue`: the verdict is `replan`, so a plan is due on this tick; `holds`: the result of
 *   `holds.refreshHolds` when a critical finding added the hold `audit`
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` when the state directory changed while the auditor or
 *   its evidence commands ran (the audit then has no effect); `E_LOCK_LOST`
 */
export async function runAudit(ctx, { state = null, tasks = null, metrics = null, signal = null } = {}) {
  const runner = ctx.config.roles.auditor
  const none = { ran: false, n: null, result: 'disabled', verdict: null, detail: '', findings: [], supportedFindings: 0, unsupportedFindings: 0, critical: false, planDue: false, escalation: null, holds: null, replan: null, aborted: false }
  if (runner === null) return { ...none, detail: 'roles.auditor is not set' }
  const current = state ?? loadState(ctx)
  const funds = budgetStatus(ctx, { runner, role: 'auditor', state: current })
  if (!funds.available) {
    journalBudgetBlock(ctx, { role: 'auditor', runner, reason: funds.reason })
    return { ...none, result: 'blocked', detail: `the frontier budget does not allow starting ${runner} today (${funds.reason})` }
  }
  const tip = current.integration ?? await ctx.git.resolveRef(integrationRef(ctx.config))
  if (tip === null) return { ...none, detail: 'the integration branch does not exist' }
  const all = tasks ?? loadTasks(ctx)

  const n = nextRecordNumber(ctx.paths.auditsDir())
  const dir = ensureDir(ctx.paths.auditDir(n))
  const recordFile = (name) => join(dir, name)
  const { goal, decisions } = projectTexts(ctx, { role: 'auditor' })
  const stat = await diffStatSince(ctx, tip)
  const role = await runFreshRole(ctx, {
    role: 'auditor',
    runner,
    commit: tip,
    output: 'audit',
    purpose: 'audit',
    subject: 'prompt',
    recordFile,
    state: current,
    signal,
    prompt: () => auditorPrompt({
      goal,
      decisions,
      onCritical: ctx.config.audit.onCritical,
      taskTable: taskTable(all),
      metrics: metrics === null || metrics === undefined ? '' : typeof metrics === 'string' ? metrics : JSON.stringify(metrics, null, 2),
      diffStat: stat.text,
      setup: ctx.config.project.setup.cmd,
    }),
  })
  if (role.text !== null) writeAtomic(recordFile('audit.json'), role.text)
  const record = { n, at: ctx.clock.iso(), runner, integration: tip, since: stat.from }
  if (role.blocked !== null) {
    writeJson(recordFile('result.json'), { ...record, result: 'blocked', detail: role.detail })
    return { ...none, n, result: 'blocked', detail: role.detail }
  }
  if (role.aborted) return { ...none, ran: true, n, result: 'aborted', detail: role.detail, aborted: true }

  if (role.state !== 'ok') {
    writeJson(recordFile('result.json'), { ...record, result: 'undetermined', reason: role.reason, detail: role.detail, problems: role.problems })
    ctx.journal.append('audit.result', { n, result: 'undetermined', verdict: null, findings: 0, supportedFindings: 0, unsupportedFindings: 0, critical: false, reason: role.reason })
    const cap = await noteRoleResult(ctx, { role: 'audit', failed: true, detail: role.detail, n, state: current, signal })
    return { ...none, ran: true, n, result: 'undetermined', detail: role.detail, escalation: cap.escalation }
  }

  const audit = role.value
  const checked = await checkEvidence(ctx, { commit: tip, findings: audit.findings, recordFile, signal })
  // The evidence commands are the auditor's and ran with the supervisor's rights: anything they did to
  // the state directory is found before a finding can hold dispatch or open an escalation (section 9.6).
  assertSealed(ctx, 'the audit evidence commands ran')
  if (checked.aborted) return { ...none, ran: true, n, result: 'aborted', detail: 'the supervisor was interrupted while the evidence was checked', aborted: true }
  const supported = checked.findings.filter((finding) => finding.supported)
  const unsupportedFindings = checked.findings.length - supported.length
  const critical = supported.some((finding) => finding.severity === 'critical')
  const planDue = audit.verdict === 'replan'

  changeState(ctx, current, (stored) => {
    stored.activeTicksSinceAudit = 0
    stored.acceptedSinceAudit = 0
  })
  await noteRoleResult(ctx, { role: 'audit', failed: false, n, state: current, signal })
  writeJson(recordFile('result.json'), {
    ...record, result: audit.verdict, verdict: audit.verdict, findings: checked.findings, supportedFindings: supported.length, unsupportedFindings, critical,
    questions: audit.questions,
  })
  ctx.journal.append('audit.result', {
    n, result: audit.verdict, verdict: audit.verdict, findings: checked.findings.length, supportedFindings: supported.length, unsupportedFindings, critical,
  })

  let escalation = null
  let holds = null
  let replan = null
  const shown = { n, record: `audits/${n}`, verdict: audit.verdict, findings: supported.map(shownFinding), questions: audit.questions }
  if (critical && ctx.config.audit.onCritical === 'replan') {
    // Section 7.6: the finding steers planning and holds back only the tasks it names; nothing stops.
    const criticalFindings = supported.filter((finding) => finding.severity === 'critical')
    const claims = criticalFindings.map((finding) => finding.claim)
    const known = new Set(all.map((task) => task.id))
    const named = [...new Set(criticalFindings.flatMap((finding) => finding.tasks ?? []))].filter((id) => known.has(id))
    escalation = await openEscalation(ctx, {
      kind: 'audit',
      taskId: null,
      question: `The audit found ${claims.length === 1 ? 'a critical problem' : `${claims.length} critical problems`} that the supervisor reproduced: ${claims.join(' | ')}. Work goes on: the planner is asked to plan the fix first${named.length > 0 ? `, and ${named.join(', ')} wait for it` : ''}. Is there anything you want done differently?`,
      recommendation: 'Nothing is stopped. Read the supported findings and the questions in the context; answer with "ratchet decide" if you want something done differently (the answer goes into every later brief), or add and withdraw tasks yourself.',
      context: { critical: true, mode: 'replan', named, ...shown },
      signal,
    })
    replan = { n, findings: criticalFindings.map(shownFinding), named }
  } else if (critical) {
    const claims = supported.filter((finding) => finding.severity === 'critical').map((finding) => finding.claim)
    // The hold being set notifies once and names this escalation; a hold that is already set does not.
    escalation = await openEscalation(ctx, {
      kind: 'audit',
      taskId: null,
      question: `The audit found ${claims.length === 1 ? 'a critical problem' : `${claims.length} critical problems`} that the supervisor reproduced: ${claims.join(' | ')}. New work is on hold. What should be done?`,
      recommendation: 'Read the supported findings and the questions in the context. Resolving this escalation with "ratchet decide" lets dispatch continue; add or change tasks first if the finding needs work.',
      context: { critical: true, ...shown },
      notify: hasHold(current, 'audit'),
      signal,
    })
    holds = await refreshHolds(ctx, { state: current, signal })
  } else if (audit.verdict === 'escalate') {
    escalation = await openEscalation(ctx, {
      kind: 'audit',
      taskId: null,
      question: audit.questions.length > 0
        ? `The auditor asks for a human decision: ${audit.questions.join(' | ')}`
        : 'The auditor asks for a human decision but gave no question; see the audit record.',
      recommendation: 'Answer with "ratchet decide"; the answer goes into DECISIONS.md and every later brief. Dispatch is not held meanwhile.',
      context: { critical: false, ...shown },
      signal,
    })
  }
  // Section 7.6: one open audit question. A newer audit's question replaces an older one still open.
  if (escalation !== null) {
    for (const older of openEscalations(ctx, { kind: 'audit' })) {
      if (older.id === escalation.id || (isObject(older.context) && older.context.roleRetryCap !== undefined)) continue
      resolveEscalation(ctx, older.id, { answer: `Replaced by the newer audit (${escalation.id}).` })
    }
  }
  return {
    ran: true, n, result: audit.verdict, verdict: audit.verdict, detail: '', findings: checked.findings, supportedFindings: supported.length, unsupportedFindings,
    critical, planDue: planDue || replan !== null, escalation, holds, replan, aborted: false,
  }
}
