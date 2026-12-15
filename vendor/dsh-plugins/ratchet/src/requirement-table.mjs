/**
 * The requirement table of the requirement audit (FLOW.md F4.2, F4.3): for every requirement and each of
 * its acceptance statements, the accepted tasks that claim it, the checks that prove it with their
 * results, and a status. Pure: the caller reads the ledger, the gate receipts and the evidence, and this
 * module judges. Nothing here runs a command or a model, and nothing here decides anything about work.
 */
import { isObject } from './records.mjs'

/** Statuses of a requirement, in the order a reader is given counts. */
export const REQUIREMENT_STATUSES = Object.freeze(['works', 'partly', 'open', 'wrong', 'noTask'])

/** F5's assurance levels, lowest first, as `assurance.mjs` `ASSURANCE_LEVELS` gives them (FLOW.md F5.4). */
export const ASSURANCE_ORDER = Object.freeze(['none', 'claimed', 'checked', 'reviewed', 'seen'])

/** Task statuses whose work counts as accepted. */
const ACCEPTED = Object.freeze(['accepted', 'merged', 'satisfied'])
/** Task statuses that link and claim nothing. */
const DEAD = Object.freeze(['superseded', 'rejected'])
const LABEL = /^([A-Za-z0-9_-]{1,64}):\s/

/**
 * The requirements of both sources (F4.2), excluded ones left out: `mission.requirements` first, then the
 * approved discovery plan's.
 * @param {{ mission?: Record<string, object> | null, plan?: { revision?: number, requirements?: object[] } | null }} sources
 * @returns {{ id: string, from: 'mission' | 'discovery', disposition: string, source: string, acceptance: string[], checks: string[] }[]}
 */
export function requirementsOf({ mission = null, plan = null }) {
  const out = []
  for (const [id, r] of Object.entries(mission ?? {})) {
    if (!isObject(r) || r.disposition === 'excluded') continue
    out.push({ id, from: 'mission', disposition: r.disposition, source: r.source ?? '', acceptance: [...(r.acceptance ?? [])], checks: [...(r.checks ?? [])] })
  }
  const seen = new Set(out.map((r) => r.id))
  for (const r of plan?.requirements ?? []) {
    if (!isObject(r) || typeof r.id !== 'string' || r.disposition === 'excluded' || seen.has(r.id)) continue
    out.push({ id: r.id, from: 'discovery', disposition: r.disposition, source: r.source ?? '', acceptance: [...(r.acceptance ?? [])], checks: [] })
  }
  return out
}

/**
 * The statement labels (`R07-08: …`) that resolve to exactly one statement, as `requirementTrace` resolves
 * them: a label that two statements share, or that is itself a requirement id, is no label.
 * @param {readonly { id: string, acceptance: string[] }[]} requirements
 * @returns {Map<string, { requirement: string, index: number }>}
 */
export function statementLabels(requirements) {
  const ids = new Set(requirements.map((r) => r.id))
  const found = new Map()
  for (const requirement of requirements) {
    requirement.acceptance.forEach((statement, index) => {
      const label = LABEL.exec(statement)?.[1]
      if (!label || ids.has(label)) return
      found.set(label, found.has(label) ? null : { requirement: requirement.id, index })
    })
  }
  return new Map([...found].filter(([, where]) => where !== null))
}

/**
 * Whether `text` contains `word` as a whole word (letters, digits, `_` and `-` bound a word).
 * @param {string} text
 * @param {string} word
 * @returns {boolean}
 */
export function hasWord(text, word) {
  if (word === '') return false
  let at = text.indexOf(word)
  while (at !== -1) {
    const before = at === 0 ? '' : text[at - 1]
    const after = text[at + word.length] ?? ''
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true
    at = text.indexOf(word, at + 1)
  }
  return false
}

/**
 * The test id of a proof's check, as the test catalogue names tests (RATCHET-TEST-CATALOGUE-SPEC section 3)
 * and F8's flaky ledger keys them: `check:<taskId>:main` for a task's own check, `check:<taskId>:<checkId>`
 * for an extra check, `mission:<requirementId>:<n>` for the requirement's `n`-th mission check (from 0).
 * Also the key a proof's results on the tip are carried under from one run to the next.
 * @param {{ kind: string, task: string | null, check: string, requirement?: string, index?: number }} proof
 * @returns {string}
 */
export function proofKey(proof) {
  if (proof.kind === 'mission-check') return `mission:${proof.requirement}:${proof.index}`
  return `check:${proof.task}:${proof.kind === 'task-check' ? 'main' : proof.check}`
}

