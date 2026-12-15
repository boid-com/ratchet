/**
 * Rulings as records (FLOW.md F7, package FL-7): numbered, reasoned, scoped.
 *
 * With `rulings.scoped` on, a ruling is `rulings/<n>.json` (sealed, like every task record):
 *
 *   { n, state: "proposed" | "adopted" | "rejected", at, by, text, reason, about,
 *     scope: { areas, paths, requirements, tasks, roles }, replaces: [n], source, verbatim, decidedAt, decidedBy }
 *
 * A prompt carries in full the rulings in force that concern its task and role, newest first, and one line
 * for each other, within `brief.decisionsMaxChars` (`renderRulings`). `DECISIONS.md` is generated from the
 * unscoped rulings in force (`decisionsFromRulings`), so every reader of that file keeps working: for a
 * project whose rulings are all unscoped and made by `decide`, it is byte for byte what `decide` wrote
 * before rulings were records. The first ruling recorded imports a `DECISIONS.md` that is not empty as
 * ruling 1, verbatim, so nothing anyone was told is lost.
 *
 * No ruling a person made is ever lost. `DECISIONS.md` can change while rulings are not records (a `decide`
 * or `decisions set` with the option off, a hand edit someone trusted): before anything is rendered from the
 * records or written to them, a text there that they do not account for becomes a ruling of its own
 * (`pendingDecisions`): what was appended, as one more unscoped ruling; a text replaced, as a consolidation of
 * the unscoped rulings. A prompt built meanwhile already carries it.
 *
 * Every write here happens under the supervisor lock (`ratchet ruling add|adopt|reject`, `decide`,
 * `decisions set` with rulings on, and the lock holder's `proposeRuling`), so numbers are never handed out
 * twice. With `rulings.scoped` off, nothing here writes anything.
 */
import { utcDay } from './clock.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { isTempName, listDir, parseJson, readTextIfExists } from './fsx.mjs'
import { scopesOverlap, validateGlob } from './globs.mjs'

/** The roles a ruling can name: the prompts that carry the standing decisions (the reviewer's since NX-10). */
export const RULING_ROLES = Object.freeze(['worker', 'coach', 'planner', 'manager', 'auditor', 'verifier'])

/** Roles whose prompt is about the whole project, not one task: every ruling for their role concerns them. */
const PROJECT_ROLES = new Set(['planner', 'manager', 'auditor'])

/** `--scope <kind>:<value>`: the kind, and the list of the scope it fills. */
export const SCOPE_KINDS = Object.freeze({ area: 'areas', path: 'paths', requirement: 'requirements', task: 'tasks', role: 'roles' })

const SCOPE_LISTS = Object.freeze(Object.values(SCOPE_KINDS))
const TASK_LISTS = Object.freeze(['areas', 'paths', 'requirements', 'tasks'])
export const RULING_STATES = Object.freeze(['proposed', 'adopted', 'rejected'])
const RULING_FILE = /^([1-9]\d{0,8})\.json$/
const REQUIREMENT_ID = /^[A-Za-z0-9_-]{1,64}$/
const VALUE_MAX_CHARS = 200
/** Words of a ruling's text that name it when no `about` was given. */
const ABOUT_WORDS = 8
/** The one-line mention of a ruling for other work keeps its topic this short. */
const ABOUT_MAX_CHARS = 80

/** Whether rulings are records in this project (`rulings.scoped`). */
export function rulingsOn(ctx) {
  return ctx.config?.rulings?.scoped === true
}

function refuse(message, details = {}) {
  return new RatchetError('E_USAGE_RULINGS', message, details)
}

/**
 * Throw unless rulings are records in this project.
 * @param {object} ctx
 * @param {string} what the command or call, for the message
 */
export function assertRulingsOn(ctx, what) {
  if (!rulingsOn(ctx)) throw refuse(`${what} needs rulings as records: set rulings.scoped to true ("ratchet config set rulings.scoped true")`)
}

/** A scope that concerns everyone. */
export function emptyScope() {
  return { areas: [], paths: [], requirements: [], tasks: [], roles: [] }
}

/** Whether a scope concerns everyone. */
export function isUnscoped(scope) {
  return SCOPE_LISTS.every((list) => (scope?.[list] ?? []).length === 0)
}

