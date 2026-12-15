/**
 * Ratchet's discovery view (`discovery.mjs` discoveryView, pendingElement, elementAccepted, elementRevision,
 * inputHash), ported so the server knows what Ratchet itself says needs the client (`progress.mjs`
 * clientDecisions, RULINGS 14): a plan to review, a preview to look at. RULINGS 12 would have us import the
 * vendored functions, but every import chain of `discovery.mjs` reaches `lock.mjs`, which reads `/proc` when it
 * loads; so they are mirrored here and checked against the revisions Ratchet stored in real tasks.
 *
 * The hashes are over the records exactly as written (key order included), so this works on the raw
 * `discovery.json` and `config.json`, never on the lenient parses the rest of the server uses.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { DiscoveryPhase, DiscoveryPlan, ElementState } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../../module.ts'
import { decodeJson } from './records.ts'

type Raw = Record<string, unknown>

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const isObject = (value: unknown): value is Raw => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const objects = (value: unknown): Raw[] => list(value).filter(isObject)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const texts = (value: unknown): string[] => list(value).filter((item): item is string => typeof item === 'string')

type KnownElementState = DiscoveryPlan['elements'][number]['state']

export interface DiscoveryElementView {
  id: string
  title: string
  state: ElementState
  blockedBy: string[]
  /** The preserved presentation the client reviews (`reviews[id].presentation`), when there is one. */
  presentation: string | null
  /** The integration commit the presentation was made on (`reviews[id].commit`), when there is one. */
  commit: string | null
  /** How many numbered review criteria the element has. */
  criteria: number
  /** The review criteria and how the client can check them, as the plan writes them. */
  reviewCriteria: string[]
  reviewSteps: string[]
}

/** What Ratchet's dispatch checks of an element of the approved plan (`discoveryTaskProblems`). */
export interface ElementGate {
  title: string
  /** `elementRevision` under the approved plan. */
  revision: string | null
  /** `legacyElementRevision` under the approved plan: a task stamped before FLOW.md F25.4 still matches it. */
  legacyRevision?: string | null
  pending: boolean
  accepted: boolean
  /** A preserved preview waits for the client (`reviewPending`). */
  reviewPending: boolean
  dependsOn: string[]
}

export interface DiscoveryView {
  phase: DiscoveryPhase
  /** The approved plan's elements by id, for the run order; null while no plan is approved. */
  gates: ReadonlyMap<string, ElementGate> | null
  /** The draft plan's revision (Ratchet shows only the draft's), or null. */
  revision: string | null
  elements: DiscoveryElementView[]
}

export interface DiscoveryInputs {
  /** `discovery.json` as written. */
  discovery: unknown
  /** `config.json` as written. */
  config: unknown
  /** `goal.lock.json`'s hash (`goal.mjs` goalStatus().sha256), null without a valid lock. */
  goalHash: string | null
  /** `state.json`'s integration commit. */
  integration: string | null
  /** Whether a review's preserved preview is intact (`previewIntact`), by element id. */
  intact: ReadonlyMap<string, boolean>
}

/** `loadDiscovery`'s check: a record Ratchet would refuse gives no view. */
function validDiscovery(value: unknown): value is Raw {
  return (
    isObject(value) &&
    value.version === 1 &&
    typeof value.brief === 'string' &&
    value.brief.trim() !== '' &&
    value.brief.length <= 65536 &&
    Array.isArray(value.questions) &&
    Array.isArray(value.history)
  )
}

/** `inputHash(d)`: the brief and every question with its answer. */
export function inputHash(d: Raw): string {
  return sha256(JSON.stringify([d.brief, objects(d.questions).map((q) => [q.id, q.prompt, q.required, q.answer])]))
}

/**
 * The configuration as `elementRevision` reads it: `checks` as written, `project.setup` merged onto its defaults.
 * Of the setup only its command is part of an element's revision (FLOW.md F25.4); releases before that hashed the
 * whole setup, its time limit too, and a revision stamped then still counts (`legacyElementRevision`).
 */
function configFacts(config: unknown): { checks: Raw; setup: unknown; setupCmd: unknown } {
  const raw = isObject(config) ? config : {}
  const project = isObject(raw.project) ? raw.project : {}
  const defaults = { cmd: '', timeoutSec: 600 }
  // `config.mjs` merge(): the defaults' keys first, the user's values over them, the user's other keys after.
  const setup =
    project.setup === undefined ? defaults : isObject(project.setup) ? { ...defaults, ...project.setup } : project.setup
  return { checks: isObject(raw.checks) ? raw.checks : {}, setup, setupCmd: isObject(setup) ? setup.cmd : setup }
}