/**
 * The state that judges a proof: its result on the tip when that is known and determined, else its result
 * at acceptance.
 * @param {{ atAcceptance: { state: string } | null, onTip: { state: string } | null }} proof
 * @returns {string | null}
 */
export function effectiveState(proof) {
  if (proof.onTip !== null && proof.onTip.state !== 'undetermined') return proof.onTip.state
  return proof.atAcceptance?.state ?? null
}

/**
 * Whether a proof holds: its effective state is `pass`, its check has no open flaky record (F8), and its
 * task was not accepted on a check the worker could change (F5 level `claimed`, `self-graded`): such a check
 * proves nothing independently, however often it passes.
 * @param {{ atAcceptance: object | null, onTip: object | null, flaky: boolean | null, assurance?: string | null }} proof
 * @returns {boolean}
 */
export function proofHolds(proof) {
  return effectiveState(proof) === 'pass' && proof.flaky !== true && proof.assurance !== 'claimed'
}

/**
 * The status of one statement (F4.3).
 * @param {{ claimedBy: string[], proofs: object[] }} statement
 * @returns {string}
 */
export function statementStatus({ claimedBy, proofs }) {
  if (proofs.some((proof) => proof.onTip?.state === 'fail')) return 'failing'
  if (proofs.some(proofHolds)) return 'proven'
  if (proofs.some((proof) => proof.flaky === true && effectiveState(proof) === 'pass')) return 'flaky'
  if (claimedBy.length > 0 || proofs.length > 0) return 'unproven'
  return 'unclaimed'
}

/**
 * The status of one requirement (F4.3).
 * @param {{ statements: { status: string }[], tasks: { accepted: string[], open: string[] } }} row
 * @returns {string}
 */
export function requirementStatus({ statements, tasks }) {
  if (statements.some((statement) => statement.status === 'failing')) return 'wrong'
  const proven = statements.filter((statement) => statement.status === 'proven').length
  if (statements.length > 0 ? proven === statements.length : tasks.accepted.length > 0) return 'works'
  if (tasks.accepted.length > 0 || proven > 0) return 'partly'
  if (tasks.open.length > 0) return 'open'
  return 'noTask'
}

/** Why a linked statement is at most `checked` (FLOW.md F14.3). */
export const LINK_CAP_REASON = 'linked after acceptance; not reviewed for this statement'

/**
 * FLOW.md F14.3: the level a link-claimed proof is judged at. A reviewer judged a task's own statements against
 * its change; a statement linked to it later was never put to that review, so `reviewed` and `seen` drop to
 * `checked` (the check holds, nobody judged that it fits). Lower levels, and no level, stay as they are.
 * @param {string | null} level
 * @returns {string | null}
 */
function capAtChecked(level) {
  return level !== null && ASSURANCE_ORDER.indexOf(level) > ASSURANCE_ORDER.indexOf('checked') ? 'checked' : level
}

/**
 * @param {readonly (string | null)[]} levels
 * @returns {string | null} the highest F5 level among them, or null
 */
function highestAssurance(levels) {
  let best = -1
  for (const level of levels) best = Math.max(best, ASSURANCE_ORDER.indexOf(level))
  return best === -1 ? null : ASSURANCE_ORDER[best]
}

/**
 * The result of one check in a gate receipt, as a proof's `atAcceptance`.
 * @param {object | null} receipt a parsed `gate.json`
 * @param {object} task
 * @param {string} check `check` or an extra check's id
 * @returns {{ state: string, commit: string | null, attempt: number | null } | null}
 */
function resultAtAcceptance(receipt, task, check) {
  if (!isObject(receipt)) return null
  const entry = check === 'check' ? receipt.check : (Array.isArray(receipt.extraChecks) ? receipt.extraChecks.find((extra) => extra?.id === check) : null)
  if (!isObject(entry) || typeof entry.state !== 'string') return null
  return { state: entry.state, commit: task.accepted?.commit ?? null, attempt: Number.isInteger(receipt.attempt) ? receipt.attempt : null }
}

