/**
 * The owner's remarks (FLOW.md F9.3): one sentence about what he sees, recorded with what he was looking
 * at, and disposed of exactly once as a task, guidance to a running try, a ruling, or no action with a
 * reason. Nothing is silently dropped: `status` counts the remarks not yet disposed of.
 *
 * Remarks are sealed records in `feedback/` (with their images), written without the supervisor lock:
 * the sealed write is atomic under the manifest's own mutex, as a note is, so the owner never waits for a
 * cycle to say something.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { RatchetError } from './errors.mjs'
import { jsonText, listDir } from './fsx.mjs'
import { declaredJobs, readCurrent } from './jobs.mjs'
import { GUIDANCE_MAX_CHARS, loadTask } from './ledger.mjs'
import { FEEDBACK_ID } from './paths.mjs'
import { loadState } from './state.mjs'

/** What a remark can be about. */
export const FEEDBACK_ON = Object.freeze(['task', 'commit', 'preview', 'requirement'])
/** The four ways a remark ends. */
export const DISPOSITIONS = Object.freeze(['task', 'guidance', 'ruling', 'no-action'])
/** A remark reaches the planner, the manager and a try as guidance does, so it is held to the same length. */
export const MAX_FEEDBACK_CHARS = GUIDANCE_MAX_CHARS
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** Manager runs a remark may wait undisposed before it is raised to the owner. */
export const RAISE_AFTER_RUNS = 2

const usage = (message, details = {}) => new RatchetError('E_USAGE_FEEDBACK', message, details)

/** The image type of `bytes` from their first bytes: `png`, `jpeg`, `webp`, or null. */
export function imageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return null
}

/** `kind:ref` parsed, or a refusal. */
function parseOn(on) {
  const at = typeof on === 'string' ? on.indexOf(':') : -1
  const kind = at > 0 ? on.slice(0, at) : ''
  const ref = at > 0 ? on.slice(at + 1).trim() : ''
  if (!FEEDBACK_ON.includes(kind) || ref === '') throw usage(`--on must be task:<id>, commit:<sha>, preview:<job> or requirement:<id>; got ${JSON.stringify(on)}`, { on })
  return { kind, ref }
}

/**
 * Why a remark's text may not be stored: what `task tell`, `plan --guidance` and `manager --note` refuse
 * (it names the repository, the state directory or the held-out evidence; for a remark on a task, that
 * task's held-out files and reviewer checks too), since it reaches the manager, the planner and a try.
 */
async function remarkRefusals(ctx, { kind, ref }, text) {
  const { guidanceRefusals } = await import('./guidance.mjs')
  return guidanceRefusals(ctx, kind === 'task' ? loadTask(ctx, ref) : null, text)
}

/** The commit the owner was looking at. */
async function lookedAt(ctx, { kind, ref }) {
  if (kind === 'preview') {
    const job = declaredJobs(ctx.config)[ref]
    if (!job || job.kind !== 'preview') throw usage(`no preview job ${JSON.stringify(ref)} is declared`, { ref })
    return readCurrent(ctx, ref)?.commit ?? null
  }
  if (kind === 'task') {
    let task
    try {
      task = loadTask(ctx, ref)
    } catch {
      throw usage(`no task ${JSON.stringify(ref)}`, { ref })
    }
    return task.accepted?.commit ?? [...task.attempts].reverse().find((attempt) => attempt.commit)?.commit ?? null
  }
  if (kind === 'commit') {
    const id = /^[0-9a-f]{4,64}$/i.test(ref) ? await ctx.git.resolveCommit(ref) : null
    if (id === null) throw usage(`${ref} is not a commit of this repository`, { ref })
    return id
  }
  return loadState(ctx).integration
}

/** Every remark, oldest first. */
export function listFeedback(ctx) {
  return listDir(ctx.paths.feedbackDir())
    .filter((name) => /^F\d{4,9}\.json$/.test(name))
    .sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)))
    .map((name) => JSON.parse(readFileSync(ctx.paths.feedback(name.slice(0, -5)), 'utf8')))
}

