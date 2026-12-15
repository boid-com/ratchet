/** Proposal and preview production under the recorded project authorization policy. */
import { projectAuthorized } from './authorization.mjs'
import { join, resolve, basename, extname } from 'node:path'
import { copyFileSync, mkdirSync, lstatSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { runFreshRole } from './verifier.mjs'
import { runSetup } from './gate.mjs'
import { runStep, stepReceipt } from './regression.mjs'
import { loadState, updateState } from './state.mjs'
import { sha256, removeRecursive, readFileLimited } from './fsx.mjs'
import { artifactDigest } from './evidence.mjs'
import { assertSealed } from './escalations.mjs'
import { RatchetError } from './errors.mjs'
import { loadDiscovery, proposeDiscovery, discoveryFile, elementRevision, elementAccepted, pendingElement, discoveryText, reviewPending, reviewApproval } from './discovery.mjs'

const refuse = (message) => { throw new RatchetError('E_PRECONDITION_DISCOVERY', message) }

export async function draftDiscovery(ctx, { signal = null } = {}) {
  const d = loadDiscovery(ctx)
  if (!d) refuse('start discovery first')
  const runner = ctx.config.roles.manager ?? ctx.config.roles.planner
  if (!runner || !ctx.config.runners[runner].frontier) refuse('configure a frontier manager or planner for product discovery')
  const delegated = projectAuthorized(ctx.config)
  const state = loadState(ctx)
  let feedback = '', previous = '', result
  for (let attempt = 0; attempt < ctx.config.limits.roleRetries; attempt++) {
    const id = randomUUID()
    result = await runFreshRole(ctx, {
      role: 'planner', runner, commit: state.integration, output: 'discovery', purpose: 'discovery', signal,
      recordFile: (name) => join(ctx.stateDir, 'discovery-runs', id, name),
      prompt: ({ io }) => [
        delegated ? 'You are conducting autonomous product discovery under the project initiation authorization.' : 'You are conducting interactive product discovery, not scheduling coding tasks.', discoveryText(ctx),
        ...(feedback ? ['Correct the previous proposal without changing any client answer. Validation feedback:', feedback, 'Previous proposal:', previous] : []),
        'Original brief:', d.brief,
        delegated ? 'Return a complete draft from the original brief. Record reasonable assumptions in the summary; preserve scope and exclusions; never invent client answers or wait for permission.' : 'Gather concrete details about users, outcomes, non-goals, constraints, references, priorities, quality and client review. Ask only unresolved consequential questions; do not re-ask answered questions or invent client answers. Return a null draft when essential answers are missing.',
        'Break the product into isolated, client-reviewable elements with dependencies. For a game this could be character design, then animations, then a controllable actor in a small test scene. Use the actual project domain, not this example by default. Include an early integration slice and a final whole-product check. finalReview names the required final element, which must depend transitively on all other required elements. Do not decompose solely into code-file chores.',
        delegated ? 'Each element needs a tangible outcome, isolation, numbered acceptance criteria, and nonempty registered checks. Requirements quote the brief or actual client answers exactly; exclusions remain constraints. The supervisor validates and approves the plan under project authorization.' : 'Each element needs a tangible outcome, an isolation strategy, numbered acceptance criteria and steps the client can perform themselves. Requirements quote the brief/client answers exactly. Preserve explicit exclusions as constraints, never as features. An element must reference a positive requirement; use constraints:["excluded-requirement-id"] for excluded scope. Surface assumptions as questions. No model may approve a plan or preview or start implementation in this phase.',
        'Write ' + join(io.outDir, 'discovery.json') + ' or return one fenced JSON object using this shape:',
        JSON.stringify({ questions: delegated ? [] : [{ id: 'stable-id', prompt: 'specific question', required: true }], draft: {
          summary: 'product and priorities', finalReview: 'E1', requirements: [{ id: 'R1', source: 'exact client quotation', disposition: 'required', acceptance: ['observable or client-judgable behavior'] }],
          elements: [{ id: 'E1', title: 'client-facing name', outcome: 'tangible result', isolation: 'how to review independently', requirements: ['R1'], dependsOn: [], scope: ['src/**'], reviewBy: delegated ? 'checks' : 'client', criteria: ['criterion client can judge'], reviewSteps: ['open this preview and try this'], checks: delegated ? Object.keys(ctx.config.checks).slice(0, 1) : [], required: true }],
        } }),
        delegated ? 'Declare preview:{check,manifest} with a registered producer and relative JSON manifest when available. The manager prepares previews; the supervisor accepts them only after declared checks pass.' : 'An optional preview:{check,manifest} declares a registered producer check and a relative JSON artifact-manifest path. The manager may use it to prepare a review automatically, but cannot accept it. Do not invent a producer that is not registered.',
        delegated ? 'Use reviewBy: checks. Include declared checks for every criterion, including subjective quality evaluated by a configured reviewer check. Missing verification is a technical setup issue to repair, never permission to claim completion.' : 'reviewBy defaults to client. Use checks only for objective criteria where the client explicitly delegates acceptance and registered checks are nonempty. Keep subjective design decisions with the client unless they explicitly choose otherwise in the plan.',
        delegated ? 'Disposition is required, optional or excluded. Available check IDs: ' + JSON.stringify(Object.keys(ctx.config.checks)) : 'disposition is required, optional or excluded. Empty checks are valid for a client-reviewed concept. Technical integration elements should use suitable registered checks, or ask about missing verification. Available check IDs: ' + JSON.stringify(Object.keys(ctx.config.checks)),
      ].join('\n\n'),
    })
    if (signal?.aborted || result.blocked) return result
    if (result.state === 'ok') {
      try { proposeDiscovery(ctx, result.value.draft, result.value.questions); return result }
      catch (error) {
        if (error.code !== 'E_PRECONDITION_DISCOVERY') throw error
        feedback = error.message
        previous = JSON.stringify(result.value).slice(0, 24000)
      }
    } else feedback = result.detail
  }
  return { ...result, state: 'undetermined', detail: feedback || 'No valid product proposal was returned.' }
}

export async function presentElement(ctx, id, manifest, { signal = null, artifactRoot = null, producer = null } = {}) {
  const d = loadDiscovery(ctx), e = d?.approved?.elements.find((e) => e.id === id)
  if (!e || pendingElement(ctx, d, id)) refuse('approve the current element specification first')
  if (!e.dependsOn.every((dep) => elementAccepted(ctx, d, dep))) refuse('upstream client reviews are still pending')
  const state = loadState(ctx)
  if (manifest?.commit !== state.integration) refuse('preview must name the exact current integration commit')
  if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.length || manifest.artifacts.length > 20) refuse('present 1–20 tangible artifacts, not a done claim')
  const presentationId = randomUUID(), artifacts = []
  let recorded = false
  try {
    let total = 0
    for (const a of manifest.artifacts) {
      if (!a || typeof a.label !== 'string' || !a.label.trim() || a.label.length > 300 || typeof a.path !== 'string') refuse('each artifact needs a path and label')
      if (!['image', 'video', 'audio', 'document', 'build', 'interactive'].includes(a.kind)) refuse('invalid artifact kind')
      if (a.url !== undefined) {
        let url
        try { url = new URL(a.url) } catch { refuse('invalid preview URL') }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) refuse('preview links must be http(s), without credentials')
      }
      const absolute = resolve(artifactRoot ?? ctx.repo, a.path), root = resolve(absolute, '..')
      const digest = artifactRoot ? artifactDigest(artifactRoot, a.path) : artifactDigest(root, basename(absolute))
      total += digest.bytes
      if (total > 64 * 1024 * 1024) refuse('preview bundle exceeds 64 MiB')
      const suffix = /^\.[a-zA-Z0-9]+$/.test(extname(absolute)) ? extname(absolute) : '.bin'
      const stored = join('discovery-artifacts', presentationId, digest.sha256 + suffix)
      mkdirSync(join(ctx.stateDir, 'discovery-artifacts', presentationId), { recursive: true })
      copyFileSync(absolute, join(ctx.stateDir, stored))
      const preserved = artifactDigest(join(ctx.stateDir, 'discovery-artifacts', presentationId), digest.sha256 + suffix)
      if (preserved.sha256 !== digest.sha256) refuse('artifact changed while it was preserved')
      artifacts.push({ label: a.label, kind: a.kind, stored, sha256: digest.sha256, bytes: digest.bytes, ...(a.url ? { url: a.url } : {}) })
    }
    for (const cmd of e.checks) if (!Object.hasOwn(ctx.config.checks, cmd)) refuse('register structured check ' + cmd + ' before technical acceptance')
    const checks = producer && e.checks.includes(producer.cmd) ? [producer] : []
    if (e.checks.length) await ctx.git.withScratch({ commit: state.integration, dir: ctx.paths.scratch({ purpose: 'element-review' }) }, async (cwd) => {
      const setup = await runSetup(ctx, { cwd, signal })
      if (!['pass', 'skipped'].includes(setup.state)) { checks.push({ cmd: 'setup', ...stepReceipt(setup) }); return }
      for (const cmd of e.checks.filter((cmd) => !checks.some((r) => r.cmd === cmd))) checks.push({ cmd, ...stepReceipt(await runStep(ctx, { cmd, cwd, timeoutSec: ctx.config.goal.timeoutSec, signal, outputFile: join(ctx.stateDir, 'discovery-artifacts', presentationId, sha256(cmd) + '.out') })) })
    })
    if (signal?.aborted) refuse('presentation interrupted; no client approval recorded')
    assertSealed(ctx, 'client preview checks ran')
    const dependencies = Object.fromEntries(e.dependsOn.map((dep) => [dep, d.reviews[dep].approval]))
    const r = { ...(producer ? { producer } : {}), elementRevision: elementRevision(ctx, d, id), commit: state.integration, dependencies, artifacts, checks,
      requiresClientReview: d.reviews[id]?.requiresClientReview === true, technicalPassed: checks.length === e.checks.length && checks.every((c) => c.state === 'pass'), decision: 'pending', feedback: null, approval: null, at: ctx.clock.iso() }
    r.presentation = sha256(JSON.stringify(r))
    if ((e.reviewBy === 'checks' || projectAuthorized(ctx.config)) && e.checks.length > 0 && r.technicalPassed && (!r.requiresClientReview || projectAuthorized(ctx.config))) {
      r.decision = 'accepted'; r.acceptedBy = 'checks'
      r.requiresClientReview = false
      r.feedback = projectAuthorized(ctx.config) ? 'Accepted by the declared technical checks under project authorization.' : 'Accepted by the declared technical checks under the client-approved plan.'
      r.approval = reviewApproval(r)
    }
    d.reviews[id] = r
    d.history.push({ type: 'presented', id, presentation: r.presentation, record: structuredClone(r), at: ctx.clock.iso() })
    ctx.integrity.writeJson(discoveryFile(ctx), d)
    recorded = true
    ctx.journal.append('discovery.presented', { id, presentation: r.presentation, technicalPassed: r.technicalPassed })
    updateState(ctx, (s) => { s.goalMet = null; s.goalCheckedCommit = null })
    return r
  } finally {
    if (!recorded) removeRecursive(join(ctx.stateDir, 'discovery-artifacts', presentationId))
  }
}