/**
 * Build the table (F4.2, F4.3).
 *
 * @param {object} input
 * @param {ReturnType<typeof requirementsOf>} input.requirements
 * @param {readonly object[]} input.tasks every task record
 * @param {readonly { id: string, requirements: string[] }[]} [input.elements] the approved discovery plan's
 *   elements: a discovery requirement is linked only through a task whose element lists it
 * @param {ReadonlyMap<string, object | null>} [input.receipts] task id → the accepted try's gate receipt
 * @param {object | null} [input.missionEvidence] `state.missionEvidence`
 * @param {string | null} input.tip the integration commit the table judges
 * @param {ReadonlyMap<string, { state: string, commit: string, at: string }>} [input.tipResults] proof key →
 *   a result of the proof (used only when its commit is `tip`)
 * @param {((proof: object) => boolean) | null} [input.flaky] whether a proof's check has an open flaky record
 *   (F8), or null when F8 is absent
 * @param {((task: object) => string | null) | null} [input.assurance] a task's F5 assurance, or null when F5
 *   is absent
 * @param {readonly { n: number, taskId: string, requirement: string, statements: number[], by: string }[]} [input.links]
 *   FLOW.md F14.3: accepted work linked to statements after the fact (numbered from 1); a link claims the
 *   statements it names for its task, as the task's own acceptance would
 * @returns {{ requirements: object[], counts: Record<string, number>, unlinked: { count: number, tasks: object[] } }}
 */
