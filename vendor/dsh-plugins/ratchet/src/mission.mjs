import { loadDiscovery, discoveryTaskProblems } from './discovery.mjs'
/** Source-linked requirements. Configuration is sealed; agents cannot redefine acceptance. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { approvedGoalText } from './goal.mjs'
import { sha256 } from './fsx.mjs'
import { loadState } from './state.mjs'
import { runStep, stepReceipt, changeState } from './regression.mjs'
import { recordRun } from './test-runs.mjs'
import { testId } from './test-ids.mjs'
import { compareDependencies, sourceDependencies } from './source-dependencies.mjs'

export function missionHash(config) { return sha256(JSON.stringify({ mission: config.mission, checks: config.checks })) }
export function missionEnabled(ctx) { return ctx.config.mission?.enforce === true }
export function missionProblems(ctx, task = null) {
  if (!missionEnabled(ctx)) return []
  const definitions = ctx.config.mission.requirements
  const goal = approvedGoalText(ctx)
  const errors = []
  if (!Object.values(definitions).some((r) => r.disposition === 'required')) errors.push('mission has no required behaviors')
  for (const [id, r] of Object.entries(definitions)) {
    if (!r.source.trim() || !goal.includes(r.source)) errors.push(`${id}: source quotation is not in the approved goal`)
    if (r.disposition !== 'excluded' || r.checks.length > 0) {
      if (r.acceptance.length === 0 || r.checks.length === 0) errors.push(`${id}: acceptance and evidence checks are required`)
      for (const cmd of r.checks) if (!Object.hasOwn(ctx.config.checks, cmd) || !ctx.config.checks[cmd]?.requiredAssertions?.length) errors.push(`${id}: ${cmd} has no structured required assertions`)
    }
  }
  if (task === null) return errors
  const refs = task.requirements ?? []
  const discovery = loadDiscovery(ctx)
  const element = discovery?.approved?.elements.find((e) => e.id === task.element)
  const clientScoped = element && discoveryTaskProblems(ctx, task).length === 0
  if (!refs.length && !clientScoped) errors.push('task must reference an approved requirement')
  for (const id of refs) {
    const r = Object.hasOwn(definitions, id) ? definitions[id] : null
    if (!r) {
      if (!clientScoped || !element.requirements.includes(id)) errors.push(`unknown requirement: ${id}`)
      continue
    }
    if (r.disposition === 'excluded') { errors.push(`explicitly excluded requirement: ${id}`); continue }
    for (const statement of r.acceptance) if (!task.acceptance.includes(statement)) errors.push(`${id}: missing original acceptance: ${statement}`)
  }
  const description = `${task.title}\n${task.goal}`.toLocaleLowerCase('en')
  for (const [id, r] of Object.entries(definitions)) {
    if (r.disposition === 'excluded' && r.terms.some((term) => description.includes(term.toLocaleLowerCase('en')))) errors.push(`task conflicts with exclusion ${id}`)
  }
  return errors
}

export function missionBrief(ctx) {
  if (!missionEnabled(ctx)) return ''
  return '\n\n## Approved requirement index (authoritative)\n' + JSON.stringify(ctx.config.mission.requirements, null, 2)
    + '\nEvery task must name requirements:["ID"] and retain their acceptance statements verbatim. Never add excluded work. A task passing is not proof that the mission is complete.\n'
}

/**
 * The part of the requirement index one task needs (QUALITY.md Q7): the requirements the task cites and
 * every excluded requirement, each exactly as approved. The requirements of other tasks are left out;
 * an exclusion never is, because it binds every task.
 * @param {object} ctx
 * @param {{ requirements?: string[] }} task
 * @returns {string} empty when mission enforcement is off
 */
export function missionBriefFor(ctx, task) {
  if (!missionEnabled(ctx)) return ''
  const all = ctx.config.mission.requirements
  const cited = Object.fromEntries((task.requirements ?? []).filter((id) => Object.hasOwn(all, id)).map((id) => [id, all[id]]))
  const excluded = Object.fromEntries(Object.entries(all).filter(([, requirement]) => requirement.disposition === 'excluded'))
  return '\n\n## Requirements this task serves (authoritative)\n' + JSON.stringify(cited, null, 2)
    + '\n\n## Excluded work (never add any of it)\n' + JSON.stringify(excluded, null, 2)
    + `\nThe approved index has ${Object.keys(all).length} requirements; the others belong to other tasks. Keep the acceptance statements of your requirements verbatim. A task passing is not proof that the mission is complete.\n`
}

/**
 * Plan the next whole-commit mission refresh and explain declared source changes per check.
 * The source comparison is diagnostic: equal declarations do not prove runtime or environment freshness.
 */
