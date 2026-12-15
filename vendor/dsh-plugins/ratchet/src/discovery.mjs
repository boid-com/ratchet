/** Interactive product discovery and client review. Neither workers nor model roles approve anything. */
import { isObject } from './records.mjs'
import { projectAuthorized } from './authorization.mjs'
import { join } from 'node:path'
import { readFileSync, lstatSync, mkdirSync, copyFileSync } from 'node:fs'
import { sha256, readJsonIfExists, writeAtomic } from './fsx.mjs'
import { RatchetError } from './errors.mjs'
import { approvedGoalText, keepApprovedCopy, goalStatus } from './goal.mjs'
import { updateState, loadState } from './state.mjs'
import { validateGlob, matchAny } from './globs.mjs'

// RegExp.test coerces missing and numeric IDs to text. Only strings can be
// referenced later by CLI arguments and dependency lists.
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)
const ELEMENT_LISTS = ['requirements', 'dependsOn', 'scope', 'criteria', 'reviewSteps', 'checks']
const text = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 12000
const strings = (v) => Array.isArray(v) && v.length <= 100 && v.every(text)
export const discoveryFile = (ctx) => join(ctx.stateDir, 'discovery.json')
const refuse = (message) => { throw new RatchetError('E_PRECONDITION_DISCOVERY', message) }

export const INTAKE = Object.freeze([
  ['outcome', 'Who is this for, what problem should it solve, and what should a successful first version let them do?'],
  ['scope', 'What must be included, what is optional, and what is explicitly out of scope?'],
  ['experience', 'What should it look, sound or feel like? Share references, examples and things to avoid where relevant.'],
  ['constraints', 'What platforms, integrations, accessibility needs, budget, schedule or technical constraints matter?'],
  ['priorities', 'Which uncertain or high-impact elements should we isolate and get right first?'],
  ['review', 'How would you like to inspect each element yourself, and which decisions may the agent make without asking?'],
])

export function loadDiscovery(ctx) {
  if (typeof ctx.stateDir !== 'string') return null
  const d = readJsonIfExists(discoveryFile(ctx), null)
  if (d === null) return null
  if (!isObject(d) || d.version !== 1 || typeof d.brief !== 'string' || !d.brief.trim() || d.brief.length > 65536 || !Array.isArray(d.questions) || !Array.isArray(d.history)) refuse('invalid discovery record')
  return d
}
function save(ctx, d, event, detail = {}) {
  d.updatedAt = ctx.clock.iso()
  ctx.integrity.writeJson(discoveryFile(ctx), d)
  ctx.journal.append(`discovery.${event}`, detail)
  updateState(ctx, (s) => { s.goalMet = null; s.goalCheckedCommit = null })
  return d
}
function need(ctx) { return loadDiscovery(ctx) ?? refuse('start product discovery first') }
export function inputHash(d) { return sha256(JSON.stringify([d.brief, d.questions.map((q) => [q.id, q.prompt, q.required, q.answer])])) }
function feedbackHash(d) { return sha256(JSON.stringify(d.history.filter((h) => h.type === 'changes-requested').map((h) => [h.id, h.presentation, h.feedback]))) }

/** `who` in the functions below: the actor and request of the command (section 11.2), recorded on the journal event. */
export function startDiscovery(ctx, brief = null, who = {}) {
  if (brief === null || brief === undefined) {
    if (goalStatus(ctx).state === 'problem') refuse('provide the client’s actual brief with --file; the goal template is not a client brief')
    brief = approvedGoalText(ctx)
  }
  if (loadDiscovery(ctx)) refuse('discovery already exists; answer questions or revise the draft')
  if (typeof brief !== 'string' || !brief.trim() || brief.length > 65536) refuse('a nonempty product brief of at most 64 KiB is required')
  const d = { version: 1, brief, questions: projectAuthorized(ctx.config) ? [] : INTAKE.map(([id, prompt]) => ({ id, prompt, required: true, answer: null })),
    draft: null, approved: null, reviews: {}, history: [], createdAt: ctx.clock.iso() }
  return save(ctx, d, 'started', who)
}
export function answerDiscovery(ctx, id, answer, who = {}) {
  const d = need(ctx), q = d.questions.find((q) => q.id === id)
  if (!q || !text(answer)) refuse('name an existing question and provide the client’s actual answer')
  if (q.answer === answer) return d
  d.history.push({ type: 'answer', id, previous: q.answer, answer, at: ctx.clock.iso() })
  q.answer = answer
  return save(ctx, d, 'answered', { id, ...who })
}