/** One remark. */
export function loadFeedback(ctx, id) {
  if (typeof id !== 'string' || !FEEDBACK_ID.test(id)) throw usage(`not a remark id: ${JSON.stringify(id)}`, { id })
  try {
    return JSON.parse(readFileSync(ctx.paths.feedback(id), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') throw new RatchetError('E_NOT_FOUND_FEEDBACK', `no remark ${id}`, { id })
    throw error
  }
}

/** The remarks no disposition has ended yet, oldest first. */
export function undisposedFeedback(ctx) {
  return listFeedback(ctx).filter((remark) => remark.disposition === null)
}

/** For `status`: how many remarks there are and how many wait; null when there are none. */
export function feedbackSummary(ctx) {
  const all = listFeedback(ctx)
  if (all.length === 0) return null
  return { count: all.length, undisposed: all.filter((remark) => remark.disposition === null).map((remark) => remark.id) }
}

/**
 * Record a remark, sealed. Takes no supervisor lock.
 * @param {object} ctx
 * @param {{ on: string, text: string, image?: Buffer | null, by?: string, event?: object }} remark `event` adds
 *   the actor fields to `feedback.added`
 * @returns {Promise<object>} the record as written
 * @throws {RatchetError} `E_USAGE_FEEDBACK` for an empty or oversized text, an unknown target or a bad image
 */
export async function addFeedback(ctx, { on, text, image = null, by = 'human', event = {} }) {
  const body = String(text ?? '').trim()
  if (body === '') throw usage('a remark needs some text: ratchet feedback add --on <what> --text "<remark>"')
  if (body.length > MAX_FEEDBACK_CHARS) throw usage(`a remark is at most ${MAX_FEEDBACK_CHARS} characters (this one has ${body.length})`)
  const target = parseOn(on)
  let type = null
  if (image !== null) {
    if (image.length > MAX_IMAGE_BYTES) throw usage(`an image is at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)
    type = imageType(image)
    if (type === null) throw usage('the image must be a PNG, JPEG or WebP file')
  }
  const commit = await lookedAt(ctx, target)
  const refusals = await remarkRefusals(ctx, target, body)
  if (refusals.length > 0) throw usage(`the remark is refused: ${refusals.join('; ')}`, { refusals })
  const imageSha = image === null ? null : createHash('sha256').update(image).digest('hex')
  for (let tries = 0; tries < 20; tries++) {
    const highest = listDir(ctx.paths.feedbackDir()).map((name) => /^F(\d{4,9})\.json$/.exec(name)?.[1]).filter(Boolean).map(Number).reduce((a, b) => Math.max(a, b), 0)
    const id = `F${String(highest + 1 + tries).padStart(4, '0')}`
    const imageFile = image === null ? null : ctx.paths.feedbackImage(id, type)
    const stored = image === null ? null : { file: ctx.paths.stateRel(imageFile), type, bytes: image.length, sha256: imageSha }
    const record = { id, at: ctx.clock.iso(), by, on: target, text: body, commit, image: stored, disposition: null, managerRuns: 0, raised: null }
    // The id is claimed by its record first; only the add that holds it writes the id's image, so two
    // adds at once never write the same image file.
    let taken = false
    ctx.integrity.update(ctx.paths.feedback(id), (current) => {
      taken = current !== null
      return taken ? undefined : jsonText(record)
    })
    if (taken) continue
    if (image !== null) ctx.integrity.write(imageFile, image)
    ctx.journal.append('feedback.added', { ...event, id, on: `${target.kind}:${target.ref}`, commit, image: stored !== null })
    return record
  }
  throw new RatchetError('E_FEEDBACK_ID', 'no free remark id could be allocated', {})
}

/**
 * End a remark with its disposition, sealed and journaled. A remark is disposed of once.
 * @param {object} ctx
 * @param {string} id
 * @param {{ as: string, by: string, reason: string } & Record<string, unknown>} disposition the fields its kind records
 *   (`tasks`, `plan`; `taskId`, `attempt`; `ruling` or `note`)
 * @returns {object} the record as written
 * @throws {RatchetError} `E_USAGE_FEEDBACK` for a remark already disposed of or a disposition without its reason
 */
export function disposeFeedback(ctx, id, { as, by, reason, event = {}, ...fields }) {
  if (!DISPOSITIONS.includes(as)) throw usage(`--as must be one of ${DISPOSITIONS.join(', ')}`, { as })
  if (typeof reason !== 'string' || reason.trim() === '') throw usage('a disposition needs its reason', { id })
  loadFeedback(ctx, id)
  let written = null
  ctx.integrity.updateJson(ctx.paths.feedback(id), (remark) => {
    if (remark.disposition !== null) throw usage(`${id} was already disposed of as ${remark.disposition.as}`, { id })
    written = { ...remark, disposition: { as, by, at: ctx.clock.iso(), reason: reason.trim(), ...fields } }
    return written
  })
  ctx.journal.append('feedback.disposed', { ...event, id, as, by, reason: reason.trim(), ...fields })
  return written
}

/**
 * Count one more manager run for every remark still waiting; returns those that reach `RAISE_AFTER_RUNS`
 * now (to be raised to the owner once).
 */
export function countManagerRun(ctx) {
  const reached = []
  for (const remark of undisposedFeedback(ctx)) {
    ctx.integrity.updateJson(ctx.paths.feedback(remark.id), (current) => {
      if (current.disposition !== null) return undefined
      const runs = (current.managerRuns ?? 0) + 1
      if (runs >= RAISE_AFTER_RUNS && current.raised === null) {
        reached.push(current)
        return { ...current, managerRuns: runs, raised: ctx.clock.iso() }
      }
      return { ...current, managerRuns: runs }
    })
  }
  return reached
}

/**
 * The planner admitted tasks for a remark that the owner disposed of meanwhile (`feedback dispose` takes
 * no lock): its disposition stands, the tasks are recorded on it as `lateTasks`, and the owner is told,
 * so that no task made for a remark is ever unlinked from it.
 */
async function lateTasks(ctx, id, { tasks, plan }) {
  let remark = null
  ctx.integrity.updateJson(ctx.paths.feedback(id), (current) => {
    remark = { ...current, lateTasks: [...(current.lateTasks ?? []), { tasks, plan, at: ctx.clock.iso() }] }
    return remark
  })
  const { addNote } = await import('./notes.mjs')
  addNote(ctx, { from: 'ratchet', text: `The planner admitted ${tasks.join(', ')} for the owner's remark ${id}, which was disposed of as ${remark.disposition.as} while it planned. The tasks stand; reject them if they are not wanted (ratchet task reject <id>).` })
  return { applied: false, reason: `${id} was disposed of as ${remark.disposition.as} while the planner worked; its tasks ${tasks.join(', ')} are recorded on it`, feedback: id, tasks }
}

/**
 * Apply the manager's `dispose` action (or another role's): end the remark in one of the four ways.
 * @param {object} ctx a context holding the supervisor lock
 * @param {{ feedback: string, as: string, reason: string, approach?: string, taskId?: string | null, ruling?: string | null, about?: string | null }} action
 * @param {{ state: object, signal?: AbortSignal | null, by?: string }} options
 * @returns {Promise<{ applied: boolean, reason: string } & Record<string, unknown>>}
 */
export async function applyDisposal(ctx, action, { state, signal = null, by = 'manager' }) {
  let remark
  try {
    remark = loadFeedback(ctx, action.feedback)
  } catch {
    return { applied: false, reason: `no remark ${JSON.stringify(action.feedback)}` }
  }
  if (remark.disposition !== null) return { applied: false, reason: `${remark.id} was already disposed of as ${remark.disposition.as}` }
  if (!DISPOSITIONS.includes(action.as)) return { applied: false, reason: `"as" must be one of ${DISPOSITIONS.join(', ')}` }
  const said = `the owner's remark ${remark.id}${remark.commit ? ` (looking at ${remark.commit.slice(0, 12)})` : ''}: ${remark.text}`

  if (action.as === 'task') {
    if (!ctx.config.roles.planner) return { applied: false, reason: 'no planner is configured to turn the remark into work' }
    const [{ runPlan }, { withActivity }] = await Promise.all([import('./planner.mjs'), import('./activity.mjs')])
    const guidance = { observation: `From ${said}`, reason: action.reason, approach: action.approach ?? '' }
    const result = await withActivity(ctx, { kind: 'plan', runner: ctx.config.roles.planner, detail: `planning work for the owner's remark ${remark.id}` },
      () => runPlan(ctx, { state, signal, refill: true, guidance }))
    const tasks = (result.tasks ?? []).filter((entry) => entry.admitted).map((entry) => entry.taskId)
    if (tasks.length === 0) return { applied: false, reason: `the planner admitted no task for it: ${result.detail || result.result}` }
    try {
      disposeFeedback(ctx, remark.id, { as: 'task', by, reason: action.reason, tasks, plan: result.n ?? null })
    } catch (error) {
      if (loadFeedback(ctx, remark.id).disposition === null) throw error
      return lateTasks(ctx, remark.id, { tasks, plan: result.n ?? null })
    }
    return { applied: true, reason: action.reason, feedback: remark.id, tasks }
  }

  if (action.as === 'guidance') {
    const [{ addGuidance, loadTask: load }, { deliverLive, guidanceRefusals }, { sha256 }] = await Promise.all([import('./ledger.mjs'), import('./guidance.mjs'), import('./fsx.mjs')])
    let task
    try {
      task = load(ctx, action.taskId)
    } catch {
      return { applied: false, reason: 'guidance needs the id of the task it concerns' }
    }
    const text = action.approach?.trim() || remark.text
    const refusals = guidanceRefusals(ctx, task, text)
    if (refusals.length > 0) return { applied: false, reason: `the guidance is refused: ${refusals.join('; ')}` }
    const { task: told, entry } = addGuidance(ctx, task.id, { text, by })
    const live = deliverLive(ctx, told, entry)
    ctx.journal.append('task.told', { taskId: task.id, guidanceId: entry.id, chars: entry.text.length, sha256: sha256(entry.text), live, by, feedback: remark.id })
    // A running try reads it at its next step; otherwise the next try's brief carries it.
    const attempt = told.status === 'running' ? told.attempts.length : null
    disposeFeedback(ctx, remark.id, { as: 'guidance', by, reason: action.reason, taskId: task.id, attempt, guidanceId: entry.id, live })
    return { applied: true, reason: action.reason, feedback: remark.id, taskId: task.id, guidanceId: entry.id, live }
  }

  if (action.as === 'ruling') {
    const text = action.ruling?.trim() || remark.text
    let proposed = null
    let why = 'Rulings are not on in this project'
    try {
      const { proposeRuling } = await import('./rulings.mjs')
      // FL-7: a few words naming the topic, for the one-line mention of the ruling in prompts.
      const about = action.about?.trim() || remark.text.split(/\s+/).slice(0, 8).join(' ')
      proposed = await proposeRuling(ctx, { text, reason: action.reason, about, source: { feedback: remark.id }, by })
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'E_USAGE_RULINGS') throw error
      // E_USAGE_RULINGS: rulings are off, or this one cannot be proposed; its message says which.
      if (error.code === 'E_USAGE_RULINGS') why = `It could not be proposed as a ruling here (${error.message})`
    }
    if (proposed !== null) {
      disposeFeedback(ctx, remark.id, { as: 'ruling', by, reason: action.reason, ruling: proposed.n })
      return { applied: true, reason: action.reason, feedback: remark.id, ruling: proposed.n }
    }
    // The proposal goes to the owner as a note, to adopt as a standing decision.
    const { addNote } = await import('./notes.mjs')
    const note = addNote(ctx, { from: 'ratchet', text: `Proposed ruling, from ${said}\n\n${text}\n\nWhy: ${action.reason}\n\n${why}: if you agree, add it to the standing decisions (ratchet decisions).` })
    disposeFeedback(ctx, remark.id, { as: 'ruling', by, reason: action.reason, note: note.at })
    return { applied: true, reason: action.reason, feedback: remark.id, note: note.at }
  }

  disposeFeedback(ctx, remark.id, { as: 'no-action', by, reason: action.reason })
  return { applied: true, reason: action.reason, feedback: remark.id }
}