export async function missionRefreshPlan(ctx, state) {
  return refreshPlan(ctx, state)
}

// A refresh and its receipts must describe the same immutable commit. Scope the
// index to one invocation. The actual check still runs once per requirement.
async function missionSources(ctx, commit) {
  const commands = new Set(Object.values(ctx.config.mission.requirements).flatMap((r) => r.checks))
  const sources = new Map()
  let tree
  for (const cmd of commands) {
    const patterns = ctx.config.checks[cmd]?.sourceDependencies
    if (patterns?.length && tree === undefined) {
      try { tree = await ctx.git.listTree(commit) } catch { tree = null }
    }
    sources.set(cmd, sourceDependencies(patterns, tree))
  }
  return sources
}

async function refreshPlan(ctx, state, policyHash = null, sources = null) {
  if (!missionEnabled(ctx) || !state.integration) return { enabled: false, checks: [] }
  policyHash ??= missionHash(ctx.config)
  const proof = state.missionEvidence
  const policyChanged = proof?.policyHash !== policyHash
  const stale = !proof || proof.commit !== state.integration || policyChanged
  if (!stale) return { enabled: true, stale: false, checks: [], runtime: 'not-tracked' }
  sources ??= await missionSources(ctx, state.integration)
  const checks = []
  for (const [requirement, definition] of Object.entries(ctx.config.mission.requirements)) {
    for (const cmd of definition.checks) {
      const current = sources.get(cmd)
      const previous = proof?.requirements?.[requirement]?.checks?.find((check) => check.cmd === cmd)?.dependencies
      const comparison = compareDependencies(previous, current)
      const reason = !proof ? 'initial' : policyChanged ? 'policy-changed'
        : current.state === 'undeclared' ? 'undeclared' : comparison.state
      checks.push({ requirement, cmd, reason, changed: comparison.changed ?? [], source: current.state,
        unmatched: current.unmatched ?? [] })
    }
  }
  return { enabled: true, stale: true, from: proof?.commit ?? null, to: state.integration,
    policyChanged, coverage: 'declared-source-only', runtime: 'not-tracked', action: 'recheck-whole-commit', checks }
}

/** Recheck against an immutable tip; prior evidence is retained in the journal, not relabeled. */
export async function checkMission(ctx, { cwd, commit, state = null, signal = null }) {
  const problems = missionProblems(ctx)
  const results = {}
  const proofState = state ?? loadState(ctx)
  const policyHash = missionHash(ctx.config)
  const sources = await missionSources(ctx, commit)
  const refresh = await refreshPlan(ctx, { ...proofState, integration: commit }, policyHash, sources)
  for (const [id, r] of Object.entries(ctx.config.mission.requirements)) {
    if (r.disposition === 'excluded' && r.checks.length === 0) { results[id] = { state: 'not-applicable' }; continue }
    if (problems.length || signal?.aborted) { results[id] = { state: 'undetermined' }; continue }
    const checks = []
    for (const cmd of r.checks) {
      const outputFile = join(ctx.stateDir, 'mission-evidence', commit, policyHash, `${sha256(id + cmd)}-${randomUUID()}.out`)
      const result = await runStep(ctx, { cmd, cwd, timeoutSec: ctx.config.goal.timeoutSec, signal, outputFile })
      const dependencies = sources.get(cmd)
      const receipt = { cmd, ...stepReceipt(result), dependencies }
      if (!['recorded', 'undeclared'].includes(dependencies.state)) {
        receipt.state = 'undetermined'
        receipt.detail = dependencies.reason || `source dependencies matched no files: ${dependencies.unmatched.join(', ')}`
      }
      checks.push(receipt)
      if (receipt.state !== 'pass') break
    }
    results[id] = { state: checks.length === r.checks.length && checks.every((r) => r.state === 'pass') ? 'pass' : 'fail', checks }
    // FLOW.md F11.4: the requirement's checks, for the test catalogue's statistics.
    recordRun(ctx, { by: 'batch', commit, outcomes: checks.map((check, n) => ({ id: testId.mission(id, n), state: check.state, ms: check.ms ?? null })) })
  }
  const passed = problems.length === 0 && Object.entries(ctx.config.mission.requirements)
    .filter(([, r]) => r.disposition === 'required' || (r.disposition === 'excluded' && r.checks.length > 0)).every(([id]) => results[id].state === 'pass')
  const evidence = { version: 1, commit, policyHash, at: ctx.clock.iso(), passed, problems, requirements: results, refresh }
  if (!signal?.aborted) {
    changeState(ctx, state, (s) => { s.missionEvidence = evidence })
    ctx.journal.append('mission.check', evidence)
  }
  return evidence
}
