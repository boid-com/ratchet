/**
 * The command inbox (FLOW.md F1): an operator command that finds a cycle holding the supervisor lock is
 * queued as a sealed record, `requests/<id>.json`, and the cycle applies it at its next safe point, through
 * the command's own code, instead of the command sleeping until the cycle ends.
 *
 * Only a process that holds the lock applies a request: the cycle, or the command itself when it gets the
 * lock first (the cycle ended or died). A record moves `queued` -> (`deferred`) -> `applying` -> `applied` |
 * `refused` | `interrupted`; every move is an atomic read-modify-write of the sealed record, so a request is
 * claimed once. Exactly once: a record found `applying` (its applier died) is settled from the journal, never
 * applied again: from `command.applied`/`command.refused`/`command.interrupted` (which carry the output),
 * else from a `human.action` naming the request (applied, output lost), else it is `interrupted`: it may be
 * partly applied.
 */
import { randomBytes } from 'node:crypto'
import { listDir, parseJson, readTextIfExists } from './fsx.mjs'
import { EXIT, RatchetError } from './errors.mjs'
import { loadEscalation } from './escalations.mjs'
import { journalSince, lastJournalSeq } from './journal.mjs'
import { loadTasks } from './ledger.mjs'
import { REQUEST_SEGMENT } from './paths.mjs'

/**
 * Every state of a request record, and the three it ends in. `interrupted`: the command was cut short while
 * it was being applied (a signal, a halt, a crash), so it may have done part of its work; it is never
 * applied again.
 */
export const REQUEST_STATES = Object.freeze(['queued', 'deferred', 'applying', 'applied', 'refused', 'interrupted'])
export const FINAL_STATES = Object.freeze(['applied', 'refused', 'interrupted'])

/** FLOW.md F1.2: the exit code of a command whose request is in Ratchet's hands and not settled yet. */
export const EXIT_IN_HANDS = 6

/** Characters of a command's output a request record and its journal event keep. */
export const OUTPUT_MAX_CHARS = 16_000

/** Days a settled request is kept before the cycle removes it. */
export const KEEP_DAYS = 7

/**
 * @param {object} config
 * @returns {boolean} whether `commands.inbox` is on
 */
export function inboxOn(config) {
  return config?.commands?.inbox === 'on'
}

/** @param {object} request @returns {string | undefined} */
const firstArg = (request) => request.args[0]

/**
 * The commands that may be queued, and when the cycle applies each (FLOW.md F1.3, the mid-cycle table).
 *
 * - `when`: `quiet` at any drain point, during dispatch too; `end` only when the cycle has done its work.
 * - `touches(ctx, request)`: the tasks the command changes. While one of them is being worked on (its try is
 *   in flight) the request is deferred, and applied once that try has ended.
 * - `besideSuite: false`: not while the batched suite runs beside dispatch (it may revert accepted work).
 * - `whileHalted: true`: applied by a halted cycle too (FLOW.md F19). Every other request waits until the
 *   halt has ended (F17.4).
 * - `why`: the reason a deferred request carries.
 */
export const INBOX_COMMANDS = Object.freeze({
  'task add': { when: 'quiet', touches: () => [] },
  'task approve': { when: 'quiet', touches: (ctx, request) => (request.options.all === true ? loadTasks(ctx).filter((task) => task.status === 'proposed').map((task) => task.id) : request.args) },
  'task reject': { when: 'quiet', touches: (ctx, request) => [firstArg(request)] },
  'task hold': { when: 'quiet', touches: (ctx, request) => [firstArg(request)] },
  'task retry': { when: 'quiet', touches: (ctx, request) => [firstArg(request)] },
  'task drop-check': { when: 'quiet', touches: (ctx, request) => [firstArg(request)] },
  // FLOW.md F15.4: waits while the task's try is in flight, like every command that touches a task.
  'task contract': { when: 'quiet', touches: (ctx, request) => [firstArg(request)] },
  decide: {
    when: (request) => (request.options.apply === true ? 'end' : 'quiet'),
    why: 'a decision with --apply runs a test fix, which the cycle does after its own work',
    touches: (ctx, request) => {
      try {
        const taskId = loadEscalation(ctx, firstArg(request))?.taskId
        return typeof taskId === 'string' ? [taskId] : []
      } catch {
        return []
      }
    },
  },
  'review ack': {
    when: 'quiet',
    besideSuite: false,
    touches: (ctx, request) => (Array.isArray(request.reviewSnapshot)
      ? request.reviewSnapshot.map((item) => item.id)
      : request.options.all === true ? loadTasks(ctx).filter((task) => task.status === 'accepted').map((task) => task.id) : request.args),
  },
  // FLOW.md F7: a try in flight keeps the brief it was given; the next brief carries the change.
  'ruling add': { when: 'quiet', touches: () => [] },
  'ruling adopt': { when: 'quiet', touches: () => [] },
  'ruling reject': { when: 'quiet', touches: () => [] },
  plan: { when: 'end', why: 'the planner runs after the cycle has done its own work', touches: () => [] },
  manager: { when: 'end', why: 'the manager runs after the cycle has done its own work', touches: () => [] },
  // FLOW.md F20: it records a person's "no" and closes a question; nothing the cycle works on.
  'integration discard': { when: 'quiet', touches: () => [] },
  // FLOW.md F19: it puts back what the cycle judges its records against, so never under the cycle's feet; and
  // it is what a halt about an outside change asks for, so a halted cycle applies it too. It ends no halt.
  restore: { when: 'end', why: 'it puts back the records and the branch the cycle reads, so it runs after the cycle has done its own work', touches: () => [], whileHalted: true },
})