export function requirementTable({
  requirements, tasks, elements = [], receipts = new Map(), missionEvidence = null, tip, tipResults = new Map(), flaky = null, assurance = null, links: linkRecords = [],
}) {
  const labels = statementLabels(requirements)
  const labelAt = new Map()
  for (const [label, { requirement, index }] of labels) {
    if (!labelAt.has(requirement)) labelAt.set(requirement, new Map())
    labelAt.get(requirement).set(index, label)
  }
  const byElement = new Map(elements.map((element) => [element.id, new Set(element.requirements ?? [])]))
  const live = tasks.filter((task) => !DEAD.includes(task.status))
  const sourceOf = new Map(requirements.map((r) => [r.id, r.from]))

  // FLOW.md F14.3: task → requirement → statement index → the links that claim it.
  const linkedStatements = new Map()
  for (const link of linkRecords) {
    if (!sourceOf.has(link.requirement)) continue
    const byRequirement = linkedStatements.get(link.taskId) ?? new Map()
    const byIndex = byRequirement.get(link.requirement) ?? new Map()
    for (const s of link.statements) {
      if (!byIndex.has(s - 1)) byIndex.set(s - 1, [])
      byIndex.get(s - 1).push({ n: link.n, by: link.by })
    }
    byRequirement.set(link.requirement, byIndex)
    linkedStatements.set(link.taskId, byRequirement)
  }
  /** The requirements a task links to (F4.2), its own and those it is linked to (F14.3). */
  const linksOf = (task) => {
    const out = new Set()
    for (const ref of [...(task.requirements ?? []), ...(linkedStatements.get(task.id)?.keys() ?? [])]) {
      const id = sourceOf.has(ref) ? ref : labels.get(ref)?.requirement
      if (id === undefined) continue
      if (sourceOf.get(id) === 'discovery' && !byElement.get(task.element)?.has(id)) continue
      out.add(id)
    }
    return out
  }
  // Index once in ledger order. The same acceptance can prove many statements.
  const tasksByRequirement = new Map()
  const unlinkedTasks = []
  const levels = new Map()
  for (const task of live) {
    const ids = linksOf(task)
    if (ids.size === 0) unlinkedTasks.push({ id: task.id, status: task.status, title: task.title })
    for (const id of ids) {
      if (!tasksByRequirement.has(id)) tasksByRequirement.set(id, [])
      tasksByRequirement.get(id).push(task)
    }
  }
  const levelOf = (task) => {
    if (assurance === null) return (task.flags ?? []).includes('self-graded') ? 'claimed' : null
    if (!levels.has(task.id)) levels.set(task.id, assurance(task))
    return levels.get(task.id)
  }

  const onTipOf = (key, heldOut) => {
    // A held-out check runs only with its hidden files, which a re-run on the tip does not have: no result
    // on the tip is ever taken for it (FLOW.md F4.3).
    if (heldOut) return null
    const result = tipResults.get(key)
    return result && tip !== null && result.commit === tip ? { state: result.state, commit: result.commit, at: result.at, ...(result.tail ? { tail: result.tail } : {}) } : null
  }
  const proofOf = (base) => {
    const test = proofKey(base)
    const proof = { test, ...base, onTip: onTipOf(test, base.heldOut === true), flaky: null }
    if (flaky !== null) proof.flaky = flaky(proof) === true
    return proof
  }
  const missionOnTip = missionEvidence !== null && isObject(missionEvidence) && missionEvidence.commit === tip && tip !== null ? missionEvidence : null

  const rows = requirements.map((requirement) => {
    const linked = tasksByRequirement.get(requirement.id) ?? []
    const accepted = linked.filter((task) => ACCEPTED.includes(task.status))
    const open = linked.filter((task) => !ACCEPTED.includes(task.status))
    const statements = requirement.acceptance.map((text, index) => {
      const label = labelAt.get(requirement.id)?.get(index) ?? null
      const claimedBy = []
      const proofs = []
      const provers = new Map()
      const viaLinks = []
      let capped = false
      for (const task of accepted) {
        const own = (task.acceptance ?? []).flatMap((statement, j) => (statement === text || (label !== null && hasWord(statement, label)) ? [j] : []))
        const byRequirements = label !== null && (task.requirements ?? []).includes(label)
        const byLinks = linkedStatements.get(task.id)?.get(requirement.id)?.get(index) ?? []
        if (own.length === 0 && !byRequirements && byLinks.length === 0) continue
        claimedBy.push(task.id)
        const onlyLinked = own.length === 0 && !byRequirements
        if (onlyLinked) viaLinks.push(...byLinks.map((link) => ({ task: task.id, ...link })))
        const receipt = receipts.get(task.id) ?? null
        // F5's level of the task; without F5 the flag F5 reads decides the one level that matters here.
        const taskLevel = levelOf(task)
        // FLOW.md F14.3: a statement linked after acceptance was never in that task's review: at most `checked`.
        const level = onlyLinked ? capAtChecked(taskLevel) : taskLevel
        if (level !== taskLevel) capped = true
        const extras = (task.extraChecks ?? []).filter((extra) => own.includes(extra.acceptance))
        const made = extras.length > 0
          ? extras.map((extra) => proofOf({ kind: 'extra-check', task: task.id, check: extra.id, cmd: extra.cmd, heldOut: extra.origin === 'verifier', assurance: level, atAcceptance: resultAtAcceptance(receipt, task, extra.id) }))
          : [proofOf({ kind: 'task-check', task: task.id, check: 'check', cmd: task.check?.cmd ?? '', heldOut: false, assurance: level, atAcceptance: resultAtAcceptance(receipt, task, 'check') })]
        proofs.push(...made)
        provers.set(task.id, made)
      }
      for (const [checkIndex, cmd] of requirement.checks.entries()) {
        const result = missionOnTip?.requirements?.[requirement.id]
        const entry = Array.isArray(result?.checks) ? result.checks.find((check) => check?.cmd === cmd) : null
        const onTip = isObject(entry) && typeof entry.state === 'string' ? { state: entry.state, commit: tip, at: missionOnTip.at ?? null } : null
        const base = { kind: 'mission-check', task: null, check: cmd, cmd, heldOut: false, requirement: requirement.id, index: checkIndex }
        const proof = { test: proofKey(base), ...base, atAcceptance: null, onTip, flaky: null }
        if (flaky !== null) proof.flaky = flaky(proof) === true
        proofs.push(proof)
      }
      const statement = {
        index, label, text, status: '', claimedBy, proofs, assurance: null,
        ...(viaLinks.length === 0 ? {} : { links: viaLinks }),
        ...(capped ? { capped: LINK_CAP_REASON } : {}),
      }
      statement.status = statementStatus(statement)
      if (statement.status === 'proven' && assurance !== null) {
        statement.assurance = highestAssurance([...provers.values()].flat().filter(proofHolds).map((proof) => proof.assurance))
      }
      return statement
    })
    const row = {
      id: requirement.id,
      from: requirement.from,
      disposition: requirement.disposition,
      source: requirement.source,
      status: '',
      tasks: { accepted: accepted.map((task) => task.id), open: open.map((task) => task.id) },
      statements,
      missing: null,
      proposed: null,
    }
    row.status = requirementStatus(row)
    return row
  })

  const counts = Object.fromEntries(REQUIREMENT_STATUSES.map((status) => [status, rows.filter((row) => row.status === status).length]))
  return { requirements: rows, counts, unlinked: { count: unlinkedTasks.length, tasks: unlinkedTasks } }
}

/**
 * What changed between two runs: requirements whose status differs, in the order of the newer run.
 * @param {{ n: number, requirements: { id: string, status: string }[] } | null} previous
 * @param {{ id: string, status: string }[]} current
 * @returns {{ since: number | null, status: { id: string, from: string | null, to: string }[] }}
 */
export function changesSince(previous, current) {
  if (previous === null) return { since: null, status: [] }
  const before = new Map(previous.requirements.map((row) => [row.id, row.status]))
  return {
    since: previous.n,
    status: current.filter((row) => before.get(row.id) !== row.status).map((row) => ({ id: row.id, from: before.get(row.id) ?? null, to: row.status })),
  }
}
