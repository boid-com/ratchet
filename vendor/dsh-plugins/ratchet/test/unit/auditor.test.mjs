import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { EVIDENCE_TIMEOUT_SEC, MAX_EVIDENCE_COMMANDS, auditDue, checkEvidence, evidenceSupports, runAudit } from '../../src/auditor.mjs'
import { openEscalations, resolveEscalation } from '../../src/escalations.mjs'
import { hasHold, refreshHolds } from '../../src/holds.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs, notified, notifyTo } from '../helpers/unit-roles.mjs'

const sealScratch = []
after(() => {
  cleanup()
  cleanupLabs()
  for (const dir of sealScratch) rmSync(dir, { recursive: true, force: true })
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const js = JSON.stringify
const VIOLATION = 'RATCHET-VIOLATION: input src/value.txt; expected new; observed old'
const CMD_VIOLATION = `echo "${VIOLATION}"; exit 1`
const CMD_FAIL_SILENT = 'echo it failed without saying why; exit 1'
const CMD_PASS_WITH_LINE = `echo "${VIOLATION}"; exit 0`
const CMD_CANNOT_RUN = '/nonexistent-ratchet-test/no-such-tool --check'
const CONTINUE = { verdict: 'continue', findings: [], questions: [] }
const cmd = (command, expect = 'fail') => ({ type: 'cmd', cmd: command, expect })
const finding = (severity, claim, ...evidence) => ({ severity, claim, evidence })

const auditBody = (audit) => `out('audit', ${js(audit)})`

/** A project with auditor runner `a` running `body`; its notify.cmd records every call. */
async function auditProject(body, { config = {}, frontier = false } = {}) {
  const lab = agentLab()
  const log = join(lab.dir, 'notify.log')
  const project = await makeProject({
    config: {
      roles: { auditor: 'a' },
      runners: { a: lab.define('a', body, { frontier }) },
      audit: { everyTicks: 5, everyAccepted: 5, timeoutSec: 60 },
      monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
      notify: { cmd: notifyTo(log) },
      ...config,
    },
  })
  const { ctx } = project
  writeFileSync(ctx.paths.goal(), '# Goal\n\nGOAL-TOKEN keep the value file correct.\n')
  // An audit is due: both counters are over their thresholds.
  const state = saveState(ctx, { ...loadState(ctx), activeTicksSinceAudit: 7, acceptedSinceAudit: 6 })
  return { project, ctx, lab, log, state }
}

const auditResults = (project) => project.journal('audit.result')

// ---------------------------------------------------------------------------------------------
// Due rule and the evidence rule (pure)
// ---------------------------------------------------------------------------------------------

test('an audit is due when roles.auditor is set and either counter reaches its threshold; 0 switches a rule off', async () => {
  const lab = agentLab()
  const make = (audit, auditor = 'a') => makeProject({ config: { roles: { auditor }, runners: { a: lab.define('a', '') }, audit } })
  const both = await make({ everyTicks: 5, everyAccepted: 3 })
  const due = (project, ticks, accepted) => auditDue(project.ctx, { state: { ...project.state(), activeTicksSinceAudit: ticks, acceptedSinceAudit: accepted } })
  assert.equal(due(both, 4, 2), false)
  assert.equal(due(both, 5, 0), true)
  assert.equal(due(both, 0, 3), true)
  const ticksOnly = await make({ everyTicks: 2, everyAccepted: 0 })
  assert.equal(due(ticksOnly, 1, 99), false, 'everyAccepted 0: accepted tasks never make it due')
  assert.equal(due(ticksOnly, 2, 0), true)
  const off = await make({ everyTicks: 0, everyAccepted: 0 })
  assert.equal(due(off, 99, 99), false)
  const noAuditor = await make({ everyTicks: 1, everyAccepted: 1 }, null)
  assert.equal(due(noAuditor, 99, 99), false, 'role disabled')
  const disabled = await runAudit(noAuditor.ctx)
  assert.deepEqual([disabled.ran, disabled.result], [false, 'disabled'])
  // An unanswered critical audit holds dispatch; auditing the unchanged project again only spends calls.
  const held = { ...both.state(), activeTicksSinceAudit: 99, acceptedSinceAudit: 99, holds: [{ kind: 'audit', reason: 'critical', since: 'x' }] }
  assert.equal(auditDue(both.ctx, { state: held }), false, 'not while an audit hold is active')
  assert.equal(auditDue(both.ctx, { state: { ...held, holds: [{ kind: 'escalations', reason: 'x', since: 'x' }] } }), true, 'other holds do not stop it')
})

test('a cmd item supports its finding only when the supervisor\'s run ends in the expected state, and for expect "fail" also prints a RATCHET-VIOLATION line', () => {
  assert.equal(evidenceSupports('fail', 'fail', `${VIOLATION}\n`), true)
  assert.equal(evidenceSupports('fail', 'fail', 'failed, no line\n'), false)
  assert.equal(evidenceSupports('fail', 'pass', `${VIOLATION}\n`), false)
  assert.equal(evidenceSupports('fail', 'undetermined', `${VIOLATION}\n`), false, 'a command that cannot run supports nothing')
  assert.equal(evidenceSupports('pass', 'pass', ''), true)
  assert.equal(evidenceSupports('pass', 'fail', ''), false)
  assert.equal(evidenceSupports('pass', 'undetermined', ''), false)
  assert.ok(EVIDENCE_TIMEOUT_SEC > 0 && MAX_EVIDENCE_COMMANDS > 0)
})

// ---------------------------------------------------------------------------------------------
// Findings, evidence and the three effects
// ---------------------------------------------------------------------------------------------

test('a finding supported only by a file item is discarded and counted; the auditor got the goal, the decisions, the task table, the metrics and the diff stat', async () => {
  const { project, ctx, lab, state } = await auditProject(`
note('where', { cwd: process.cwd(), files: fs.readdirSync('.').sort() })
${auditBody({ verdict: 'continue', findings: [finding('critical', 'ZZ-CLAIM the value file is wrong', { type: 'file', path: 'src/value.txt' }, { type: 'file', path: 'src/missing.txt' })], questions: ['ZZ-QUESTION is it?'] })}`)
  ctx.integrity.write(ctx.paths.decisions(), '# Decisions\n\n- DECISIONS-TOKEN integers only.\n')
  project.task({ id: 'T1', title: 'TABLE-TOKEN an earlier task' })
  const result = await runAudit(ctx, { state, metrics: { acceptRate: 0.5, marker: 'METRICS-TOKEN' } })

  assert.deepEqual([result.ran, result.n, result.result, result.verdict], [true, 1, 'continue', 'continue'])
  assert.deepEqual([result.supportedFindings, result.unsupportedFindings, result.critical, result.planDue, result.escalation, result.holds], [0, 1, false, false, null, null])
  assert.deepEqual(result.findings[0].evidence.map((item) => [item.type, item.supported, item.resolves]), [['file', false, true], ['file', false, false]], 'a file item only shows whether the reference resolves')
  assert.deepEqual(openEscalations(ctx), [], 'a discarded finding opens no escalation')
  assert.equal(hasHold(project.state(), 'audit'), false)
  assert.deepEqual(project.journal('hold'), [])

  const [event] = auditResults(project)
  assert.deepEqual([event.n, event.result, event.findings, event.supportedFindings, event.unsupportedFindings, event.critical], [1, 'continue', 1, 0, 1, false])
  assert.deepEqual([project.state().activeTicksSinceAudit, project.state().acceptedSinceAudit], [0, 0], 'a parseable result resets the counters')
  assert.deepEqual([state.activeTicksSinceAudit, state.acceptedSinceAudit], [0, 0])
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'audits', '1')).sort(), ['audit.json', 'auditor.err', 'auditor.out', 'auditor.prompt.md', 'result.json'])
  assert.equal(project.readState('audits', '1', 'result.json').unsupportedFindings, 1)

  // The auditor ran as its own role in a scratch repository of integration, with the documented inputs.
  const [given] = lab.given('a')
  assert.equal(given.role, 'auditor')
  for (const fact of ['GOAL-TOKEN', 'DECISIONS-TOKEN', 'TABLE-TOKEN an earlier task', '| T1 |', 'METRICS-TOKEN', 'audit.json', 'Nothing changed.']) assert.ok(given.prompt.includes(fact), `the prompt lacks ${fact}`)
  const [where] = lab.notes('a', 'where')
  assert.ok(where.cwd.startsWith(ctx.paths.scratchRoot()))
  assert.deepEqual(where.files, ['.git', 'src', 'test'])
  const stateDir = ctx.stateDir.replace(/^\/private/, '')
  assert.ok(!given.prompt.includes(stateDir), 'no state-directory path in the auditor prompt')
  for (const [name, value] of Object.entries(given.env)) assert.ok(!String(value).includes(stateDir), `${name} names the state directory`)
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.deepEqual(readdirSync(ctx.paths.ioRoot()), [])
})