/** Model output is a proposal only. Check source quotations, dependency graph, coverage and reviewability. */
export function validateDiscoveryDraft(raw, d) {
  const problems = []
  if (!isObject(raw)) return { draft: null, problems: ['draft must be an object'] }
  if (!text(raw.summary)) problems.push('summary must describe the proposed product')
  if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > 100) problems.push('define 1–100 requirements')
  if (!Array.isArray(raw.elements) || raw.elements.length === 0 || raw.elements.length > 50) problems.push('define 1–50 independently reviewable elements')
  if (problems.length) return { draft: null, problems }
  const sources = [d.brief, ...d.questions.map((q) => q.answer ?? ''), ...d.history.filter((h) => ['changes-requested', 'accepted'].includes(h.type)).map((h) => h.feedback)]
  const byId = validateRequirements(raw.requirements, sources, problems)
  const elements = validateElements(raw.elements, byId, problems)
  const requirements = [...byId.values()]
  const covered = new Set()
  for (const element of elements.values()) {
    if (element.required) for (const id of element.requirements) covered.add(id)
  }
  for (const r of requirements) {
    if (r.disposition === 'required' && !covered.has(r.id)) problems.push(`${r.id}: required behavior has no required review element`)
  }
  validateDependencies(elements, raw.finalReview, problems)
  return { draft: problems.length ? null : { summary: raw.summary, finalReview: raw.finalReview, requirements, elements: [...elements.values()] }, problems }
}

// Keep the input order for stable revision hashes while indexing cross-references by ID.
function validateRequirements(entries, sources, problems) {
  const byId = new Map()
  for (const r of entries) {
    if (!isObject(r) || !validId(r.id) || byId.has(r.id)) { problems.push('requirement ids must be valid and unique'); continue }
    if (!text(r.source) || !sources.some((s) => s.includes(r.source))) problems.push(`${r.id}: quote the brief or a client answer exactly`)
    if (!['required', 'optional', 'excluded'].includes(r.disposition)) problems.push(`${r.id}: invalid disposition`)
    if (!strings(r.acceptance) || (r.disposition !== 'excluded' && r.acceptance.length === 0)) problems.push(`${r.id}: define observable, testable or client-judgable acceptance`)
    byId.set(r.id, { id: r.id, source: r.source, disposition: r.disposition, acceptance: r.acceptance })
  }
  return byId
}

function validateElements(entries, requirements, problems) {
  const elements = new Map()
  for (const e of entries) {
    if (!isObject(e) || !validId(e.id) || elements.has(e.id)) { problems.push('element ids must be valid and unique'); continue }
    for (const key of ['title', 'outcome', 'isolation']) if (!text(e[key])) problems.push(`${e.id}: ${key} is required`)
    const invalidLists = ELEMENT_LISTS.filter((key) => !strings(e[key]))
    for (const key of invalidLists) problems.push(`${e.id}: ${key} must be an array of strings`)
    for (const key of ['requirements', 'scope', 'criteria', 'reviewSteps']) if (!e[key]?.length) problems.push(`${e.id}: ${key} cannot be empty`)
    if (invalidLists.length > 0) continue
    if (e.scope.some((g) => validateGlob(g))) problems.push(`${e.id}: invalid scope glob`)
    const positive = [], constraints = []
    if (e.constraints !== undefined && !strings(e.constraints)) problems.push(`${e.id}: constraints must be requirement ids`)
    for (const id of e.requirements) {
      const r = requirements.get(id)
      if (!r) problems.push(`${e.id}: unknown requirement ${id}`)
      else (r.disposition === 'excluded' ? constraints : positive).push(id)
    }
    for (const id of Array.isArray(e.constraints) ? e.constraints : []) {
      if (requirements.get(id)?.disposition !== 'excluded') problems.push(`${e.id}: constraint ${id} must name an exclusion`)
      else constraints.push(id)
    }
    if (!positive.length) problems.push(`${e.id}: an exclusion is a constraint, not a feature to build; reference a positive requirement`)
    if (typeof e.required !== 'boolean') problems.push(`${e.id}: required must be explicit`)
    const reviewBy = e.reviewBy ?? 'client'
    if (!['client', 'checks'].includes(reviewBy)) problems.push(`${e.id}: reviewBy must be client or checks`)
    if (reviewBy === 'checks' && !e.checks.length) problems.push(`${e.id}: delegated acceptance requires technical checks`)
    let preview = null
    if (e.preview !== undefined && e.preview !== null) {
      if (!isObject(e.preview) || !text(e.preview.check) || !text(e.preview.manifest)
        || e.preview.manifest.startsWith('/') || e.preview.manifest.includes('\\')
        || e.preview.manifest.split('/').some((p) => !p || ['..', '.', '.git', '.ratchet'].includes(p))) problems.push(`${e.id}: preview needs a registered check id and a contained manifest path`)
      else preview = { check: e.preview.check, manifest: e.preview.manifest }
    }
    elements.set(e.id, { id: e.id, title: e.title, outcome: e.outcome, isolation: e.isolation, requirements: [...new Set(positive)], constraints: [...new Set(constraints)],
      dependsOn: e.dependsOn, scope: e.scope, criteria: e.criteria, reviewSteps: e.reviewSteps, checks: [...new Set(e.checks)], preview, reviewBy, required: e.required })
  }
  return elements
}