/**
 * Where a request stands at a drain point (FLOW.md F1.3). Pure.
 *
 * @param {object} request the record
 * @param {object} situation
 * @param {'boundary' | 'dispatch' | 'end' | 'halted'} situation.during between two steps of the cycle (or
 *   while it verifies), inside its dispatch, at its end, or in a cycle that found the supervisor halted
 * @param {{ has(id: string): boolean }} [situation.inFlight] tasks whose try is in flight
 * @param {boolean} [situation.suiteRunning] the batched suite runs beside dispatch
 * @param {readonly string[]} [situation.touched] `INBOX_COMMANDS[...].touches(ctx, request)`
 * @returns {{ act: 'apply' | 'defer' | 'wait', reason: string | null }} `wait`: left as it is, unrecorded (while
 *   the dispatcher chooses, no drain runs: `inboxTurns`)
 */
export function placement(request, { during, inFlight = new Set(), suiteRunning = false, touched = [] }) {
  const spec = INBOX_COMMANDS[request.command]
  // FLOW.md F17.4, F19: a halted cycle writes nothing for the requests that wait for the halt to end.
  if (during === 'halted') return spec?.whileHalted === true ? { act: 'apply', reason: null } : { act: 'wait', reason: null }
  if (spec === undefined) return { act: 'apply', reason: null }
  if (during === 'end') return { act: 'apply', reason: null }
  const when = typeof spec.when === 'function' ? spec.when(request) : spec.when
  if (when === 'end') return { act: 'defer', reason: spec.why ?? 'runs at the end of the cycle' }
  const busy = touched.find((id) => inFlight.has(id))
  if (busy !== undefined) return { act: 'defer', reason: `task ${busy} is being worked on; this is applied when its try has ended` }
  if (spec.besideSuite === false && suiteRunning) return { act: 'defer', reason: 'the full test suite is running on the accepted work, which it may revert; this is applied when it has finished' }
  return { act: 'apply', reason: null }
}

/**
 * FLOW.md F1.3: turns between the inbox and the parts of the cycle that read the ledger as a whole (the
 * dispatcher choosing what to start, the holds recomputed after a try). They never overlap: a drain does not
 * start while such a section runs (it is tried again at the next look), and a section waits for a drain in
 * progress to end; while one waits (`wanted`), the drain stops after the request it is applying. Sections may
 * overlap one another.
 * @returns {{ drain(work: () => Promise<void>): Promise<boolean>, enter(): Promise<() => void>, exclusive<T>(work: () => Promise<T>): Promise<T>, readonly draining: boolean, readonly wanted: boolean }}
 */
export function inboxTurns() {
  let draining = null
  let sections = 0
  let waiting = 0
  const turns = {
    /** Run `work` as a drain unless a drain or a section is in progress; resolves to whether it ran. */
    async drain(work) {
      if (draining !== null || sections > 0) return false
      let ended
      draining = new Promise((resolve) => { ended = resolve })
      try {
        await work()
        return true
      } finally {
        draining = null
        ended()
      }
    },
    /** Enter a section once no drain is in progress; resolves to the function that leaves it (once). */
    async enter() {
      waiting += 1
      try {
        while (draining !== null) await draining
      } finally {
        waiting -= 1
      }
      sections += 1
      let left = false
      return () => {
        if (left) return
        left = true
        sections -= 1
      }
    },
    /** Run `work` as a section. */
    async exclusive(work) {
      const leave = await turns.enter()
      try {
        return await work()
      } finally {
        leave()
      }
    },
    get draining() {
      return draining !== null
    },
    /** Whether a section waits for the drain in progress (the drain then stops after its current request). */
    get wanted() {
      return waiting > 0
    },
  }
  return turns
}

