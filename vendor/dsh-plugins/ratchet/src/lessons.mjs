/**
 * Lessons for workers (DESIGN.md section 9.9): `.ratchet/LESSONS.md` holds human-approved advice, and
 * every worker brief includes its first `LESSONS_MAX_CHARS` characters (section 7, item 6).
 *
 * The file is covered by the integrity manifest, so editing it by hand while a tick runs halts the
 * supervisor at the next manifest check and the attempt in progress is recorded `infra` with nothing
 * kept. `ratchet lessons add` and `ratchet lessons set` change it with a sealed update instead. Like
 * `note`, they take no supervisor lock: the update is atomic under the manifest's own mutex, a brief
 * already written keeps the text it was given, and the next brief gets the new text. A sealed update
 * refuses a file whose content is not what the manifest says, so these commands never seal a hand edit;
 * that stays `ratchet trust`.
 */
import { readFileSync } from 'node:fs'
import { LESSONS_MAX_CHARS } from './brief.mjs'
import { RatchetError } from './errors.mjs'
import { consolidateDecisions, rulingsOn } from './rulings.mjs'

/**
 * The state files the operator legitimately changes, each with the sealed command that changes it safely
 * while a tick runs (relative to the state directory).
 */
export const OPERATOR_FILES = Object.freeze({
  'config.json': 'ratchet config set <key> <json value>',
  'LESSONS.md': 'ratchet lessons add "<text>" or ratchet lessons set --file <path>',
  'DECISIONS.md': 'ratchet decisions set --file <path>',
})

/** Section 9.6: the command that applies a set-aside edit of each operator file, given its path. */
export const APPLY_COMMANDS = Object.freeze({
  'config.json': (file) => `ratchet config set --file ${shellQuote(file)}`,
  'LESSONS.md': (file) => `ratchet lessons set --file ${shellQuote(file)}`,
  'DECISIONS.md': (file) => `ratchet decisions set --file ${shellQuote(file)}`,
})

/**
 * @param {string} text
 * @returns {string} the text quoted for a POSIX shell
 */