/** Reject cycles and unknown dependencies before walking back from the final review. */
function validateDependencies(elements, finalReview, problems) {
  const visiting = new Set(), visited = new Set()
  function visit(id) {
    if (visiting.has(id)) { problems.push(`dependency cycle at ${id}`); return }
    if (visited.has(id)) return
    const e = elements.get(id)
    if (!e) { problems.push(`unknown dependency ${id}`); return }
    visiting.add(id)
    for (const dep of Array.isArray(e.dependsOn) ? e.dependsOn : []) visit(dep)
    visiting.delete(id); visited.add(id)
  }
  for (const id of elements.keys()) visit(id)
  const final = elements.get(finalReview)
  if (!final || !final.required) problems.push('finalReview must name a required whole-product review element')
  else if (problems.length === 0) {
    const covered = new Set()
    const cover = (id) => { if (covered.has(id)) return; covered.add(id); elements.get(id).dependsOn.forEach(cover) }
    cover(final.id)
    for (const e of elements.values()) if (e.required && !covered.has(e.id)) problems.push(`${e.id}: required element must feed into the final product review`)
  }
}

export function proposeDiscovery(ctx, raw, questions = [], who = {}) {
  const d = need(ctx)
  if (!Array.isArray(questions) || questions.length > 12) refuse('ask at most 12 targeted follow-up questions per proposal')
  for (const q of questions) {
    if (!isObject(q) || !validId(q.id) || !text(q.prompt) || typeof q.required !== 'boolean') refuse('invalid follow-up question')
    const existing = d.questions.find((old) => old.id === q.id)
    if (existing && (existing.prompt !== q.prompt || existing.required !== q.required)) refuse('do not silently rewrite a question the client has already seen; use a new id')
    if (!existing) d.questions.push({ id: q.id, prompt: q.prompt, required: q.required, answer: null })
  }
  if (d.questions.length > 100) refuse('discovery has too many unanswered/redundant questions')
  const delegated = projectAuthorized(ctx.config)
  // Every autonomous checkpoint needs actual checks; a blank checklist never proves completion.
  if (delegated && Array.isArray(raw?.elements)) raw = { ...raw, elements: raw.elements.map((e) => ({ ...e, reviewBy: 'checks' })) }
  const checked = raw === null ? { draft: null, problems: [] } : validateDiscoveryDraft(raw, d)
  if (delegated && checked.draft) {
    for (const e of checked.draft.elements) for (const cmd of e.checks) {
      if (!Object.hasOwn(ctx.config.checks, cmd)) checked.problems.push(`${e.id}: register structured check ${cmd} before autonomous acceptance`)
    }
  }
  if (checked.problems.length) refuse(checked.problems.join('; '))
  if (checked.draft) {
    const inputs = inputHash(d)
    d.draft = { ...checked.draft, inputHash: inputs, feedbackHash: feedbackHash(d), revision: sha256(JSON.stringify([inputs, feedbackHash(d), checked.draft])) }
  }
  save(ctx, d, 'proposed', { revision: d.draft?.revision ?? null, ...who })
  if (delegated && checked.draft) return approveDiscovery(ctx, d.draft.revision, 'Authorized by the project initiation policy; acceptance remains subject to declared checks.', { ...who, authority: 'project' })
  return d
}