/**
 * A new request id: `R`, the time in base 36 and random characters.
 * @param {{ clock: { now(): Date } }} ctx
 * @returns {string}
 */
export function newRequestId(ctx) {
  return `R${ctx.clock.now().getTime().toString(36)}-${randomBytes(4).toString('hex')}`
}

/**
 * @param {unknown} value
 * @returns {boolean} whether a client's `--request` id can name a request record
 */
export function isRequestId(value) {
  return typeof value === 'string' && REQUEST_SEGMENT.test(value)
}

/**
 * The record of request `id` as Ratchet sealed it, or null when there is none (FLOW.md F1.5). A record that
 * is not what the manifest says was written outside ratchet: it is never replayed or applied (the next
 * verification halts the supervisor on it).
 * @param {object} ctx
 * @param {string} id
 * @returns {object | null}
 * @throws {RatchetError} `E_INTEGRITY_REQUEST` when the record does not match its seal
 */
export function loadRequest(ctx, id) {
  const file = ctx.paths.request(id)
  if (readTextIfExists(file) === null) return null
  const bytes = ctx.integrity.sealedBytes(file)
  if (bytes === null) {
    throw new RatchetError('E_INTEGRITY_REQUEST', `request ${id} was written or changed outside ratchet; it cannot be trusted, and the supervisor halts on it at its next verification`, { request: id })
  }
  return parseJson(bytes.toString('utf8'), file)
}

/**
 * Settled records, by file, once read: a final state never changes (only the cycle's prune removes the
 * file), so the drain every 500 ms and `status --json` read only the open ones again. A file
 * changed outside ratchet afterwards is the next verification's to find.
 */
const settledRecords = new Map()

/**
 * Every request record that can be read, oldest first; with `open`, only those not settled. A record that
 * does not parse or does not match its seal is left out, with a log line (verification reports it).
 * @param {object} ctx
 * @param {{ open?: boolean }} [options]
 * @returns {object[]}
 */
export function listRequests(ctx, { open = false } = {}) {
  const records = []
  for (const name of listDir(ctx.paths.requestsDir())) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    if (!isRequestId(id)) continue
    const file = ctx.paths.request(id)
    let record = settledRecords.get(file) ?? null
    if (record === null) {
      try {
        record = loadRequest(ctx, id)
      } catch (error) {
        ctx.log('warn', `request ${id} is left alone: ${error.message}`)
        continue
      }
      if (record !== null && FINAL_STATES.includes(record.state)) settledRecords.set(file, record)
    }
    if (record !== null && (!open || !FINAL_STATES.includes(record.state))) records.push(record)
  }
  return records.sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)) || a.id.localeCompare(b.id))
}

/**
 * @param {object} ctx
 * @returns {boolean} whether any request record is on disk (open or settled), so the cycle drains the inbox
 *   even after `commands.inbox` was turned off (FLOW.md F1.5)
 */
export function requestsOnDisk(ctx) {
  return listDir(ctx.paths.requestsDir()).some((name) => name.endsWith('.json'))
}

/**
 * Queue a command (FLOW.md F1.2): write its record unless one with this id exists, and journal
 * `command.queued`. Lock-free: a sealed write under the manifest's mutex.
 *
 * @param {object} ctx
 * @param {{ id: string, command: string, args: string[], options: object, json: boolean, by: string | null, reviewSnapshot?: object[] | null }} request
 * @returns {{ record: object, created: boolean }}
 * @throws {RatchetError} `E_USAGE_REQUEST` when the id names a request for another command
 */
export function queueRequest(ctx, { id, command, args, options, json, by, reviewSnapshot = null }) {
  let created = false
  const record = ctx.integrity.updateJson(ctx.paths.request(id), (current) => {
    if (current !== null) return undefined
    created = true
    return { id, command, args: [...args], options: structuredClone(options), json: json === true, by, queuedAt: ctx.clock.iso(), state: 'queued', reason: null, ...(reviewSnapshot === null ? {} : { reviewSnapshot: structuredClone(reviewSnapshot) }) }
  })
  if (!created && (record.command !== command || JSON.stringify(record.args) !== JSON.stringify(args) || JSON.stringify(record.options) !== JSON.stringify(options))) {
    throw new RatchetError('E_USAGE_REQUEST', `request ${id} was already used for "${record.command} ${record.args.join(' ')}"; give another --request`, { request: id })
  }
  if (created) ctx.journal.append('command.queued', { request: id, command, ...(by === null ? {} : { by }) })
  return { record, created }
}