function shellQuote(text) {
  return /^[A-Za-z0-9_./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

/** FLOW.md F17.3: the flag of `ratchet task edit` for each field it changes. */
const TASK_EDIT_FLAGS = Object.freeze({ title: '--title', goal: '--goal', acceptance: '--accept', scope: '--scope', protected: '--protect', deps: '--dep', requirements: '--requirement', area: '--area' })

/**
 * FLOW.md F17.3: the commands that make, properly, the edit a person made by hand to a task record or to
 * state.json, field by field; null when the file cannot be read as JSON.
 * @param {string} path the key (`tasks/T0132.json`, `state.json`)
 * @param {{ sealed: string | null, edited: string | null }} contents the file as put back, and as edited
 * @returns {string[] | null}
 */
function fieldCommands(path, { sealed, edited }) {
  let before
  let after
  try {
    before = JSON.parse(sealed)
    after = JSON.parse(edited)
  } catch {
    return null
  }
  const changed = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((field) => JSON.stringify(before?.[field]) !== JSON.stringify(after?.[field]))
  const value = (v) => (typeof v === 'string' ? shellQuote(v) : shellQuote(JSON.stringify(v)))
  const task = /^tasks\/(.+)\.json$/.exec(path)
  if (task !== null) {
    const id = task[1]
    return changed.map((field) => {
      if (field === 'priority') return `ratchet task priority ${id} ${after.priority}`
      if (field === 'status' && after.status === 'ready') return `ratchet task retry ${id}`
      if (Object.hasOwn(TASK_EDIT_FLAGS, field)) {
        const items = Array.isArray(after[field]) ? after[field] : [after[field]]
        return `ratchet task edit ${id} ${items.map((item) => `${TASK_EDIT_FLAGS[field]} ${value(item)}`).join(' ')}`
      }
      if (field === 'contract') return `ratchet task contract ${id} --contract-ref <the commit that adds its test files>`
      return `(${field}: ratchet writes it itself; no command sets it)`
    })
  }
  if (path === 'state.json') {
    return changed.map((field) => {
      if (field === 'integration') return `ratchet integration adopt ${after.integration} (the commit the branch was moved to)`
      if (field === 'halted' && after.halted === null) return 'ratchet unhalt'
      return `(${field}: ratchet writes it itself; no command sets it)`
    })
  }
  return null
}

/**
 * The note left for the operator when edits of operator files made outside ratchet were set aside and
 * the sealed content put back (section 9.6; FLOW.md F17.1 for state.json and task records).
 * @param {readonly { path: string, setAside: string | null }[]} restored
 * @param {{ contents?: ((path: string, setAside: string | null) => { sealed: string | null, edited: string | null }) | null }} [options]
 * @returns {string}
 */
export function restoredNote(restored, { contents = null } = {}) {
  const apply = (path, setAside) => {
    const fields = contents === null ? null : fieldCommands(path, contents(path, setAside))
    if (fields !== null) return fields.length === 0 ? 'nothing (the content is the same)' : fields.join('; ')
    return APPLY_COMMANDS[path]?.(setAside) ?? 'ratchet trust'
  }
  const lines = restored.map(({ path, setAside }) => (setAside === null
    ? `- ${path} was removed outside ratchet; ratchet put the sealed version back.`
    : `- ${path} was edited outside ratchet. The edit was NOT applied: ratchet put the sealed version back and kept the edited file at ${setAside}. If you made this edit, apply it with: ${apply(path, setAside)}`))
  return [
    'Work goes on; nothing was stopped. ratchet cannot tell an edit by the operator from one by a worker, so it applies neither.',
    ...lines,
    'If you did not make an edit, delete its set-aside file and do not apply it. Next time, change these files only with the ratchet commands (ratchet config set, ratchet lessons, ratchet decisions set, ratchet task priority, ratchet task edit, ratchet task contract, ratchet integration adopt).',
  ].join('\n')
}

/**
 * Advice for an integrity halt: for every operator file among the paths, the command that changes it
 * without halting. Empty when none of the paths is an operator file.
 * @param {readonly string[]} paths
 * @returns {string}
 */
export function operatorAdvice(paths) {
  const hits = paths.filter((path) => Object.hasOwn(OPERATOR_FILES, path))
  if (hits.length === 0) return ''
  return ` Next time, change ${hits.map((path) => `${path} with ${OPERATOR_FILES[path]}`).join('; ')}: those commands are safe while a tick runs, need no trust, and void no running attempt.`
}

/**
 * FLOW.md F19: the recommendation of an integrity halt. "ratchet restore" puts back what ratchet recorded
 * (the integration branch too, its commits kept aside), "ratchet trust" seals a hand edit that is right, and
 * then "ratchet unhalt".
 * @param {readonly string[]} paths the files and refs changed outside ratchet
 * @param {{ branch: string, tip: string | null }} integration `refs/heads/<integration>` and the sealed tip
 * @returns {string}
 */
export function integrityRecommendation(paths, { branch, tip }) {
  const moved = paths.includes(branch)
    ? ` (the integration branch goes back to ${tip ?? 'the tip ratchet recorded'}, and the commits it was moved to, if any, are kept on a ratchet/foreign/ branch; once the run goes on, "ratchet integration adopt <commit>" brings them in through the gate)`
    : ''
  return `Compare what is named in the context with what you expect. To put it back as ratchet recorded it, run "ratchet restore"${moved}. If the change is yours and right (a hand edit of config.json, LESSONS.md or heldout/), run "ratchet trust" to seal it instead. Then run "ratchet unhalt".${operatorAdvice(paths)}`
}

/**
 * FLOW.md F19: for `status`, the checkpoint and a command refused while halted, what comes before "ratchet
 * unhalt" when the halt is about a change outside ratchet (an `integrity: …` halt).
 * @param {string | null | undefined} reason the halt's reason
 * @returns {string | null} `"ratchet restore" puts back what was changed outside ratchet`, or null
 */
export function restoreRemedy(reason) {
  return typeof reason === 'string' && reason.startsWith('integrity:') ? '"ratchet restore" puts back what was changed outside ratchet' : null
}

/** Longest LESSONS.md accepted, in characters. Briefs include only the first `LESSONS_MAX_CHARS`. */
export const MAX_LESSONS_CHARS = 20000

/**
 * The text of LESSONS.md, or null when there is none.
 * @param {object} ctx
 * @returns {string | null}
 */
export function readLessons(ctx) {
  try {
    return readFileSync(ctx.paths.lessons(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * The summary of a LESSONS.md text that the commands print.
 * @param {string | null} text
 * @returns {{ chars: number, inBriefs: number, cut: boolean }}
 */
export function lessonsSummary(text) {
  const chars = text === null ? 0 : text.length
  return { chars, inBriefs: Math.min(chars, LESSONS_MAX_CHARS), cut: chars > LESSONS_MAX_CHARS }
}

function checked(text) {
  if (text.length > MAX_LESSONS_CHARS) throw new RatchetError('E_USAGE_LESSONS', `LESSONS.md is at most ${MAX_LESSONS_CHARS} characters (this would be ${text.length})`, {})
  return text
}

/**
 * Append one lesson as a bullet, sealed.
 * @param {object} ctx
 * @param {{ text: string, by?: string, request?: string | null }} lesson `request`: a client's request id (section 11.2)
 * @returns {{ chars: number, inBriefs: number, cut: boolean }}
 * @throws {RatchetError} `E_USAGE_LESSONS` for an empty lesson or an oversized file;
 *   `E_INTEGRITY_VIOLATION` when LESSONS.md was edited by hand and not trusted
 */
export function addLesson(ctx, { text, by = 'human', request = null }) {
  const body = String(text ?? '').trim()
  if (body === '') throw new RatchetError('E_USAGE_LESSONS', 'a lesson needs some text: ratchet lessons add "<text>"', {})
  const bullet = `- ${body.split('\n').map((line, i) => (i === 0 ? line : `  ${line}`)).join('\n')}\n`
  let written = null
  ctx.integrity.update(ctx.paths.lessons(), (current) => {
    const before = current === null ? '' : current.toString('utf8').replace(/\s*$/, '\n')
    written = checked(`${before}${bullet}`)
    return written
  })
  ctx.journal.append('lessons.changed', { by, ...(request === null ? {} : { request }), change: 'add', chars: written.length })
  return lessonsSummary(written)
}

/**
 * Replace LESSONS.md with the given text, sealed; an empty text leaves an empty file.
 * @param {object} ctx
 * @param {{ text: string, by?: string, request?: string | null }} input `request`: a client's request id (section 11.2)
 * @returns {{ chars: number, inBriefs: number, cut: boolean }}
 * @throws {RatchetError} as `addLesson`
 */
export function setLessons(ctx, { text, by = 'human', request = null }) {
  const body = String(text ?? '')
  const next = checked(body.trim() === '' ? '' : body.replace(/\s*$/, '\n'))
  ctx.integrity.update(ctx.paths.lessons(), () => next)
  ctx.journal.append('lessons.changed', { by, ...(request === null ? {} : { request }), change: 'set', chars: next.length })
  return lessonsSummary(next)
}

/**
 * Replace DECISIONS.md with a consolidated text, sealed (section 9.7): the human's rulings, shortened when
 * the file grew past `brief.decisionsMaxChars`. Like `setLessons`, it refuses a file that differs from
 * what ratchet sealed, and it never writes an empty file (the rulings would be lost).
 *
 * With rulings as records (FLOW.md F7; call it under the supervisor lock then) the text becomes one unscoped,
 * verbatim ruling that replaces every unscoped ruling in force; `DECISIONS.md` then reads exactly as the text.
 * @param {object} ctx
 * @param {{ text: string, by?: string, request?: string | null }} input `request`: a client's request id (section 11.2)
 * @returns {{ chars: number, limit: number, overLimit: boolean, ruling?: number }} `ruling`: its number, with rulings on
 * @throws {RatchetError} `E_USAGE_DECISIONS` for an empty text; `E_INTEGRITY_VIOLATION` as `setLessons`
 */
export function setDecisions(ctx, { text, by = 'human', request = null }) {
  const body = String(text ?? '')
  if (body.trim() === '') throw new RatchetError('E_USAGE_DECISIONS', 'the consolidated DECISIONS.md is empty; the rulings would be lost', {})
  const next = body.replace(/\s*$/, '\n')
  const limit = ctx.config.brief.decisionsMaxChars
  if (rulingsOn(ctx)) {
    const ruling = consolidateDecisions(ctx, { text: next, by, request })
    return { chars: next.length, limit, overLimit: next.length > limit, ruling: ruling.n }
  }
  ctx.integrity.update(ctx.paths.decisions(), () => next)
  ctx.journal.append('decisions.changed', { by, ...(request === null ? {} : { request }), change: 'set', chars: next.length })
  return { chars: next.length, limit, overLimit: next.length > limit }
}