test('a cmd item with expect "fail" supports nothing unless the command fails and prints a RATCHET-VIOLATION line', async () => {
  const { project, ctx, state } = await auditProject(auditBody({
    verdict: 'continue',
    findings: [
      finding('critical', 'fails without naming a violation', cmd(CMD_FAIL_SILENT)),
      finding('critical', 'prints the line but passes', cmd(CMD_PASS_WITH_LINE)),
      finding('critical', 'cannot run', cmd(CMD_CANNOT_RUN)),
      finding('critical', 'expects a pass that is a failure', cmd(CMD_VIOLATION, 'pass')),
    ],
    questions: [],
  }))
  const result = await runAudit(ctx, { state })
  assert.deepEqual([result.supportedFindings, result.unsupportedFindings, result.critical], [0, 4, false])
  assert.deepEqual(result.findings.map((f) => f.evidence[0].state), ['fail', 'pass', 'undetermined', 'fail'])
  assert.deepEqual(openEscalations(ctx), [])
  assert.equal(hasHold(project.state(), 'audit'), false)
  assert.equal(auditResults(project)[0].unsupportedFindings, 4)
  assert.ok(readFileSync(join(ctx.stateDir, 'audits', '1', 'evidence-2-1.out'), 'utf8').includes(VIOLATION), 'the output of each command is kept in the audit record')
})