/**
 * Check one value of a scope list; returns the reason it is not valid, or null.
 * @param {string} list
 * @param {unknown} value
 * @returns {string | null}
 */
function scopeProblem(list, value) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > VALUE_MAX_CHARS) return `a ${list} value must be a non-empty string of at most ${VALUE_MAX_CHARS} characters`
  if (list === 'roles' && !RULING_ROLES.includes(value)) return `the role ${JSON.stringify(value)} is not one of ${RULING_ROLES.join(', ')}`
  if (list === 'paths') {
    const problem = validateGlob(value)
    return problem === null ? null : `the path glob ${JSON.stringify(value)} ${problem}`
  }
  if (list === 'requirements' && !REQUIREMENT_ID.test(value)) return `${JSON.stringify(value)} is not a requirement id`
  return null
}

/**
 * A scope from a caller's object: the five lists, each value checked, duplicates dropped.
 * @param {unknown} raw `{ areas?, paths?, requirements?, tasks?, roles? }`; null or undefined for everyone
 * @returns {{ areas: string[], paths: string[], requirements: string[], tasks: string[], roles: string[] }}
 * @throws {RatchetError} `E_USAGE_RULINGS`
 */
export function normalScope(raw) {
  const scope = emptyScope()
  if (raw === null || raw === undefined) return scope
  if (typeof raw !== 'object' || Array.isArray(raw)) throw refuse('a scope is an object of lists: areas, paths, requirements, tasks, roles')
  for (const [list, values] of Object.entries(raw)) {
    if (!SCOPE_LISTS.includes(list)) throw refuse(`a scope has no list ${JSON.stringify(list)}; its lists are ${SCOPE_LISTS.join(', ')}`)
    if (!Array.isArray(values)) throw refuse(`the scope's ${list} must be a list`)
    for (const value of values) {
      const problem = scopeProblem(list, value)
      if (problem !== null) throw refuse(problem)
      if (!scope[list].includes(value)) scope[list].push(value)
    }
  }
  return scope
}

/**
 * A scope from the command line: `--scope area:web --scope role:worker …`.
 * @param {readonly string[]} values
 * @returns {ReturnType<typeof normalScope>}
 * @throws {RatchetError} `E_USAGE_RULINGS`
 */
export function scopeFromOptions(values = []) {
  const raw = {}
  for (const option of values) {
    const at = String(option).indexOf(':')
    const list = at === -1 ? undefined : SCOPE_KINDS[option.slice(0, at)]
    const value = at === -1 ? '' : option.slice(at + 1).trim()
    if (list === undefined || value === '') {
      throw refuse(`--scope takes <kind>:<value>, the kind one of ${Object.keys(SCOPE_KINDS).join(', ')} (got ${JSON.stringify(option)})`)
    }
    ;(raw[list] ??= []).push(value)
  }
  return normalScope(raw)
}

