/**
 * The auditor's part of the requirement audit (FLOW.md F4.6): for each `partly` requirement, at most one
 * sentence saying what is missing, and optionally a proposed task.
 *
 * The auditor is given the `partly` rows of the table, the statements that are not proven, the accepted
 * tasks that claim the requirement and their checks, and writes `requirements.json`:
 * `{ "lines": [{ "requirement", "statements": [index], "missing", "task": <a planned task> | null }] }`.
 *
 * The supervisor keeps a line only when the ledger agrees (`judgeLines`): the requirement is `partly` in
 * the table, and every statement the line names is in it and not `proven`. Anything else is refused and
 * journaled; the auditor's answer changes no status. A kept line's task is submitted with origin
 * `auditor` through the normal contract gate when it names the requirement, carries the named statements
 * verbatim, would link to the requirement, and the run has not proposed `maxProposals` already; a
 * requirement with an open task an earlier run proposed gets no second one.
 */
import { join } from 'node:path'
import { budgetStatus, journalBudgetBlock } from './budget.mjs'
import { contractFromDirectory, submitTasks } from './contract.mjs'
import { runsDir } from './requirement-audit.mjs'
import { runFreshRole } from './verifier.mjs'

/** The longest sentence of a kept line, in characters. */
export const MISSING_MAX_CHARS = 400

/**
 * A sentence as one clean line: control characters and runs of white space become one space, at most
 * `MISSING_MAX_CHARS` characters.
 * @param {string} text
 * @returns {string}
 */
export function cleanSentence(text) {
  return String(text).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, MISSING_MAX_CHARS)
}

/** Task statuses that are still work. */
const OPEN = Object.freeze(['proposed', 'ready', 'running', 'gated', 'blocked'])

/**
 * The prompt of the auditor for the requirement audit.
 * @param {{ partly: object[], tasks: ReadonlyMap<string, object>, maxProposals: number, setup?: string, protectedGlobs?: readonly string[] }} input
 * @returns {string}
 */
export function requirementAuditorPrompt({ partly, tasks, maxProposals, setup = '', protectedGlobs = [] }) {
  const rows = partly.map((row) => {
    const statements = row.statements.map((statement) => {
      // A held-out check's command is never shown: the auditor writes task text that workers read.
      const proofs = statement.proofs.map((proof) => `      - ${proof.test}: ${proof.heldOut === true ? 'a held-out check (its command is not shown)' : `\`${proof.cmd}\``}, at acceptance ${proof.atAcceptance?.state ?? 'unknown'}, on the tip ${proof.onTip?.state ?? 'not run'}${proof.flaky === true ? ', flaky' : ''}`)
      return [`  - [${statement.index}] ${statement.status}: ${statement.text}${statement.claimedBy.length > 0 ? ` (claimed by ${statement.claimedBy.join(', ')})` : ''}`, ...proofs].join('\n')
    })
    const claimed = row.tasks.accepted.map((id) => {
      const task = tasks.get(id)
      return task === undefined ? `  - ${id}` : `  - ${id} "${task.title}": check \`${task.check?.cmd ?? ''}\`${(task.extraChecks ?? []).some((extra) => extra.origin === 'verifier') ? ' and held-out checks' : ''}; acceptance: ${(task.acceptance ?? []).map((a) => JSON.stringify(a)).join('; ')}`
    })
    return [`### ${row.id} (${row.from}${row.source ? `: ${row.source}` : ''})`, 'Statements:', ...statements, ...(claimed.length > 0 ? ['Accepted tasks that link to it:', ...claimed] : [])].join('\n')
  })
  return [
    '# Requirement audit: what is missing',
    '',
    'You are the auditor. The supervisor built the table below from its ledger: every requirement whose status is `partly` (some accepted work, but not every acceptance statement proven by a passing check). For each such requirement, say in ONE sentence what is missing, naming the statements by their [index]. You may also propose ONE task that would prove them.',
    '',
    'Rules:',
    '- Name only statements that the table shows as not proven (`unproven`, `unclaimed` or `flaky`). A line naming a proven statement is refused.',
    '- You change no status. The supervisor keeps your sentence only when its ledger agrees.',
    `- Propose at most ${maxProposals} tasks in total; propose none if a sentence is enough. A proposed task is admitted through the normal contract gate, as a planned task is:`,
    '  - It names the requirement in `requirements` and carries each named statement VERBATIM in `acceptance`.',
    '  - Its check command fails on this directory as it is now and passes once the task is done.',
    '  - The new test files the check needs (the contract files): CREATE them in this directory (your working directory), at new paths, and list them in `contractFiles`, relative to its root. A task whose contract file is not there is refused. Workers cannot edit them afterwards.',
    '  - Do not write the implementation: anything you change here other than the contract files you list is discarded.',
    ...(setup.trim() === '' ? [] : [`  - The project's setup command is \`${setup}\`; the check runs after it, on a clean checkout.`]),
    ...(protectedGlobs.length === 0 ? [] : [`  - Paths no worker may change: ${protectedGlobs.join(', ')}.`]),
    '- Read the repository (your working directory is the integration tip) before you claim something is missing.',
    '',
    'Write `requirements.json` in the directory named by RATCHET_OUT_DIR:',
    '```json',
    '{ "lines": [ { "requirement": "R07", "statements": [2], "missing": "one sentence", "task": null } ] }',
    '```',
    'A task, when given: `{ "title", "goal", "acceptance": [...], "check": { "cmd", "timeoutSec" }, "contractFiles": [...], "scope": [...], "protected": [...], "requirements": ["R07"], "element": "<id, for a requirement of the discovery plan>" }`.',
    '',
    '## The partly requirements',
    '',
    ...rows.flatMap((row) => [row, '']),
  ].join('\n')
}