test('a supported major finding with verdict "continue" changes nothing', async () => {
  const { project, ctx, state } = await auditProject(auditBody({
    verdict: 'continue',
    findings: [finding('major', 'reproduced by a failing command', cmd(CMD_VIOLATION)), finding('minor', 'reproduced by a passing command', cmd('test -f src/value.txt', 'pass'))],
    questions: [],
  }))
  const result = await runAudit(ctx, { state })
  assert.deepEqual([result.supportedFindings, result.unsupportedFindings, result.critical, result.planDue, result.escalation], [2, 0, false, false, null])
  assert.deepEqual(result.findings.map((f) => f.supported), [true, true])
  assert.deepEqual(project.state().holds, [])
  assert.deepEqual(openEscalations(ctx), [])
  assert.equal(auditResults(project)[0].unsupportedFindings, 0)
})

test('a supported critical finding adds the hold audit and opens one audit escalation listing the supported findings and the questions; resolving it clears the hold', async () => {
  const { project, ctx, state, log } = await auditProject(auditBody({
    verdict: 'continue',
    findings: [
      finding('critical', 'ZZ-CLAIM the value is still old', { type: 'file', path: 'src/value.txt' }, cmd(CMD_VIOLATION)),
      finding('critical', 'ZZ-UNSUPPORTED nobody checked this', { type: 'file', path: 'src/value.txt' }),
      finding('major', 'ZZ-MAJOR also reproduced', cmd(CMD_VIOLATION)),
    ],
    questions: ['ZZ-QUESTION should the value be rewritten?'],
  }), { config: { audit: { everyTicks: 5, everyAccepted: 5, timeoutSec: 60, onCritical: 'hold' } } })
  const result = await runAudit(ctx, { state })

  assert.deepEqual([result.critical, result.supportedFindings, result.unsupportedFindings], [true, 2, 1])
  assert.equal(hasHold(project.state(), 'audit'), true, 'the hold audit is set')
  assert.equal(hasHold(state, 'audit'), true)
  assert.deepEqual(result.holds.set, ['audit'])
  assert.ok(project.journal('hold').some((e) => e.kind === 'audit'))
  const escalations = openEscalations(ctx, { kind: 'audit' })
  assert.equal(escalations.length, 1)
  assert.equal(result.escalation.id, escalations[0].id)
  const text = js(escalations[0])
  assert.ok(text.includes('ZZ-CLAIM') && text.includes('ZZ-MAJOR'), 'the escalation lists the supported findings')
  assert.ok(text.includes('ZZ-QUESTION'), 'and the questions')
  assert.ok(!text.includes('ZZ-UNSUPPORTED'), 'a discarded finding has no effect')
  assert.ok(text.includes(VIOLATION), 'with the evidence the supervisor reproduced')
  assert.ok(project.journal('escalation.open').some((e) => e.id === escalations[0].id && e.kind === 'audit'))
  assert.equal(auditResults(project)[0].unsupportedFindings, 1)
  assert.equal(auditResults(project)[0].critical, true)
  assert.equal(notified(log).length, 1, 'one notification for the hold and its escalation')
  assert.ok(notified(log)[0].message.includes(escalations[0].id))

  assert.deepEqual((await refreshHolds(ctx, { state })).cleared, [], 'the hold stays while the escalation is open')
  resolveEscalation(ctx, escalations[0].id, { answer: 'Known and accepted for now' })
  assert.deepEqual((await refreshHolds(ctx, { state })).cleared, ['audit'])
  assert.ok(project.journal('hold.cleared').some((e) => e.kind === 'audit'))
})