function goalDocument(d, draft) {
  return `# Product brief\n\n${d.brief}\n\n## Client decisions\n\n${d.questions.filter((q) => q.answer !== null).map((q) => `- ${q.prompt}\n  ${q.answer}`).join('\n')}\n\n## Scoped client updates\n\n${d.history.filter((h) => h.type === 'changes-requested').map((h) => `- ${h.id}: ${h.feedback}`).join('\n')}\n\n## Approved requirements\n\n${draft.requirements.map((r) => `- ${r.id} (${r.disposition}): ${r.source}\n${r.acceptance.map((a) => `  - ${a}`).join('\n')}`).join('\n')}\n`
}
export function approveDiscovery(ctx, revision, confirmation, who = {}) {
  const d = need(ctx)
  if (!text(confirmation)) refuse('record the client’s explicit confirmation')
  if (!d.draft || revision !== d.draft.revision || (inputHash(d) !== d.draft.inputHash || feedbackHash(d) !== d.draft.feedbackHash)) refuse('the draft changed; show the current review and approve its exact revision')
  const missing = d.questions.filter((q) => q.required && !q.answer)
  if (missing.length && !projectAuthorized(ctx.config)) refuse(`client answers still needed: ${missing.map((q) => q.id).join(', ')}`)
  const goal = goalDocument(d, d.draft)
  if (goal.length > 262144) refuse('approved product brief exceeds 256 KiB; make the decisions concise without dropping requirements')
  // Explicit client plan approval also pins the complete brief/decisions, not a lossy summary.
  writeAtomic(ctx.paths.goal(), goal)
  keepApprovedCopy(ctx, Buffer.from(goal))
  ctx.integrity.writeJson(ctx.paths.goalLock(), { sha256: sha256(goal), approvedAt: ctx.clock.iso() })
  d.approved = { ...d.draft, goalHash: sha256(goal), confirmation, at: ctx.clock.iso() }
  d.history.push({ type: 'plan-approved', revision, confirmation, at: ctx.clock.iso() })
  return save(ctx, d, 'approved', { revision, ...who })
}

/**
 * Hash only this element and its specification dependencies, so unrelated elements can proceed. Of
 * project.setup only the command is part of the specification, never its time limit (FLOW.md F25.4).
 */
export function elementRevision(ctx, d, id, plan = d?.approved) {
  return revisionOf(ctx, plan, id, ctx.config.project.setup.cmd)
}

/**
 * The revision as releases before FLOW.md F25.4 computed it, with the whole of project.setup (its time limit
 * too), from the configuration as it is now. A task or a review stamped by such a release still matches its
 * element while project.setup is what it was when it was stamped.
 */
export function legacyElementRevision(ctx, d, id, plan = d?.approved) {
  return revisionOf(ctx, plan, id, ctx.config.project.setup)
}

/** Whether a revision stamped on a task or a review is its element's current one, in either form. */
export function revisionCurrent(ctx, d, id, stored) {
  return typeof stored === 'string' && (stored === elementRevision(ctx, d, id) || stored === legacyElementRevision(ctx, d, id))
}

function revisionOf(ctx, plan, id, setup, seen = new Set(), memo = new Map()) {
  if (memo.has(id)) return memo.get(id)
  const e = plan?.elements.find((e) => e.id === id)
  if (!e || seen.has(id)) return null
  const next = new Set([...seen, id])
  const revision = sha256(JSON.stringify([plan.inputHash, plan.summary, e, plan.requirements.filter((r) => e.requirements.includes(r.id) || e.constraints?.includes(r.id)),
    e.dependsOn.map((dep) => revisionOf(ctx, plan, dep, setup, next, memo)),
    [...new Set([...e.checks, ...(e.preview ? [e.preview.check] : [])])].map((cmd) => [cmd, ctx.config.checks?.[cmd] ?? null]), setup]))
  memo.set(id, revision)
  return revision
}
export function pendingElement(ctx, d, id) {
  if (!d.approved || inputHash(d) !== d.approved.inputHash) return true
  if (goalStatus(ctx).sha256 !== d.approved.goalHash) return true
  return d.draft?.revision !== d.approved.revision && elementRevision(ctx, d, id, d.draft) !== elementRevision(ctx, d, id)
}
export function elementAccepted(ctx, d, id, seen = new Set(), memo = new Map()) {
  if (memo.has(id)) return memo.get(id)
  if (seen.has(id) || pendingElement(ctx, d, id)) return false
  const e = d.approved?.elements.find((e) => e.id === id), r = d.reviews[id]
  if (id === d.approved?.finalReview && r?.commit !== loadState(ctx).integration) return false
  if (!e || r?.decision !== 'accepted' || !revisionCurrent(ctx, d, id, r.elementRevision) || !previewIntact(ctx, r)) return false
  const next = new Set([...seen, id])
  const accepted = e.dependsOn.every((dep) => elementAccepted(ctx, d, dep, next, memo) && r.dependencies?.[dep] === d.reviews[dep].approval)
  memo.set(id, accepted)
  return accepted
}
export function reviewPending(ctx, d, e) {
  const r = d.reviews[e.id]
  return r?.decision === 'pending' && (e.id !== d.approved.finalReview || r.commit === loadState(ctx).integration) && r.technicalPassed && revisionCurrent(ctx, d, e.id, r.elementRevision)
    && previewIntact(ctx, r) && e.dependsOn.every((dep) => elementAccepted(ctx, d, dep) && r.dependencies?.[dep] === d.reviews[dep].approval)
}
/**
 * Why a task may not be admitted, or, with `dispatch`, started, against the approved specification. With
 * `waits: false` only what the task itself must change for (FLOW.md F25.4): a waiting for the client (an
 * approval, a review, feedback on a preview) is left out.
 */