class Discovery {
  readonly #d: Raw
  readonly #approved: Raw | null
  readonly #reviews: Raw
  readonly #config: { checks: Raw; setup: unknown; setupCmd: unknown }
  readonly #inputs: DiscoveryInputs
  readonly #inputHash: string

  constructor(d: Raw, inputs: DiscoveryInputs) {
    this.#d = d
    this.#approved = isObject(d.approved) ? d.approved : null
    this.#reviews = isObject(d.reviews) ? d.reviews : {}
    this.#config = configFacts(inputs.config)
    this.#inputs = inputs
    this.#inputHash = inputHash(d)
  }

  review(id: string): Raw | undefined {
    const review = this.#reviews[id]
    return isObject(review) ? review : undefined
  }

  /** `elementRevision`: this element and its specification dependencies, under `plan` (default the approved one). */
  revision(id: string, plan: Raw | null = this.#approved): string | null {
    return this.#revisionOf(id, plan, this.#config.setupCmd)
  }

  /** `legacyElementRevision`: the revision as releases before FLOW.md F25.4 stamped it, the whole setup hashed. */
  legacyRevision(id: string, plan: Raw | null = this.#approved): string | null {
    return this.#revisionOf(id, plan, this.#config.setup)
  }

  /** `revisionCurrent`: whether a revision stamped on a task or a review is its element's current one, in either form. */
  current(id: string, stored: unknown): boolean {
    return typeof stored === 'string' && (stored === this.revision(id) || stored === this.legacyRevision(id))
  }