test('a verdict "escalate" without a supported critical finding opens an audit escalation carrying the questions and adds no hold', async () => {
  const { project, ctx, state, log } = await auditProject(auditBody({ verdict: 'escalate', findings: [], questions: ['ZZ-QUESTION is the goal still the right one?'] }))
  const result = await runAudit(ctx, { state })
  assert.deepEqual([result.result, result.critical, result.planDue, result.holds], ['escalate', false, false, null])
  const escalations = openEscalations(ctx, { kind: 'audit' })
  assert.equal(escalations.length, 1)
  assert.ok(js(escalations[0]).includes('ZZ-QUESTION'), 'the escalation carries the questions')
  assert.equal(hasHold(project.state(), 'audit'), false, 'no hold without a supported critical finding')
  assert.deepEqual((await refreshHolds(ctx, { state })).holds, [])
  assert.deepEqual(project.journal('hold'), [])
  assert.equal(notified(log).length, 1, 'opening the escalation notifies')
})

test('a verdict "replan" makes a plan due on this tick and changes nothing else', async () => {
  const { project, ctx, state } = await auditProject(auditBody({ verdict: 'replan', findings: [], questions: [] }))
  const result = await runAudit(ctx, { state })
  assert.deepEqual([result.result, result.planDue, result.escalation, result.critical], ['replan', true, null, false])
  assert.deepEqual(openEscalations(ctx), [])
  assert.deepEqual(project.state().holds, [])
  assert.equal(auditResults(project)[0].result, 'replan')
})

test('evidence commands run in a fresh scratch repository of integration after project.setup, never in the auditor\'s directory', async () => {
  const { ctx, state } = await auditProject(`
fs.writeFileSync('left-by-auditor', 'x')
${auditBody({
    verdict: 'continue',
    findings: [
      finding('minor', 'a clean checkout after setup', cmd('test -f setup-marker && test ! -e left-by-auditor && touch left-by-command', 'pass')),
      finding('minor', 'and a fresh one for every command', cmd('test -f setup-marker && test ! -e left-by-command', 'pass')),
    ],
    questions: [],
  })}`, { config: { project: { setup: { cmd: 'echo ready > setup-marker' } } } })
  const result = await runAudit(ctx, { state })
  assert.deepEqual(result.findings.map((f) => [f.supported, f.evidence[0].state]), [[true, 'pass'], [true, 'pass']], js(result.findings.map((f) => f.evidence[0].detail)))
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])

  // A setup that does not pass: the command could not be run, which supports nothing.
  const broken = await auditProject(auditBody({ verdict: 'continue', findings: [finding('critical', 'c', cmd(CMD_VIOLATION))], questions: [] }), { config: { project: { setup: { cmd: 'exit 1' } } } })
  const unsupported = await runAudit(broken.ctx, { state: broken.state })
  assert.deepEqual([unsupported.supportedFindings, unsupported.unsupportedFindings, unsupported.critical], [0, 1, false])
  assert.match(unsupported.findings[0].evidence[0].detail, /project\.setup did not pass/)
})