export function discoveryTaskProblems(ctx, task, { dispatch = false, waits = true } = {}) {
  const d = loadDiscovery(ctx)
  if (!d) return []
  if (!d.approved) return waits ? ['the client has not approved the product plan'] : []
  const e = d.approved.elements.find((e) => e.id === task.element)
  if (!e) return ['task must name an approved review element']
  const problems = []
  if (waits && pendingElement(ctx, d, e.id)) problems.push(`${e.title}: specification changes need client approval`)
  if (!revisionCurrent(ctx, d, e.id, task.elementRevision)) problems.push(`${e.title}: task uses an older specification; replan it`)
  if (!task.acceptance.length) problems.push(`${e.title}: define what this implementation task independently proves; client criteria remain on the element`)
  if (dispatch && waits && reviewPending(ctx, d, e)) problems.push(`${e.title}: the preserved preview is waiting for client feedback`)
  if (dispatch && elementAccepted(ctx, d, e.id)) problems.push(`${e.title}: already accepted by the client; request changes before revisiting it`)
  if (dispatch && waits) for (const dep of e.dependsOn) if (!elementAccepted(ctx, d, dep)) problems.push(`${e.title}: client review of ${dep} is still needed`)
  return problems
}
export function discoveryScopeProblems(ctx, task, paths) {
  const d = loadDiscovery(ctx), e = d?.approved?.elements.find((e) => e.id === task.element)
  return e ? paths.filter((path) => !matchAny(e.scope, path)) : []
}
export function discoveryReady(ctx) {
  const d = loadDiscovery(ctx)
  return !d || Boolean(d.approved && d.approved.elements.some((e) => !pendingElement(ctx, d, e.id) && !elementAccepted(ctx, d, e.id) && !reviewPending(ctx, d, e) && e.dependsOn.every((dep) => elementAccepted(ctx, d, dep))))
}
export function discoveryComplete(ctx) {
  const d = loadDiscovery(ctx)
  return !d || Boolean(d.approved && d.draft?.revision === d.approved.revision && inputHash(d) === d.approved.inputHash && d.approved.elements.filter((e) => e.required).every((e) => elementAccepted(ctx, d, e.id)))
}

/** Client decisions bind the exact preview and every criterion; a model cannot produce this receipt. */
export function reviewApproval(r) { return sha256(JSON.stringify([r.presentation, r.elementRevision, r.dependencies, 'accepted'])) }

export function decideElement(ctx, id, presentation, { accept, feedback, criteria = [] }, who = {}) {
  const d = need(ctx), e = d.approved?.elements.find((e) => e.id === id), r = d.reviews[id]
  if (!e || !r || r.presentation !== presentation || !revisionCurrent(ctx, d, id, r.elementRevision) || pendingElement(ctx, d, id)) refuse('this preview or its specification is stale; present the current element first')
  if (!text(feedback)) refuse('record the client’s feedback or explicit acceptance')
  if (accept) {
    if (id === d.approved.finalReview && r.commit !== loadState(ctx).integration) refuse('the product changed after this final preview; present the current build')
    if (!r.technicalPassed) refuse('technical checks failed; client approval cannot turn them green')
    if (criteria.length !== e.criteria.length || new Set(criteria).size !== criteria.length || !e.criteria.every((_, i) => criteria.includes(i + 1))) refuse('the client must confirm every numbered review criterion')
    for (const a of r.artifacts) {
      const path = join(ctx.stateDir, a.stored)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== a.bytes || stat.size > 64 * 1024 * 1024 || sha256(readFileSync(path)) !== a.sha256) refuse('a preserved preview changed; present it again')
    }
    if (!e.dependsOn.every((dep) => elementAccepted(ctx, d, dep) && r.dependencies[dep] === d.reviews[dep].approval)) refuse('an upstream element changed; refresh this preview')
  }
  if (accept && r.decision === 'accepted' && r.feedback === feedback && elementAccepted(ctx, d, id)) return d
  r.decision = accept ? 'accepted' : 'changes-requested'; r.feedback = feedback
  r.acceptedBy = accept ? 'client' : null
  r.requiresClientReview = !accept && !projectAuthorized(ctx.config)
  r.approval = accept ? reviewApproval(r) : null
  d.history.push({ type: r.decision, id, presentation, feedback, at: ctx.clock.iso() })
  return save(ctx, d, 'reviewed', { id, decision: r.decision, presentation, ...who })
}