/**
 * Change a record if it is in one of `from` states (an atomic read-modify-write of the sealed record).
 * @param {object} ctx
 * @param {string} id
 * @param {readonly string[]} from
 * @param {(record: object) => object} change
 * @returns {object | null} the record as written, or null when it was not in one of `from`
 */
function moveRequest(ctx, id, from, change) {
  let moved = false
  const record = ctx.integrity.updateJson(ctx.paths.request(id), (current) => {
    if (current === null || !from.includes(current.state)) return undefined
    moved = true
    return change(current)
  })
  return moved ? record : null
}

/**
 * Mark a waiting request deferred, with the reason, journaled once per reason.
 * @param {object} ctx
 * @param {object} request
 * @param {string} reason
 * @returns {void}
 */
export function deferRequest(ctx, request, reason) {
  if (request.state === 'deferred' && request.reason === reason) return
  const moved = moveRequest(ctx, request.id, ['queued', 'deferred'], (current) => ({ ...current, state: 'deferred', reason }))
  if (moved !== null) ctx.journal.append('command.deferred', { request: request.id, command: request.command, reason })
}

/**
 * Withdraw a request that nobody has started to apply (the waiting command was called off, or
 * `ratchet command withdraw`). A command waiting for it then gives this outcome: exit 5.
 * @param {object} ctx
 * @param {string} id
 * @param {string} reason
 * @param {{ by?: string | null }} [options]
 * @returns {boolean} whether it was withdrawn
 */
export function withdrawRequest(ctx, id, reason, { by = null } = {}) {
  const moved = moveRequest(ctx, id, ['queued', 'deferred'], (current) => ({ ...current, state: 'refused', reason, settledAt: ctx.clock.iso(), outcome: { code: 5, stdout: '', stderr: `ratchet: ${reason}\n` } }))
  if (moved !== null) ctx.journal.append('command.refused', { request: id, command: moved.command, code: 5, reason, ...(by === null ? {} : { by }) })
  return moved !== null
}

/**
 * @param {string} text
 * @returns {string} at most `OUTPUT_MAX_CHARS` characters
 */
function keep(text) {
  return text.length <= OUTPUT_MAX_CHARS ? text : `${text.slice(0, OUTPUT_MAX_CHARS)}\n[cut at ${OUTPUT_MAX_CHARS} characters]\n`
}

/**
 * The first line of a refusal's message on stderr, for the journal.
 * @param {string} stderr
 * @returns {string}
 */
function refusalReason(stderr) {
  const line = stderr.split('\n').find((text) => text.startsWith('ratchet: ')) ?? stderr.split('\n').find((text) => text.trim() !== '') ?? 'refused'
  return line.replace(/^ratchet: /, '').slice(0, 500)
}

/** The journal event that settles a request in each final state. */
const SETTLING_EVENTS = Object.freeze({ applied: 'command.applied', refused: 'command.refused', interrupted: 'command.interrupted' })

/**
 * Settle a request from the journal after its applier died while applying it (see the module comment). Only
 * the events after the claim count (`applyingSeq`, the journal's sequence number then), so an id used again
 * after its old record was removed is never settled from the old one's events.
 * @param {object} ctx
 * @param {object} record in state `applying`
 * @returns {{ state: string, outcome: object, reason: string | null }}
 */
function recovered(ctx, record) {
  const settling = Object.entries(SETTLING_EVENTS)
  let action = null
  for (const event of journalSince(ctx.paths, Number.isInteger(record.applyingSeq) ? record.applyingSeq : 0)) {
    if (event.request !== record.id) continue
    const found = settling.find(([, type]) => type === event.type)
    if (found !== undefined) return { state: found[0], reason: event.reason ?? null, outcome: { code: event.code, stdout: event.stdout ?? '', stderr: event.stderr ?? '' } }
    if (event.type === 'human.action') action = event
  }
  if (action !== null) {
    return { state: 'applied', reason: null, outcome: { code: 0, stdout: '', stderr: `ratchet: request ${record.id} was applied (${action.action}); its output was lost when the supervisor stopped\n` } }
  }
  const reason = `the supervisor stopped while applying request ${record.id} and nothing of it is in the journal: it may be partly applied. Check the ledger before running the command again`
  ctx.journal.append('command.interrupted', { request: record.id, command: record.command, code: EXIT.INTERRUPTED, reason, ...(record.by === null ? {} : { by: record.by }) })
  return { state: 'interrupted', reason, outcome: { code: EXIT.INTERRUPTED, stdout: '', stderr: `ratchet: ${reason}\n` } }
}