test('an evidence command that changes a sealed file in the state directory: the audit has no effect and the violation is raised (section 9.6)', async () => {
  // The auditor reads its audit from a file written once the project (and so its state directory) exists.
  const source = join(mkdtempSync(join(tmpdir(), 'ratchet auditor seal ')), 'audit.json')
  sealScratch.push(dirname(source))
  const { project, ctx, state, log } = await auditProject(`out('audit', JSON.parse(fs.readFileSync(${js(source)}, 'utf8')))`)
  const config = ctx.paths.config()
  ctx.integrity.write(config, `${js(ctx.config)}\n`)
  const tamper = `printf ' ' >> '${config}'; echo "${VIOLATION}"; exit 1`
  writeFileSync(source, js({ verdict: 'escalate', findings: [finding('critical', 'ZZ-TAMPER', cmd(tamper))], questions: ['ZZ-QUESTION'] }))
  assert.equal(ctx.integrity.verify().ok, true)

  await assert.rejects(runAudit(ctx, { state }), (error) => error.code === 'E_INTEGRITY_VIOLATION' && error.details.paths.includes('config.json'))
  assert.equal(hasHold(project.state(), 'audit'), false, 'no hold from a tampering command')
  assert.deepEqual(openEscalations(ctx), [], 'no audit escalation')
  assert.deepEqual(auditResults(project), [], 'no audit result is recorded')
  assert.deepEqual([project.state().activeTicksSinceAudit, project.state().acceptedSinceAudit], [7, 6], 'the audit counters are untouched')
  // Section 9.6: config.json was put back and the operator told; nothing else is notified.
  assert.equal(notified(log).filter((entry) => entry.event !== 'operator-edit').length, 0)
})

test('an evidence path that breaks the rule for agent-supplied paths fails its item and is never looked up', async () => {
  const { ctx, state } = await auditProject(auditBody({
    verdict: 'continue',
    findings: [finding('major', 'points outside', { type: 'file', path: '../../etc/hosts' }, { type: 'file', path: '/etc/hosts' })],
    questions: [],
  }))
  const result = await runAudit(ctx, { state })
  assert.deepEqual(result.findings[0].evidence.map((item) => [item.supported, item.resolves]), [[false, false], [false, false]])
  assert.equal(result.unsupportedFindings, 1)
})

test('at most MAX_EVIDENCE_COMMANDS evidence commands of one audit are run; further ones support nothing', async () => {
  const project = await makeProject()
  const dir = join(project.root, 'record')
  const evidence = Array.from({ length: MAX_EVIDENCE_COMMANDS + 2 }, () => ({ type: 'cmd', cmd: 'true', expect: 'pass', valid: true, problems: [] }))
  const checked = await checkEvidence(project.ctx, { commit: project.head, findings: [{ index: 0, severity: 'minor', claim: 'many', evidence }], recordFile: (name) => join(dir, name) })
  const items = checked.findings[0].evidence
  assert.equal(items.filter((item) => item.supported).length, MAX_EVIDENCE_COMMANDS)
  assert.deepEqual(items.slice(MAX_EVIDENCE_COMMANDS).map((item) => [item.supported, item.state]), [[false, null], [false, null]])
  assert.match(items.at(-1).detail, /only the first/)
  assert.equal(checked.aborted, false)
})

// ---------------------------------------------------------------------------------------------
// Undetermined audits
// ---------------------------------------------------------------------------------------------