export function discoveryView(ctx) {
  const d = loadDiscovery(ctx)
  if (!d) return null
  const plan = d.draft ?? d.approved
  return { phase: !d.approved ? d.draft ? 'plan-review' : 'interview' : d.draft?.revision !== d.approved.revision || inputHash(d) !== d.approved.inputHash ? 'revision-review' : 'building',
    brief: d.brief, summary: plan?.summary ?? d.brief, revision: d.draft?.revision ?? null,
    questions: d.questions, requirements: plan?.requirements ?? [],
    elements: (plan?.elements ?? []).map((e) => {
      const r = d.reviews[e.id]
      const accepted = elementAccepted(ctx, d, e.id)
      const blockedBy = e.dependsOn.filter((dep) => !elementAccepted(ctx, d, dep))
      return { ...e, reviewBy: r?.requiresClientReview ? 'client' : e.reviewBy, state: accepted ? 'accepted' : pendingElement(ctx, d, e.id) ? 'specification-review' : blockedBy.length ? 'waiting-for-dependencies' : r?.decision === 'changes-requested' ? 'changes-requested' : revisionCurrent(ctx, d, e.id, r?.elementRevision) ? !previewIntact(ctx, r) || (e.id === d.approved.finalReview && r.commit !== loadState(ctx).integration) || !e.dependsOn.every((dep) => r.dependencies?.[dep] === d.reviews[dep]?.approval) ? 'preview-changed' : r.technicalPassed ? 'client-review' : 'technical-failed' : 'ready-to-build',
        blockedBy, presentation: r?.presentation ?? null, technicalPassed: r?.technicalPassed ?? null, acceptedBy: r?.acceptedBy ?? null, checkCount: r?.checks?.length ?? 0, feedback: r?.feedback ?? null,
        artifacts: (r?.artifacts ?? []).map((a) => ({ ...a, path: join(ctx.stateDir, a.stored) })) }
    }) }
}

/** Explicit links to the approved plan. A linked task can support a requirement without completing it. */
export function requirementTrace(plan, tasks) {
  if (!plan) return null
  const required = new Map(plan.requirements.filter((r) => r.disposition === 'required').map((r) => [r.id, { id: r.id, finished: [], open: [] }]))
  // Imported briefs can also label individual acceptance statements. Resolve only an exact,
  // unambiguous label. A requirement ID always takes precedence over an identically named label.
  const ids = new Set(plan.requirements.map((r) => r.id))
  const parents = new Map()
  for (const requirement of plan.requirements) {
    for (const statement of requirement.acceptance ?? []) {
      const label = /^([A-Za-z0-9_-]{1,64}):\s/.exec(statement)?.[1]
      if (!label || ids.has(label)) continue
      if (parents.has(label) && parents.get(label) !== requirement.id) parents.set(label, null)
      else parents.set(label, requirement.id)
    }
  }
  const elements = new Map(plan.elements.map((e) => [e.id, e]))
  const unlinked = []
  for (const task of tasks) {
    if (['superseded', 'rejected'].includes(task.status)) continue
    const element = elements.get(task.element)
    const refs = (task.requirements ?? []).map((id) => ids.has(id) ? id : parents.get(id)).filter((id) => element?.requirements.includes(id))
    if (!refs.length) unlinked.push(task.id)
    for (const id of new Set(refs)) {
      const row = required.get(id)
      if (row) row[['accepted', 'merged', 'satisfied'].includes(task.status) ? 'finished' : 'open'].push(task.id)
    }
  }
  return { revision: plan.revision, requirements: [...required.values()], unlinked }
}