/** Prepare a client checkpoint automatically, using only the producer declared in the approved plan. */
export async function prepareElementReview(ctx, id, { state = loadState(ctx), signal = null } = {}) {
  const d = loadDiscovery(ctx), e = d?.approved?.elements.find((e) => e.id === id)
  if (!e?.preview) return { prepared: false, reason: 'no preview producer declared for this element' }
  if (pendingElement(ctx, d, id) || !e.dependsOn.every((dep) => elementAccepted(ctx, d, dep))) return { prepared: false, reason: 'client specification or dependency review needed' }
  if (elementAccepted(ctx, d, id) || (reviewPending(ctx, d, e) && !projectAuthorized(ctx.config))) return { prepared: false, reason: 'this version is already accepted or waiting for client review' }
  if (!Object.hasOwn(ctx.config.checks, e.preview.check)) return { prepared: false, reason: 'preview producer is not registered' }
  return ctx.git.withScratch({ commit: state.integration, dir: ctx.paths.scratch({ purpose: 'element-preview' }) }, async (cwd) => {
    const setup = await runSetup(ctx, { cwd, signal })
    if (!['pass', 'skipped'].includes(setup.state)) return { prepared: false, reason: 'preview setup failed' }
    const result = await runStep(ctx, { cmd: e.preview.check, cwd, timeoutSec: ctx.config.goal.timeoutSec, signal })
    if (result.state !== 'pass' || signal?.aborted) return { prepared: false, reason: 'preview producer did not pass', detail: result.detail?.slice(0, 2000), result: stepReceipt(result) }
    assertSealed(ctx, 'the client preview producer ran')
    // Check every component before reading a candidate-owned manifest.
    let path = cwd
    for (const part of e.preview.manifest.split('/')) {
      path = join(path, part)
      if (lstatSync(path).isSymbolicLink()) refuse('preview manifest must not follow a symbolic link')
    }
    const file = readFileLimited(path, 65536)
    if (file.truncated) refuse('preview manifest exceeds 64 KiB')
    const manifest = JSON.parse(file.data.toString('utf8'))
    if (manifest.commit && manifest.commit !== state.integration) refuse('preview producer returned a stale commit')
    const review = await presentElement(ctx, id, { ...manifest, commit: state.integration }, { signal, artifactRoot: cwd, producer: { cmd: e.preview.check, ...stepReceipt(result) } })
    return { prepared: true, reason: 'concrete preview prepared for the client', presentation: review.presentation, technicalPassed: review.technicalPassed }
  })
}