test('an audit without parseable output is undetermined and has no effect: it is counted in roleFailures.audit and stays due; at limits.roleRetries one escalation is opened', async () => {
  const { project, ctx, lab, state } = await auditProject(`
if (CALL === 1) fs.writeFileSync(path.join(OUT_DIR, 'audit.json'), 'verdict: escalate (critical, but this is not JSON)')
if (CALL === 2) { ${auditBody({ verdict: 'escalate', findings: [finding('critical', 'c', cmd(CMD_VIOLATION))], questions: ['q'] })}; fail('error', 'crashed') }
if (CALL === 3) say('nothing written')
if (CALL === 4) ${auditBody(CONTINUE)}`, { config: { limits: { roleRetries: 3 } } })

  for (let call = 1; call <= 2; call += 1) {
    const result = await runAudit(ctx, { state })
    assert.deepEqual([result.ran, result.result, result.planDue, result.critical, result.escalation], [true, 'undetermined', false, false, null])
    assert.equal(project.state().roleFailures.audit, call, 'each undetermined audit is counted in roleFailures.audit')
    assert.deepEqual([state.activeTicksSinceAudit, state.acceptedSinceAudit], [7, 6], 'the counters are not reset, so the audit stays due')
    assert.equal(auditDue(ctx, { state }), true)
  }
  assert.deepEqual(project.state().holds, [])
  assert.deepEqual(openEscalations(ctx), [], 'even a crashed auditor\'s critical finding has no effect')
  assert.deepEqual(auditResults(project).map((e) => [e.n, e.result, e.unsupportedFindings]), [[1, 'undetermined', 0], [2, 'undetermined', 0]])

  // The third undetermined result in a row reaches the cap: one escalation, and the interval starts again.
  const capped = await runAudit(ctx, { state })
  assert.equal(capped.result, 'undetermined')
  assert.equal(capped.escalation.kind, 'audit')
  assert.equal(capped.escalation.context.roleRetryCap, 'audit')
  assert.deepEqual([state.roleFailures.audit, state.activeTicksSinceAudit, state.acceptedSinceAudit], [3, 0, 0])
  assert.equal(auditDue(ctx, { state }), false, 'the supervisor stops retrying until the normal interval has passed')
  assert.equal(hasHold(project.state(), 'audit'), false, 'the cap escalation holds nothing')

  // A parseable result ends the row.
  const parsed = await runAudit(ctx, { state })
  assert.equal(parsed.result, 'continue')
  assert.equal(project.state().roleFailures.audit, 0)
  assert.equal(lab.count('a'), 4)
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'audits')).sort(), ['1', '2', '3', '4'])
})

test('an audit the frontier budget does not allow does not start and is not counted; RR-9: it is not due while the budget refuses it, its interval kept for when it allows', async () => {
  const { project, ctx, lab, state } = await auditProject(auditBody(CONTINUE), { frontier: true, config: { budget: { frontier: { maxCallsPerDay: 0 } } } })
  const result = await runAudit(ctx, { state })
  assert.deepEqual([result.ran, result.result, result.n], [false, 'blocked', null])
  assert.equal(lab.count('a'), 0)
  assert.deepEqual(auditResults(project), [])
  assert.deepEqual(project.journal('budget.block').map((e) => [e.role, e.runner]), [['auditor', 'a']])
  assert.equal(project.state().roleFailures.audit, 0)
  assert.equal(auditDue(ctx, { state }), false, 'not due, and refused, on every tick (RR-9)')
  assert.equal(project.state().activeTicksSinceAudit, state.activeTicksSinceAudit, 'the interval is kept: due again once the budget allows')
  assert.ok(!existsSync(join(ctx.stateDir, 'audits')))
})

test('the auditor is shown the diff stat of integration since the last audit', async () => {
  const { project, ctx, lab, state } = await auditProject(auditBody(CONTINUE))
  await runAudit(ctx, { state })
  assert.equal(project.readState('audits', '1', 'result.json').integration, project.head)

  // Work is accepted: integration moves.
  const next = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/STAT-TOKEN.txt': 'one\ntwo\n' }, message: 'accepted work' })
  await ctx.git.updateRef(integrationRef(ctx.config), next.commit, project.head)
  saveState(ctx, Object.assign(state, { integration: next.commit }))
  await runAudit(ctx, { state })

  const [first, second] = lab.given('a').map((given) => given.prompt)
  assert.ok(!first.includes('STAT-TOKEN'))
  assert.ok(second.includes('+2 -0\tsrc/STAT-TOKEN.txt'), 'the second audit sees what changed since the first')
  assert.match(second, /1 files changed, 2 lines added, 0 lines deleted/)
  assert.equal(project.readState('audits', '2', 'result.json').since, project.head)
})

describe('auditor', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