/** A scope in words: "area web, role worker", "areas web, api; task T0012". Empty for everyone. */
export function scopeWords(scope) {
  const names = { areas: 'area', paths: 'path', requirements: 'requirement', tasks: 'task', roles: 'role' }
  return SCOPE_LISTS.filter((list) => (scope?.[list] ?? []).length > 0)
    .map((list) => `${names[list]}${scope[list].length === 1 ? '' : 's'} ${scope[list].join(', ')}`)
    .join('; ')
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

/** The numbers of every ruling recorded, in order. */
export function rulingNumbers(ctx) {
  return listDir(ctx.paths.rulingsDir())
    .filter((name) => !isTempName(name))
    .map((name) => RULING_FILE.exec(name)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
}

/**
 * One ruling.
 * @param {object} ctx
 * @param {number} n
 * @returns {object}
 * @throws {RatchetError} `E_NOT_FOUND_RULING` (exit 3), `E_RULING_INVALID`
 */
export function loadRuling(ctx, n) {
  if (!Number.isInteger(n) || n < 1) throw new RatchetError('E_NOT_FOUND_RULING', `no ruling ${JSON.stringify(n)}`, { n })
  const file = ctx.paths.ruling(n)
  const text = readTextIfExists(file)
  if (text === null) throw new RatchetError('E_NOT_FOUND_RULING', `no ruling ${n}`, { n })
  try {
    return parseJson(text, file)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    throw new RatchetError('E_RULING_INVALID', `${file} is not valid JSON`, { source: file }, { cause: error })
  }
}

/** Every ruling, in number order. */
export function loadRulings(ctx) {
  return rulingNumbers(ctx).map((n) => loadRuling(ctx, n))
}

/**
 * For each ruling an adopted one replaces, the number of the first adopted ruling that replaces it.
 * @param {readonly object[]} rulings
 * @returns {Map<number, number>}
 */
export function replacedBy(rulings) {
  const map = new Map()
  for (const ruling of [...rulings].sort((a, b) => a.n - b.n)) {
    if (ruling.state !== 'adopted') continue
    for (const old of ruling.replaces ?? []) if (!map.has(old)) map.set(old, ruling.n)
  }
  return map
}

/** The rulings in force: adopted and not replaced, in number order. */
export function rulingsInForce(rulings) {
  const replaced = replacedBy(rulings)
  return rulings.filter((ruling) => ruling.state === 'adopted' && !replaced.has(ruling.n)).sort((a, b) => a.n - b.n)
}

/**
 * Whether a ruling concerns the prompt for this task and role (FLOW.md F7.2): every list its scope fills
 * matches; within one list any value does. A prompt with no task (planner, manager, auditor) is concerned by
 * every ruling whose roles are empty or name it. A ruling scoped to a task concerns the task's follow-ups too
 * (NX-10): a follow-up of a review (origin `verifier`) carries on its parent's work, which it depends on, and the
 * answer to the parent's ambiguity holds for it as well.
 * @param {{ scope: object }} ruling
 * @param {{ task?: { id: string, origin?: string, deps?: string[], area?: string, scope?: string[], requirements?: string[] } | null, role: string }} prompt
 * @returns {boolean}
 */
export function concerns(ruling, { task = null, role }) {
  const scope = ruling.scope ?? emptyScope()
  if (scope.roles.length > 0 && !scope.roles.includes(role)) return false
  if (task === null) return PROJECT_ROLES.has(role) || TASK_LISTS.every((list) => scope[list].length === 0)
  if (scope.areas.length > 0 && !(typeof task.area === 'string' && scope.areas.includes(task.area))) return false
  if (scope.paths.length > 0 && !scopesOverlap(scope.paths, task.scope ?? [])) return false
  if (scope.requirements.length > 0 && !(task.requirements ?? []).some((id) => scope.requirements.includes(id))) return false
  const lineage = [task.id, ...(task.origin === 'verifier' ? task.deps ?? [] : [])]
  if (scope.tasks.length > 0 && !lineage.some((id) => scope.tasks.includes(id))) return false
  return true
}

/** What a ruling is about, in a few words: its own `about`, else the first words of its text. */
export function aboutOf(ruling) {
  const given = typeof ruling.about === 'string' && ruling.about.trim() !== '' ? ruling.about.trim() : null
  const words = given ?? ruling.text.replace(/\s+/g, ' ').trim().split(' ').slice(0, ABOUT_WORDS).join(' ').replace(/[.,;:]+$/, '')
  return words.length > ABOUT_MAX_CHARS ? `${words.slice(0, ABOUT_MAX_CHARS - 1)}…` : words
}

function replacesWords(replaces) {
  if ((replaces ?? []).length === 0) return ''
  return `replaces ruling${replaces.length === 1 ? '' : 's'} ${replaces.join(', ')}`
}

/** A ruling in full, as a prompt carries it. */
export function rulingInFull(ruling) {
  const meta = [scopeWords(ruling.scope) === '' ? '' : `for ${scopeWords(ruling.scope)}`, replacesWords(ruling.replaces)].filter((part) => part !== '')
  if (ruling.verbatim) return `Ruling ${ruling.n}, ${aboutOf(ruling)}${meta.length === 0 ? '' : ` (${meta.join('; ')})`}:\n\n${ruling.text.trim()}`
  const reason = typeof ruling.reason === 'string' && ruling.reason.trim() !== '' ? ` Why: ${ruling.reason.trim()}` : ''
  return `Ruling ${ruling.n}${meta.length === 0 ? '' : ` (${meta.join('; ')})`}: ${ruling.text.trim()}${reason}`
}

/**
 * The one line for a ruling that does not concern the prompt. It names the topic only when one was given
 * (`about`): the first words of the ruling's own text could read as an instruction to an agent it is not for.
 */
export function rulingLine(ruling) {
  const scope = scopeWords(ruling.scope)
  const topic = typeof ruling.about === 'string' && ruling.about.trim() !== '' ? `, about ${aboutOf(ruling)}` : ''
  return `Ruling ${ruling.n}${topic}: ${scope === '' ? '' : `for ${scope}; `}it does not apply here.`
}

/**
 * The standing decisions a prompt carries (FLOW.md F7.3): in full, newest first, the rulings in force that
 * concern it; then one line for each other, newest first, as many as fit in `maxChars`, and a last line
 * saying how many were left out. The rulings in full are never cut.
 *
 * @param {{ rulings: readonly object[], task?: object | null, role: string, maxChars: number }} input
 * @returns {{ text: string, full: number[], lines: number[], omitted: number, chars: number, overLimit: boolean }}
 */
export function renderRulings({ rulings, task = null, role, maxChars }) {
  const inForce = rulingsInForce(rulings).sort((a, b) => b.n - a.n)
  const full = inForce.filter((ruling) => concerns(ruling, { task, role }))
  const others = inForce.filter((ruling) => !concerns(ruling, { task, role }))
  const fullText = full.map(rulingInFull).join('\n\n')
  const heading = task === null ? 'Rulings for other roles:' : 'Rulings for other work (each named only):'
  const compose = (lines, omitted) => {
    if (lines.length === 0 && omitted === 0) return fullText
    const items = [...lines.map((line) => `- ${line}`), ...(omitted === 0 ? [] : [`- … and ${omitted} more ${omitted === 1 ? 'ruling' : 'rulings'} for other work.`])]
    return [fullText, `${heading}\n${items.join('\n')}`].filter((part) => part !== '').join('\n\n')
  }
  let lines = []
  for (const ruling of others) {
    const next = [...lines, rulingLine(ruling)]
    if (compose(next, others.length - next.length).length > maxChars) break
    lines.push(next.at(-1))
  }
  const omitted = others.length - lines.length
  let text = compose(lines, omitted)
  // Not even the heading and the count fit beside the rulings in full: the others are left unnamed.
  if (text.length > maxChars) {
    text = fullText
    lines = []
  }
  return {
    text,
    full: full.map((ruling) => ruling.n),
    lines: others.slice(0, lines.length).map((ruling) => ruling.n),
    omitted,
    chars: text.length,
    overLimit: text.length > maxChars,
  }
}

// ---------------------------------------------------------------------------------------------
// DECISIONS.md, generated
// ---------------------------------------------------------------------------------------------

/**
 * The entry `decide` appends to `DECISIONS.md`: a dated heading that names the escalation, then the human's
 * answer. Nothing of the escalation's question or context is copied.
 *
 * @param {{ date: string, escalation: { id: string, kind: string, taskId: string | null }, answer: string, action?: 'retry' | 'supersede' | 'apply' | null }} entry
 *   `date`: `YYYY-MM-DD` (UTC)
 * @returns {string} the entry, starting with a blank line and ending with a newline
 */
export function decisionEntry({ date, escalation, answer, action = null }) {
  const about = [escalation.kind]
  if (escalation.taskId !== null) about.push(`task ${escalation.taskId}`)
  if (action !== null) about.push(action)
  return `\n## ${date} ${escalation.id} (${about.join(', ')})\n\n${answer.trim()}\n`
}

/** The entry of one ruling in the generated `DECISIONS.md`. */
function entryOf(ruling) {
  const date = utcDay(new Date(ruling.at))
  const source = ruling.source ?? null
  if (source !== null && typeof source.escalation === 'string') {
    return decisionEntry({
      date,
      escalation: { id: source.escalation, kind: source.kind, taskId: source.taskId ?? null },
      answer: ruling.text,
      action: source.action ?? null,
    })
  }
  const reason = typeof ruling.reason === 'string' && ruling.reason.trim() !== '' ? `\nWhy: ${ruling.reason.trim()}\n` : ''
  const replaces = replacesWords(ruling.replaces)
  return `\n## ${date} ruling ${ruling.n}${replaces === '' ? '' : ` (${replaces})`}\n\n${ruling.text.trim()}\n${reason}`
}

/**
 * `DECISIONS.md` as the rulings make it (FLOW.md F7.4): the unscoped rulings in force, in number order; a
 * verbatim ruling as written, any other as its entry. With no verbatim ruling first, it starts `# Decisions`.
 * @param {readonly object[]} rulings
 * @returns {string}
 */
export function decisionsFromRulings(rulings) {
  let text = ''
  for (const ruling of rulingsInForce(rulings).filter((r) => isUnscoped(r.scope))) {
    if (ruling.verbatim) {
      text = `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${ruling.text}`
      continue
    }
    const head = text.trim() === '' ? '# Decisions\n' : text.endsWith('\n') ? text : `${text}\n`
    text = `${head}${entryOf(ruling)}`
  }
  return text
}

// ---------------------------------------------------------------------------------------------
// Writes (under the supervisor lock)
// ---------------------------------------------------------------------------------------------

/** `DECISIONS.md` as ratchet last sealed it. */
function sealedDecisions(ctx) {
  if (typeof ctx.integrity?.sealedContent !== 'function') return readTextIfExists(ctx.paths.decisions()) ?? ''
  return ctx.integrity.sealedContent(ctx.paths.decisions())?.toString('utf8') ?? ''
}

/**
 * Write `DECISIONS.md` from the rulings when it differs; journals `decisions.changed` (`change: "ruling"`, or
 * `"set"` for `decisions set`, with its client's request id).
 * @param {object} ctx
 * @param {{ by: string, change?: 'ruling' | 'set', request?: string | null }} who
 * @returns {{ chars: number, limit: number, overLimit: boolean }}
 */
export function regenerateDecisions(ctx, { by, change = 'ruling', request = null }) {
  const next = decisionsFromRulings(loadRulings(ctx))
  if (next !== sealedDecisions(ctx)) {
    ctx.integrity.update(ctx.paths.decisions(), () => next)
    ctx.journal.append('decisions.changed', { by, ...(request === null ? {} : { request }), change, chars: next.length })
  }
  const limit = ctx.config.brief.decisionsMaxChars
  return { chars: next.length, limit, overLimit: next.length > limit }
}

/**
 * Record a ruling (FLOW.md F7.1). Before the first one, a `DECISIONS.md` that is not empty becomes ruling 1
 * (verbatim, unscoped), so nothing anyone was told is lost.
 *
 * @param {object} ctx
 * @param {{ text: string, reason?: string | null, about?: string | null, scope?: object | null, replaces?: number[],
 *   source?: object | null, verbatim?: boolean, by: string, state: 'adopted' | 'proposed', change?: 'ruling' | 'set',
 *   request?: string | null }} input `change`, `request`: how `decisions.changed` names a regenerated DECISIONS.md
 * @returns {object} the record as written
 * @throws {RatchetError} `E_USAGE_RULINGS` (exit 3) for an empty text or a ruling to replace that is not in force
 */
export function makeRuling(ctx, { text, reason = null, about = null, scope = null, replaces = [], source = null, verbatim = false, by, state, change = 'ruling', request = null }) {
  if (typeof text !== 'string' || text.trim() === '') throw refuse('a ruling needs its text')
  const normal = normalScope(scope)
  // Everything the records must hold first, so the replacements are checked against the rulings in force.
  const inForce = new Set(rulingsInForce(rulingsWithPending(ctx)).map((ruling) => ruling.n))
  const replacing = [...new Set(replaces.map(Number))]
  for (const n of replacing) {
    if (!inForce.has(n)) throw refuse(`ruling ${n} is not in force, so nothing can replace it`, { n })
  }
  absorbDecisions(ctx)
  const n = (rulingNumbers(ctx).at(-1) ?? 0) + 1
  const now = ctx.clock.iso()
  const adopted = state === 'adopted'
  const record = {
    n,
    state,
    at: now,
    by,
    text: verbatim ? text : text.trim(),
    reason: typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null,
    about: typeof about === 'string' && about.trim() !== '' ? about.trim() : null,
    scope: normal,
    replaces: replacing,
    source,
    verbatim,
    decidedAt: adopted ? now : null,
    decidedBy: adopted ? by : null,
  }
  ctx.integrity.writeJson(ctx.paths.ruling(n), record)
  ctx.journal.append(adopted ? 'ruling.adopted' : 'ruling.proposed', { n, by, about: aboutOf(record), scope: normal, replaces: replacing, source })
  if (adopted) regenerateDecisions(ctx, { by, change, request })
  return record
}

/**
 * The ruling a `DECISIONS.md` the records do not account for asks for, without writing it (FLOW.md F7.4).
 * Before the first ruling: the whole text, as ruling 1. Later: text appended to what the rulings generate (a
 * `decide` with the option off) as one more unscoped ruling; any other change (`decisions set` with the option
 * off, a hand edit someone trusted) as the whole text, replacing every unscoped ruling in force. Null when the
 * file is what the rulings generate, or empty.
 * @param {{ rulings: readonly object[], sealed: string }} input
 * @returns {{ text: string, about: string, replaces: number[], source: object } | null}
 */
export function pendingDecisions({ rulings, sealed }) {
  if (sealed.trim() === '') return null
  if (rulings.length === 0) {
    return { text: sealed, about: 'the standing decisions written before rulings were records', replaces: [], source: { imported: 'DECISIONS.md' } }
  }
  const generated = decisionsFromRulings(rulings)
  if (sealed === generated) return null
  const changed = { imported: 'DECISIONS.md', outside: true }
  if (sealed.startsWith(generated)) {
    return { text: sealed.slice(generated.length), about: 'decisions recorded while rulings were not records', replaces: [], source: changed }
  }
  const unscoped = rulingsInForce(rulings).filter((ruling) => isUnscoped(ruling.scope)).map((ruling) => ruling.n)
  return { text: sealed, about: 'DECISIONS.md as it was changed outside the rulings', replaces: unscoped, source: changed }
}

/** The record `pendingDecisions` asks for, numbered after the last one. */
function pendingRecord(pending, n, now) {
  return {
    n,
    state: 'adopted',
    at: now,
    by: 'ratchet',
    text: pending.text,
    reason: null,
    about: pending.about,
    scope: emptyScope(),
    replaces: pending.replaces,
    source: pending.source,
    verbatim: true,
    decidedAt: now,
    decidedBy: 'ratchet',
  }
}

/**
 * The rulings with what `DECISIONS.md` holds and they do not, as an unwritten record marked `pending`: for a
 * prompt or a listing made without the lock. Written by `absorbDecisions` at the next write.
 * @param {object} ctx
 * @returns {object[]}
 */
export function rulingsWithPending(ctx) {
  const rulings = loadRulings(ctx)
  const pending = pendingDecisions({ rulings, sealed: sealedDecisions(ctx) })
  if (pending === null) return rulings
  return [...rulings, { ...pendingRecord(pending, (rulings.at(-1)?.n ?? 0) + 1, ctx.clock.iso()), pending: true }]
}

/**
 * Before any ruling is written (under the lock): what `DECISIONS.md` holds and the rulings do not becomes a
 * ruling of its own, so that the next regeneration of the file loses nothing. Journals `ruling.adopted` by
 * `ratchet` with `source.imported`.
 * @param {object} ctx
 * @returns {object | null} the record written, or null when there was nothing to take in
 */
function absorbDecisions(ctx) {
  const rulings = loadRulings(ctx)
  const pending = pendingDecisions({ rulings, sealed: sealedDecisions(ctx) })
  if (pending === null) return null
  const record = pendingRecord(pending, (rulings.at(-1)?.n ?? 0) + 1, ctx.clock.iso())
  ctx.integrity.writeJson(ctx.paths.ruling(record.n), record)
  ctx.journal.append('ruling.adopted', { n: record.n, by: 'ratchet', about: record.about, scope: record.scope, replaces: record.replaces, source: record.source })
  if (rulings.length > 0) {
    ctx.log?.('warn', `DECISIONS.md held text the rulings did not account for (written while rulings.scoped was off, or trusted by hand); it is ruling ${record.n} now, so nothing is lost`)
  }
  return record
}

/**
 * Propose a ruling, for the lock holder (FL-9's owner feedback, the manager): it waits as `proposed` until a
 * person adopts it with `ratchet ruling adopt <n>`. Journals `ruling.proposed`.
 *
 * @param {object} ctx
 * @param {{ text: string, reason?: string | null, about?: string | null, scope?: object | null, replaces?: number[], source: object | null, by: string }} input
 * @returns {{ n: number, state: 'proposed' }}
 * @throws {RatchetError} `E_USAGE_RULINGS` when `rulings.scoped` is off, or for a ruling it cannot make
 */
export function proposeRuling(ctx, input) {
  assertRulingsOn(ctx, 'proposing a ruling')
  const record = makeRuling(ctx, { ...input, state: 'proposed' })
  return { n: record.n, state: record.state }
}

/**
 * A person settles a proposed ruling: `adopt` puts it in force, `reject` leaves it out for good.
 * @param {object} ctx
 * @param {number} n
 * @param {'adopt' | 'reject'} how
 * @param {{ by: string }} who
 * @returns {object} the record as written
 * @throws {RatchetError} `E_NOT_FOUND_RULING`, `E_USAGE_RULINGS` (not proposed; a ruling it replaces is no longer in force)
 */
export function settleRuling(ctx, n, how, { by }) {
  assertRulingsOn(ctx, `ratchet ruling ${how}`)
  const ruling = loadRuling(ctx, n)
  if (ruling.state !== 'proposed') throw refuse(`ruling ${n} is ${ruling.state}; only a proposed ruling can be adopted or rejected`, { n })
  absorbDecisions(ctx)
  if (how === 'adopt') {
    const inForce = new Set(rulingsInForce(loadRulings(ctx)).map((r) => r.n))
    const gone = (ruling.replaces ?? []).filter((old) => !inForce.has(old))
    if (gone.length > 0) throw refuse(`ruling ${n} replaces ${gone.join(', ')}, no longer in force; propose it again`, { n })
  }
  const now = ctx.clock.iso()
  const record = { ...ruling, state: how === 'adopt' ? 'adopted' : 'rejected', decidedAt: now, decidedBy: by }
  ctx.integrity.writeJson(ctx.paths.ruling(n), record)
  ctx.journal.append(how === 'adopt' ? 'ruling.adopted' : 'ruling.rejected', how === 'adopt'
    ? { n, by, about: aboutOf(record), scope: record.scope, replaces: record.replaces, source: record.source }
    : { n, by })
  if (how === 'adopt') regenerateDecisions(ctx, { by })
  return record
}

/**
 * `decisions set` with rulings on (FLOW.md F7.1): the text becomes one adopted, unscoped, verbatim ruling that
 * replaces every unscoped ruling in force, so `DECISIONS.md` reads exactly as the text. Scoped rulings stay.
 * @param {object} ctx
 * @param {{ text: string, by: string, request?: string | null }} input
 * @returns {object} the record as written
 */
export function consolidateDecisions(ctx, { text, by, request = null }) {
  absorbDecisions(ctx)
  const unscoped = rulingsInForce(loadRulings(ctx)).filter((ruling) => isUnscoped(ruling.scope)).map((ruling) => ruling.n)
  return makeRuling(ctx, { text, verbatim: true, about: 'the standing decisions, consolidated', replaces: unscoped, source: { set: true }, by, state: 'adopted', change: 'set', request })
}

/**
 * The standing decisions for one prompt: with rulings on and recorded, the rulings that concern it (F7.3);
 * otherwise `DECISIONS.md` as ratchet sealed it, as before.
 * @param {object} ctx
 * @param {{ task?: object | null, role: string }} prompt
 * @returns {{ text: string, scoped: boolean }}
 */
export function decisionsFor(ctx, { task = null, role }) {
  if (!rulingsOn(ctx) || rulingNumbers(ctx).length === 0) return { text: sealedDecisions(ctx), scoped: false }
  const rendered = renderRulings({ rulings: rulingsWithPending(ctx), task, role, maxChars: ctx.config.brief.decisionsMaxChars })
  if (rendered.overLimit) {
    ctx.log?.('warn', `the rulings that concern ${task === null ? `the ${role}` : `task ${task.id}`} are ${rendered.chars} characters, more than brief.decisionsMaxChars (${ctx.config.brief.decisionsMaxChars}); all are included. Replace some with shorter ones ("ratchet ruling add --replaces <n>").`)
  }
  return { text: rendered.text, scoped: true }
}