/**
 * Judge the auditor's lines against the table (F4.6).
 * @param {object} input
 * @param {{ requirements: object[] }} input.table
 * @param {readonly object[]} input.lines validated lines (`structured.readStructured` name `requirements`)
 * @param {readonly object[]} input.tasks every task
 * @param {readonly { id: string, requirements?: string[] }[]} input.elements the approved plan's elements
 * @param {number} input.maxProposals
 * @returns {{ kept: { requirement: string, statements: number[], missing: string, task: object | null }[],
 *   refused: { requirement: string, statements: number[], reason: string }[] }}
 */
export function judgeLines({ table, lines, tasks, elements, maxProposals }) {
  const rows = new Map(table.requirements.map((row) => [row.id, row]))
  const elementLists = new Map(elements.map((element) => [element.id, new Set(element.requirements ?? [])]))
  const openProposals = new Map()
  for (const task of tasks) {
    if (task.origin !== 'auditor' || !OPEN.includes(task.status)) continue
    for (const id of task.requirements ?? []) if (!openProposals.has(id)) openProposals.set(id, task.id)
  }
  const kept = []
  const refused = []
  const seen = new Set()
  let proposals = 0
  for (const line of lines) {
    const refuse = (reason) => refused.push({ requirement: line.requirement, statements: [...line.statements], reason })
    const row = rows.get(line.requirement)
    if (row === undefined) {
      refuse('no such requirement in the table')
      continue
    }
    if (seen.has(row.id)) {
      refuse('a second line for the same requirement')
      continue
    }
    if (row.status !== 'partly') {
      refuse(`the requirement is ${row.status}, not partly`)
      continue
    }
    if (line.statements.length === 0) {
      refuse('the line names no statement')
      continue
    }
    const unknown = line.statements.filter((index) => row.statements[index] === undefined)
    if (unknown.length > 0) {
      refuse(`no statement ${unknown.join(', ')} in ${row.id}`)
      continue
    }
    const proven = line.statements.filter((index) => row.statements[index].status === 'proven')
    if (proven.length > 0) {
      refuse(`statement ${proven.map((index) => row.statements[index].label ?? index).join(', ')} is proven by ${row.statements[proven[0]].proofs.filter((proof) => proof.task !== null).map((proof) => proof.test).slice(0, 3).join(', ') || 'a mission check'}`)
      continue
    }
    seen.add(row.id)
    let task = line.task ?? null
    if (task !== null) {
      const texts = line.statements.map((index) => row.statements[index].text)
      const problem = task.valid === false
        ? `the proposed task is not valid: ${task.problems.join('; ')}`
        : !(task.requirements ?? []).includes(row.id)
        ? `the proposed task does not name ${row.id} in requirements`
        : texts.find((text) => !task.acceptance.includes(text)) !== undefined
          ? 'the proposed task does not carry the named statements verbatim in acceptance'
          : row.from === 'discovery' && !elementLists.get(task.element)?.has(row.id)
            ? `the proposed task's element does not list ${row.id}, so it would not link to it`
            : openProposals.has(row.id)
              ? `an earlier proposed task for ${row.id} is still open (${openProposals.get(row.id)})`
              : proposals >= maxProposals
                ? `this run already proposed ${maxProposals} tasks (requirementAudit.maxProposals)`
                : null
      if (problem !== null) {
        refused.push({ requirement: row.id, statements: [...line.statements], reason: `task: ${problem}` })
        task = null
      } else proposals += 1
    }
    kept.push({ requirement: row.id, statements: [...line.statements], missing: cleanSentence(line.missing), task })
  }
  return { kept, refused }
}