export function discoveryText(ctx) {
  const v = discoveryView(ctx)
  if (!v) return 'No product discovery yet. Use ratchet discovery start --file BRIEF.md.'
  const lines = [`Product planning: ${v.phase}`, 'Original client brief:', v.brief, 'Proposed product:', v.summary, ...(v.revision ? [`Draft revision: ${v.revision}`] : [])]
  for (const q of v.questions) lines.push(`\n${q.id}${q.required ? ' (required)' : ''}: ${q.prompt}`, q.answer === null ? 'Awaiting client answer.' : `Client: ${q.answer}`)
  for (const r of v.requirements) lines.push(`\nRequirement ${r.id} (${r.disposition}): ${r.source}`, ...r.acceptance.map((a) => `- ${a}`))
  for (const e of v.elements) lines.push(`\n${e.id}: ${e.title} [${e.state}]`, `Outcome: ${e.outcome}`, `Review decision: ${e.reviewBy === 'checks' ? 'delegated to declared technical checks' : 'client'}`, `Isolated review: ${e.isolation}`, `Constraints: ${e.constraints?.join(', ') || 'none beyond the project brief'}`, `Depends on: ${e.dependsOn.join(', ') || 'nothing'}`,
    ...e.criteria.map((c, i) => `${i + 1}. ${c}`), 'How the client can check:', ...e.reviewSteps.map((s) => `- ${s}`),
    ...(e.presentation ? [`Preview: ${e.presentation}`, `Technical checks: ${e.checkCount === 0 ? 'client judgment only; none specified' : e.technicalPassed ? 'passed' : 'not passed'}`] : []),
    ...e.artifacts.map((a) => `- ${a.label}: ${a.path}${a.url ? ` (${a.url})` : ''}`), ...(e.feedback ? [`Client feedback: ${e.feedback}`] : []))
  return lines.join('\n')
}
export function discoveryBrief(ctx) {
  const d = loadDiscovery(ctx)
  if (!d) return ''
  if (!d.approved) return '\n\nProduct discovery is awaiting client specification approval. No implementation work is authorized yet.\n'
  const view = discoveryView(ctx)
  const active = {
    revision: d.approved.revision,
    summary: d.approved.summary,
    finalReview: d.approved.finalReview,
    requirements: d.approved.requirements,
    elements: d.approved.elements.map((e) => ({ ...e, clientFeedback: d.reviews[e.id]?.acceptedBy === 'checks' ? null : d.reviews[e.id]?.feedback ?? null, feedbackPreview: d.reviews[e.id]?.presentation ?? null, reviewState: view.elements.find((v) => v.id === e.id)?.state ?? 'specification-review' })),
  }
  return '\n\n## Client-approved product elements\n' + JSON.stringify(active, null, 2)
    + '\nTasks must name element:"ID". In requirements:["ID"], use the exact parent IDs in the element’s requirements list. Name individual acceptance criteria in the task acceptance statements. Their acceptance states what that implementation slice independently proves; do not claim pending client approval. The element’s full client checklist remains authoritative and cannot be weakened. Work only on approved, unlocked elements. Pending draft changes are not implementation instructions. Follow scoped client feedback to refine the current element; if it conflicts with the approved specification, request a scoped revision instead of silently changing requirements. A plan approval is not artifact acceptance. Never invent client answers or claim a human approved a preview. Under project authorization, the supervisor accepts previews through declared checks.\n'
}

/**
 * The part of the approved product plan one task needs (QUALITY.md Q7): the element the task belongs to,
 * the requirements that element names and every excluded requirement, each exactly as approved, with the
 * same rules as `discoveryBrief`. The other elements are named by id and title only.
 * @param {object} ctx
 * @param {{ element?: string }} task
 * @returns {string} empty when the project has no discovery; `discoveryBrief` when the task names no
 *   approved element
 */
export function discoveryBriefFor(ctx, task) {
  const d = loadDiscovery(ctx)
  if (!d) return ''
  const own = d.approved?.elements.find((e) => e.id === task.element)
  if (!d.approved || own === undefined) return discoveryBrief(ctx)
  const view = discoveryView(ctx)
  const cited = new Set(own.requirements ?? [])
  const active = {
    revision: d.approved.revision,
    summary: d.approved.summary,
    requirements: d.approved.requirements.filter((r) => cited.has(r.id) || r.disposition === 'excluded'),
    element: { ...own, clientFeedback: d.reviews[own.id]?.acceptedBy === 'checks' ? null : d.reviews[own.id]?.feedback ?? null, feedbackPreview: d.reviews[own.id]?.presentation ?? null, reviewState: view.elements.find((v) => v.id === own.id)?.state ?? 'specification-review' },
    otherElements: d.approved.elements.filter((e) => e.id !== own.id).map((e) => `${e.id}: ${e.title}`),
  }
  return '\n\n## The client-approved element this task belongs to\n' + JSON.stringify(active, null, 2)
    + '\nWork only on this element. Name individual acceptance criteria in the task acceptance statements; the element’s full client checklist remains authoritative and cannot be weakened. Follow scoped client feedback to refine the element; if it conflicts with the approved specification, request a scoped revision instead of silently changing requirements. Never invent client answers or claim a human approved a preview. Under project authorization, the supervisor accepts previews through declared checks.\n'
}