  #revisionOf(
    id: string,
    plan: Raw | null,
    setup: unknown,
    seen = new Set<string>(),
    memo = new Map<string, string | null>(),
  ): string | null {
    const known = memo.get(id)
    if (known !== undefined) return known
    const e = objects(plan?.elements).find((element) => element.id === id)
    if (plan === null || e === undefined || seen.has(id)) return null
    const next = new Set([...seen, id])
    const requirements = list(e.requirements)
    const constraints = list(e.constraints)
    const preview = isObject(e.preview) ? [e.preview.check] : e.preview ? [undefined] : []
    const revision = sha256(
      JSON.stringify([
        plan.inputHash,
        plan.summary,
        e,
        objects(plan.requirements).filter((r) => requirements.includes(r.id) || constraints.includes(r.id)),
        list(e.dependsOn).map((dep) => this.#revisionOf(String(dep), plan, setup, next, memo)),
        [...new Set([...list(e.checks), ...preview])].map((cmd) => [cmd, this.#config.checks[String(cmd)] ?? null]),
        setup,
      ]),
    )
    memo.set(id, revision)
    return revision
  }

  /** `pendingElement`: the specification changed and the client has not approved it yet. */
  pending(id: string): boolean {
    const approved = this.#approved
    if (approved === null || this.#inputHash !== approved.inputHash) return true
    if (this.#inputs.goalHash !== approved.goalHash) return true
    const draft = isObject(this.#d.draft) ? this.#d.draft : null
    return draft?.revision !== approved.revision && this.revision(id, draft) !== this.revision(id)
  }

  /** `elementAccepted`. */
  accepted(id: string, seen = new Set<string>(), memo = new Map<string, boolean>()): boolean {
    const known = memo.get(id)
    if (known !== undefined) return known
    if (seen.has(id) || this.pending(id)) return false
    const approved = this.#approved
    const e = objects(approved?.elements).find((element) => element.id === id)
    const r = this.review(id)
    if (id === approved?.finalReview && r?.commit !== this.#inputs.integration) return false
    if (e === undefined || r?.decision !== 'accepted' || !this.current(id, r.elementRevision) || !this.intact(id)) {
      return false
    }
    const next = new Set([...seen, id])
    const dependencies = isObject(r.dependencies) ? r.dependencies : {}
    const accepted = list(e.dependsOn).every(
      (dep) =>
        this.accepted(String(dep), next, memo) && dependencies[String(dep)] === this.review(String(dep))?.approval,
    )
    memo.set(id, accepted)
    return accepted
  }

  intact(id: string): boolean {
    return this.#inputs.intact.get(id) ?? false
  }

  get #draft(): Raw | null {
    return isObject(this.#d.draft) ? this.#d.draft : null
  }

  /** The plan Ratchet shows: the draft while there is one, else the approved plan. */
  get #plan(): Raw | null {
    return this.#draft ?? this.#approved
  }

  #phase(): DiscoveryPhase {
    const approved = this.#approved
    const draft = this.#draft
    if (approved === null) return draft !== null ? 'plan-review' : 'interview'
    return draft?.revision !== approved.revision || this.#inputHash !== approved.inputHash
      ? 'revision-review'
      : 'building'
  }

  /** An element's review state and the dependencies it waits for, as `discoveryView` gives them. */
  #elementState(e: Raw): { state: KnownElementState; blockedBy: string[] } {
    const id = String(e.id)
    const r = this.review(id)
    const dependsOn = list(e.dependsOn).map(String)
    const blockedBy = dependsOn.filter((dep) => !this.accepted(dep))
    const dependencies = isObject(r?.dependencies) ? r.dependencies : {}
    let state: KnownElementState
    if (this.accepted(id)) state = 'accepted'
    else if (this.pending(id)) state = 'specification-review'
    else if (blockedBy.length > 0) state = 'waiting-for-dependencies'
    else if (r?.decision === 'changes-requested') state = 'changes-requested'
    else if (r !== undefined && this.current(id, r.elementRevision)) {
      const changed =
        !this.intact(id) ||
        (id === this.#approved?.finalReview && r.commit !== this.#inputs.integration) ||
        !dependsOn.every((dep) => dependencies[dep] === this.review(dep)?.approval)
      state = changed ? 'preview-changed' : r.technicalPassed ? 'client-review' : 'technical-failed'
    } else state = 'ready-to-build'
    return { state, blockedBy }
  }

  #draftRevision(): string | null {
    const revision = this.#draft?.revision
    return typeof revision === 'string' ? revision : null
  }

  view(): DiscoveryView {
    const elements = objects(this.#plan?.elements).map((e): DiscoveryElementView => {
      const id = String(e.id)
      const review = this.review(id)
      return {
        id,
        title: typeof e.title === 'string' ? e.title : id,
        ...this.#elementState(e),
        presentation: typeof review?.presentation === 'string' ? review.presentation : null,
        commit: typeof review?.commit === 'string' ? review.commit : null,
        criteria: list(e.criteria).length,
        reviewCriteria: list(e.criteria).map(String),
        reviewSteps: texts(e.reviewSteps),
      }
    })
    return { phase: this.#phase(), revision: this.#draftRevision(), elements, gates: this.gates() }
  }

  /** `discoveryView` whole, as `discovery show` prints it: the plan the client reads before deciding. */
  plan(): DiscoveryPlan {
    const d = this.#d
    const plan = this.#plan
    return {
      phase: this.#phase(),
      brief: text(d.brief),
      summary: typeof plan?.summary === 'string' ? plan.summary : text(d.brief),
      revision: this.#draftRevision(),
      questions: objects(d.questions).map((q) => ({
        id: text(q.id),
        prompt: text(q.prompt),
        required: q.required === true,
        answer: typeof q.answer === 'string' ? q.answer : null,
      })),
      requirements: objects(plan?.requirements).map((r) => ({
        id: text(r.id),
        disposition: text(r.disposition),
        source: text(r.source),
        acceptance: texts(r.acceptance),
      })),
      elements: objects(plan?.elements).map((e) => {
        const id = String(e.id)
        const r = this.review(id)
        return {
          id,
          title: typeof e.title === 'string' ? e.title : id,
          ...this.#elementState(e),
          outcome: text(e.outcome),
          reviewBy: r?.requiresClientReview === true || e.reviewBy !== 'checks' ? 'client' : 'checks',
          isolation: text(e.isolation),
          constraints: texts(e.constraints),
          dependsOn: list(e.dependsOn).map(String),
          criteria: list(e.criteria).map(String),
          reviewSteps: texts(e.reviewSteps),
          presentation: typeof r?.presentation === 'string' ? r.presentation : null,
          technicalPassed: typeof r?.technicalPassed === 'boolean' ? r.technicalPassed : null,
          checkCount: list(r?.checks).length,
          feedback: typeof r?.feedback === 'string' ? r.feedback : null,
        }
      }),
    }
  }

  /** `reviewPending`: the element's preserved preview waits for the client's decision. */
  #reviewPending(e: Raw): boolean {
    const id = String(e.id)
    const r = this.review(id)
    if (r === undefined || r.decision !== 'pending') return false
    if (id === this.#approved?.finalReview && r.commit !== this.#inputs.integration) return false
    const dependencies = isObject(r.dependencies) ? r.dependencies : {}
    return (
      r.technicalPassed === true &&
      this.current(id, r.elementRevision) &&
      this.intact(id) &&
      list(e.dependsOn).every(
        (dep) => this.accepted(String(dep)) && dependencies[String(dep)] === this.review(String(dep))?.approval,
      )
    )
  }

  gates(): Map<string, ElementGate> | null {
    if (this.#approved === null) return null
    return new Map(
      objects(this.#approved.elements).map((e) => {
        const id = String(e.id)
        return [
          id,
          {
            title: typeof e.title === 'string' ? e.title : id,
            revision: this.revision(id),
            legacyRevision: this.legacyRevision(id),
            pending: this.pending(id),
            accepted: this.accepted(id),
            reviewPending: this.#reviewPending(e),
            dependsOn: list(e.dependsOn).map(String),
          },
        ]
      }),
    )
  }
}

/** Ratchet's discovery view, or null when there is no discovery record Ratchet would accept. */
export function discoveryViewOf(inputs: DiscoveryInputs): DiscoveryView | null {
  return validDiscovery(inputs.discovery) ? new Discovery(inputs.discovery, inputs).view() : null
}

/** `elementRevision` of one element under the approved plan (null when there is none): tests and tools. */
export function elementRevisionOf(inputs: DiscoveryInputs, id: string): string | null {
  return validDiscovery(inputs.discovery) ? new Discovery(inputs.discovery, inputs).revision(id) : null
}

/** `legacyElementRevision` of one element under the approved plan: the form releases before FLOW.md F25.4 stamped. */
export function legacyElementRevisionOf(inputs: DiscoveryInputs, id: string): string | null {
  return validDiscovery(inputs.discovery) ? new Discovery(inputs.discovery, inputs).legacyRevision(id) : null
}

const PREVIEW_LIMIT = 64 * 1024 * 1024

/**
 * `previewIntact`: every preserved artifact is a file of the recorded size and hash. Hashes are remembered
 * by file identity, so an unchanged artifact is read once. (Ratchet also refuses a symbolic link; the
 * read-only layer follows links inside the project's roots, so such a link counts as the file it names.)
 */
export async function previewIntact(
  files: ReadonlyFiles,
  stateDir: string,
  review: unknown,
  cache: Map<string, string>,
): Promise<boolean> {
  const artifacts = isObject(review) ? list(review.artifacts) : []
  if (artifacts.length === 0) return false
  try {
    for (const artifact of artifacts) {
      if (!isObject(artifact) || typeof artifact.stored !== 'string') return false
      const path = join(stateDir, artifact.stored)
      const stat = await files.stat(path)
      if (stat === null || !stat.isFile || stat.size !== artifact.bytes || stat.size > PREVIEW_LIMIT) return false
      const identity = [stat.ino, stat.size, stat.mtimeMs, artifact.sha256].join(':')
      if (cache.get(path) === identity) continue
      const bytes = await files.read(path)
      if (bytes === null || sha256(bytes) !== artifact.sha256) return false
      if (cache.size >= 1000) cache.clear()
      cache.set(path, identity)
    }
    return true
  } catch {
    return false
  }
}

/** The parsed JSON of a file as written, or null when it is absent or not JSON. */
export async function readRawJson(files: ReadonlyFiles, path: string): Promise<unknown> {
  const bytes = await files.read(path)
  if (bytes === null) return null
  const decoded = decodeJson(bytes)
  return decoded.ok ? decoded.value : null
}

/** Everything the view needs from disk, read now. */
/** What the discovery view is computed from, read from the state directory; null without a valid record. */
async function readDiscoveryInputs(
  files: ReadonlyFiles,
  stateDir: string,
  integration: string | null,
  cache: Map<string, string>,
): Promise<(DiscoveryInputs & { discovery: Raw }) | null> {
  const discovery = await readRawJson(files, join(stateDir, 'discovery.json'))
  if (!validDiscovery(discovery)) return null
  const [config, lock] = await Promise.all([
    readRawJson(files, join(stateDir, 'config.json')),
    readRawJson(files, join(stateDir, 'goal.lock.json')),
  ])
  const reviews = isObject(discovery.reviews) ? discovery.reviews : {}
  const intact = new Map<string, boolean>()
  for (const [id, review] of Object.entries(reviews)) {
    intact.set(id, await previewIntact(files, stateDir, review, cache))
  }
  return {
    discovery,
    config,
    goalHash: isObject(lock) && typeof lock.sha256 === 'string' ? lock.sha256 : null,
    integration,
    intact,
  }
}

export async function readDiscoveryView(
  files: ReadonlyFiles,
  stateDir: string,
  integration: string | null,
  cache: Map<string, string>,
): Promise<DiscoveryView | null> {
  const inputs = await readDiscoveryInputs(files, stateDir, integration, cache)
  return inputs === null ? null : discoveryViewOf(inputs)
}

/** The product plan as `discovery show` gives it, read now; null when there is no discovery Ratchet would accept. */
export async function readDiscoveryPlan(
  files: ReadonlyFiles,
  stateDir: string,
  integration: string | null,
  cache: Map<string, string>,
): Promise<DiscoveryPlan | null> {
  const inputs = await readDiscoveryInputs(files, stateDir, integration, cache)
  return inputs === null ? null : new Discovery(inputs.discovery, inputs).plan()
}