/**
 * The task input `submitTasks` takes for a proposed task (as the planner's `taskInput`): its check's
 * timeout bounded by `audit.timeoutSec`, its contract commit made from the auditor's directory.
 * @param {object} config
 * @param {object} planned
 * @param {{ commit: string | null, files: string[] }} contract
 * @returns {object}
 */
function taskInput(config, planned, contract) {
  return {
    title: planned.title,
    goal: planned.goal,
    acceptance: planned.acceptance,
    ...(planned.element ? { element: planned.element } : {}),
    requirements: planned.requirements,
    check: { cmd: planned.check.cmd, timeoutSec: Math.min(planned.check.timeoutSec ?? 300, config.audit.timeoutSec) },
    contract: { commit: contract.commit, files: contract.files },
    protected: planned.protected,
    scope: planned.scope,
    deps: [],
  }
}

/**
 * Complete a run's table with the auditor's part (F4.6). The rows of kept lines get `missing` and, for an
 * admitted task, `proposed`.
 *
 * @param {object} ctx
 * @param {{ table: object, tip: string | null, n: number, state: object, tasks: readonly object[], plan: object | null, signal: AbortSignal | null }} input
 * @returns {Promise<{ auditor: object | null, refused: object[], aborted: boolean }>}
 */
export async function completeTable(ctx, { table, tip, n, state, tasks, plan, signal }) {
  const runner = ctx.config.roles.auditor
  const { maxProposals } = ctx.config.requirementAudit
  const none = (result, refused = []) => ({ auditor: { runner, result, kept: 0, refused: refused.length, proposed: [] }, refused, aborted: false })
  if (runner === null || !ctx.config.requirementAudit.auditor || tip === null) return { auditor: null, refused: [], aborted: false }
  const partly = table.requirements.filter((row) => row.status === 'partly')
  if (partly.length === 0) return none('nothing-to-do')
  const funds = budgetStatus(ctx, { runner, role: 'auditor', state })
  if (!funds.available) {
    journalBudgetBlock(ctx, { role: 'auditor', runner, reason: funds.reason })
    return none('blocked')
  }
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const dir = join(runsDir(ctx), String(n))
  const role = await runFreshRole(ctx, {
    role: 'auditor',
    runner,
    commit: tip,
    output: 'requirements',
    purpose: 'requirement-audit',
    subject: 'prompt',
    recordFile: (name) => join(dir, name),
    state,
    signal,
    prompt: () => requirementAuditorPrompt({ partly, tasks: byId, maxProposals, setup: ctx.config.project.setup.cmd, protectedGlobs: ctx.config.project.protected }),
    // The contract files of a kept task are read while the auditor's directory still exists.
    use: async ({ cwd, value }) => {
      const judged = judgeLines({ table, lines: value.lines, tasks, elements: plan?.elements ?? [], maxProposals })
      const contracts = []
      for (const line of judged.kept) contracts.push(line.task === null ? null : await contractFromDirectory(ctx, { dir: cwd, files: line.task.contractFiles }))
      return { ...judged, contracts }
    },
  })
  if (role.aborted) return { auditor: null, refused: [], aborted: true }
  if (role.blocked !== null) return none('blocked')
  if (role.state !== 'ok') return none('undetermined')

  const { kept, refused, contracts } = role.used
  const rows = new Map(table.requirements.map((row) => [row.id, row]))
  const proposals = kept.flatMap((line, index) => (line.task === null ? [] : [{ line, input: taskInput(ctx.config, line.task, contracts[index]) }]))
  const proposed = []
  if (proposals.length > 0) {
    const results = await submitTasks(ctx, proposals.map((proposal) => proposal.input), { origin: 'auditor', signal })
    for (const [index, result] of results.entries()) {
      const { line } = proposals[index]
      if (result.admitted) {
        proposed.push(result.taskId)
        rows.get(line.requirement).proposed = result.taskId
      } else refused.push({ requirement: line.requirement, statements: line.statements, reason: `task: the contract gate refused it (${result.result}${result.detail ? `: ${result.detail}` : ''})` })
    }
  }
  for (const line of kept) rows.get(line.requirement).missing = line.missing
  return { auditor: { runner, result: 'ok', kept: kept.length, refused: refused.length, proposed }, refused, aborted: false }
}