/** Read-only preview lookup. No request path is ever interpreted as a filesystem path. */
export function discoveryArtifact(ctx, presentation, digest) {
  if (!/^[a-f0-9]{64}$/.test(presentation) || !/^[a-f0-9]{64}$/.test(digest)) return null
  const d = loadDiscovery(ctx)
  const review = Object.values(d?.reviews ?? {}).find((r) => r.presentation === presentation)
  const artifact = review?.artifacts.find((a) => a.sha256 === digest)
  if (!artifact || !/^discovery-artifacts\/[a-f0-9-]+\/[a-f0-9]{64}\.[a-zA-Z0-9]+$/.test(artifact.stored)) return null
  try {
    let path = ctx.stateDir
    for (const part of artifact.stored.split('/')) {
      path = join(path, part)
      if (lstatSync(path).isSymbolicLink()) return null
    }
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size !== artifact.bytes || stat.size > 64 * 1024 * 1024) return null
    const body = readFileSync(path)
    if (sha256(body) !== digest) return null
    const extension = artifact.stored.split('.').at(-1).toLowerCase()
    const type = ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', pdf: 'application/pdf' })[extension] ?? 'application/octet-stream'
    return { body, type, filename: 'review-' + digest.slice(0, 12) + '.' + extension }
  } catch { return null }
}

/** Checks the preserved version, never whatever a mutable preview URL currently serves. */
const artifactCache = new Map()
export function previewIntact(ctx, r) {
  try {
    return r.artifacts.length > 0 && r.artifacts.every((a) => {
      const path = join(ctx.stateDir, a.stored), stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== a.bytes || stat.size > 64 * 1024 * 1024) return false
      const identity = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, a.sha256].join(':')
      if (artifactCache.get(path) === identity) return true
      if (sha256(readFileSync(path)) !== a.sha256) return false
      if (artifactCache.size >= 1000) artifactCache.clear()
      artifactCache.set(path, identity)
      return true
    })
  } catch { return false }
}

/** Hand a worker real approved reference artifacts without exposing supervisor state paths. */
export function stageElementReferences(ctx, task, outDir) {
  const d = loadDiscovery(ctx), element = d?.approved?.elements.find((e) => e.id === task.element)
  if (!element) return []
  const visited = new Set(), files = []
  const stage = (id) => {
    if (visited.has(id)) return
    visited.add(id)
    const e = d.approved.elements.find((e) => e.id === id), review = d.reviews[id]
    if (!elementAccepted(ctx, d, id)) refuse('approved reference is unavailable or stale: ' + id)
    for (const a of review.artifacts) {
      const name = a.stored.split('/').at(-1), dir = join(outDir, 'approved-elements', id)
      mkdirSync(dir, { recursive: true })
      copyFileSync(join(ctx.stateDir, a.stored), join(dir, name))
      if (lstatSync(join(dir, name)).size !== a.bytes || sha256(readFileSync(join(dir, name))) !== a.sha256) refuse('approved reference changed while being staged')
      files.push({ element: id, status: 'accepted-dependency', label: a.label, path: join(dir, name), sha256: a.sha256, approval: review.approval })
    }
    e.dependsOn.forEach(stage)
  }
  element.dependsOn.forEach(stage)
  const previous = d.reviews[element.id]
  if (previous?.decision === 'changes-requested' && previewIntact(ctx, previous)) {
    const dir = join(outDir, 'previous-review', element.id)
    mkdirSync(dir, { recursive: true })
    for (const a of previous.artifacts) {
      const path = join(dir, a.stored.split('/').at(-1))
      copyFileSync(join(ctx.stateDir, a.stored), path)
      if (lstatSync(path).size !== a.bytes || sha256(readFileSync(path)) !== a.sha256) refuse('previous review changed while being staged')
      files.push({ element: element.id, status: 'changes-requested', label: a.label, path, sha256: a.sha256, feedback: previous.feedback, presentation: previous.presentation })
    }
  }
  return files
}