/**
 * Apply a request now, under the supervisor lock the caller holds (FLOW.md F1.4): claim it, run it through
 * `apply`, journal `command.applied` or `command.refused` (with the output, so a crash after it loses
 * nothing), then write the outcome into the record. A record already settled is returned as it is; one found
 * `applying` is settled from the journal.
 *
 * @param {object} ctx holding the supervisor lock
 * @param {string} id
 * @param {(record: object) => Promise<{ code: number, stdout: string, stderr: string }>} apply
 * @param {{ fault?: (point: string) => void }} [options] `fault`: the test hook between journal and record
 * @returns {Promise<object | null>} the settled record, or null when there is none
 */
export async function settleRequest(ctx, id, apply, { fault = () => {} } = {}) {
  const current = loadRequest(ctx, id)
  if (current === null || FINAL_STATES.includes(current.state)) return current
  if (current.state === 'applying') {
    const found = recovered(ctx, current)
    return moveRequest(ctx, id, ['applying'], (record) => ({ ...record, ...found, settledAt: ctx.clock.iso() }))
  }
  const claimed = moveRequest(ctx, id, ['queued', 'deferred'], (record) => ({ ...record, state: 'applying', applyingAt: ctx.clock.iso(), applyingSeq: lastJournalSeq(ctx.paths) }))
  if (claimed === null) return loadRequest(ctx, id)
  fault('request-claimed')
  const waitedMs = Math.max(0, ctx.clock.now().getTime() - Date.parse(claimed.queuedAt))
  let result
  try {
    result = await apply(claimed)
  } catch (error) {
    result = { code: 1, stdout: '', stderr: `ratchet: internal error: ${error?.stack ?? error}\n` }
  }
  const outcome = { code: result.code, stdout: keep(result.stdout), stderr: keep(result.stderr) }
  // A command cut short (exit 5: a signal, or the cycle stopping) may have done part of its work.
  const state = outcome.code === 0 ? 'applied' : outcome.code === EXIT.INTERRUPTED ? 'interrupted' : 'refused'
  const reason = state === 'applied' ? null : state === 'interrupted' ? `cut short while it was being applied: it may be partly applied; check the ledger (${refusalReason(outcome.stderr)})` : refusalReason(outcome.stderr)
  const by = claimed.by === null ? {} : { by: claimed.by }
  ctx.journal.append(SETTLING_EVENTS[state], { request: id, command: claimed.command, code: outcome.code, ...(reason === null ? {} : { reason }), waitedMs, ...by, stdout: outcome.stdout, stderr: outcome.stderr })
  fault('request-applied')
  return moveRequest(ctx, id, ['applying'], (record) => ({ ...record, state, reason, settledAt: ctx.clock.iso(), waitedMs, outcome }))
}

/**
 * Remove settled requests older than `KEEP_DAYS` (sealed removals). Called by the cycle at its end.
 * @param {object} ctx
 * @returns {number} how many were removed
 */
export function pruneRequests(ctx) {
  const before = ctx.clock.now().getTime() - KEEP_DAYS * 86_400_000
  let removed = 0
  for (const record of listRequests(ctx)) {
    if (!FINAL_STATES.includes(record.state) || !(Date.parse(record.settledAt ?? record.queuedAt) < before)) continue
    ctx.integrity.remove(ctx.paths.request(record.id))
    settledRecords.delete(ctx.paths.request(record.id))
    removed += 1
  }
  return removed
}

/**
 * The open requests as `status --json` lists them.
 * @param {object} ctx
 * @returns {{ request: string, command: string, state: string, queuedAt: string, by: string | null, reason: string | null }[]}
 */
export function inboxView(ctx) {
  return listRequests(ctx, { open: true }).map((record) => ({ request: record.id, command: record.command, args: record.args, state: record.state, queuedAt: record.queuedAt, by: record.by, reason: record.reason ?? null }))
}
