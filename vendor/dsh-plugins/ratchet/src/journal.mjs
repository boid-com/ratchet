/**
 * The journal of DESIGN.md section 5.4: `journal/journal.jsonl`, one JSON object per line, appended with
 * a single write. Every line has `ts`, `seq` and `type`.
 *
 * - `seq` is a monotonic integer that continues across rotations and process restarts. It is kept in the
 *   integrity manifest's journal entry and assigned inside the manifest's critical section, so two
 *   processes appending at once (a tick and a `ratchet pause`, say) still get distinct, ordered numbers.
 * - When the file exceeds `journal.maxBytes` it is rotated: `journal.1.jsonl` is the newest rotated file,
 *   and at most `journal.keep` rotated files are kept.
 * - The integrity manifest covers the current journal file by byte length and SHA-256 (section 9.6).
 *   Every append goes through `integrity.journalAppend`, which keeps that entry current with a running
 *   hash and the pending protocol.
 */
import { isObject, isPlainObject } from './records.mjs'
import { renameSync } from 'node:fs'
import { exists, fsyncDir, listDir, readTextIfExists, removeFile } from './fsx.mjs'

/**
 * Event types and the fields each requires beyond `ts`, `seq` and `type` (the table of section 5.4).
 * A required field may be `null` (an escalation without a task has `taskId: null`) but must be given.
 */
export const EVENT_FIELDS = Object.freeze({
  'tick.start': ['tick'],
  'tick.idle': ['tick'],
  'tick.end': ['tick'],
  'tick.skipped': ['reason'],
  'tick.error': ['step', 'message'],
  'lock.busy': ['holderPid'],
  halt: ['reason'],
  unhalt: ['action'],
  'human.action': ['action'],
  hold: ['kind'],
  'hold.cleared': ['kind'],
  notice: ['kind'],
  'notice.cleared': ['kind'],
  'operator.restored': ['path', 'setAside'],
  'task.deps': ['taskId', 'added', 'by'],
  'recover.crash': ['taskId', 'attempt'],
  'integrity.violation': ['paths'],
  'task.created': ['taskId', 'origin'],
  'task.contract': ['taskId', 'result'],
  'task.status': ['taskId', 'from', 'to', 'reason'],
  'attempt.start': ['taskId', 'attempt', 'tier', 'runner', 'base'],
  'attempt.kill': ['taskId', 'attempt', 'reason'],
  'attempt.end': ['taskId', 'attempt', 'outcome', 'ended', 'claimedDone'],
  'gate.result': ['taskId', 'attempt', 'result', 'tree'],
  'verify.result': ['taskId', 'attempt', 'decision', 'reproduced'],
  'metric.result': ['taskId', 'attempt', 'result', 'pairs'],
  'integrate.result': ['taskId', 'attempt', 'from', 'to', 'replayed'],
  'audit.result': ['n', 'result'],
  'plan.result': ['n', 'result'],
  'canary.result': ['passed', 'detail'],
  'escalation.open': ['id', 'kind', 'taskId'],
  'escalation.resolved': ['id', 'kind', 'taskId'],
  'budget.block': ['role', 'runner'],
  'goal.met': ['commit'],
  // Sections 11.4 and 11.5.
  'task.edited': ['taskId', 'fields'],
  'task.told': ['taskId', 'guidanceId', 'live'],
  'guidance.briefed': ['taskId', 'attempt', 'guidanceIds'],
  'guidance.delivered': ['taskId', 'attempt', 'guidanceId', 'at', 'via'],
  'guidance.cleared': ['taskId', 'guidanceIds', 'reason'],
})

/**
 * The events of the flow packages (docs/FLOW.md) and the fields each requires, checked by `append` exactly as
 * `EVENT_FIELDS` is. Kept apart from that table, which is DESIGN.md section 5.4's; each package documents its
 * own in FLOW.md and adds one block here. No type is in both maps.
 */
export const FLOW_EVENT_FIELDS = Object.freeze({
  // FLOW.md F1: the command inbox.
  'command.queued': ['request', 'command'],
  'command.applied': ['request', 'command', 'code'],
  'command.deferred': ['request', 'command', 'reason'],
  'command.refused': ['request', 'command', 'code', 'reason'],
  'command.interrupted': ['request', 'command', 'code', 'reason'],
  // FLOW.md F7: rulings as records.
  'ruling.proposed': ['n', 'by'],
  'ruling.adopted': ['n', 'by'],
  'ruling.rejected': ['n', 'by'],
  // FLOW.md F4: the requirement audit.
  'audit.requirements': ['n', 'trigger', 'tip', 'counts', 'unlinked', 'rerun', 'kept', 'refused', 'proposed'],
  'audit.requirements.refused': ['n', 'requirement', 'statements', 'reason'],
  // FL-9 standing jobs (FLOW.md F9.1)
  'job.start': ['id', 'n', 'kind', 'trigger', 'commit'],
  'job.end': ['id', 'n', 'kind', 'trigger', 'commit', 'result', 'ms'],
  'job.skipped': ['id', 'trigger', 'reason'],
  // FL-9 owner feedback (FLOW.md F9.3)
  'feedback.added': ['id', 'on', 'commit', 'image'],
  'feedback.disposed': ['id', 'as', 'by', 'reason'],
  // FLOW.md F3: areas.
  'area.changed': ['revision', 'names', 'by'],
  'task.area': ['taskId', 'area', 'by'],
  // FLOW.md F6: looks.
  'look.result': ['taskId', 'attempt', 'state', 'images'],
  // FLOW.md F8: the flaky ledger and budgets.
  'flaky.recorded': ['id', 'count'],
  'flaky.escalated': ['id', 'count'],
  'flaky.closed': ['id', 'by'],
  'flaky.confirmed': ['id', 'by'],
  'budget.result': ['budget', 'measurement', 'value', 'bound', 'over'],
  'budget.task': ['budget', 'measurement', 'taskId'],
  // FLOW.md F11.7: affected tests in the done gate.
  'selection.failed': ['detail'],
  'selection.miss': ['taskId', 'tests', 'count'],
  // FLOW.md F11.8: a check that is the whole suite.
  'task.lint': ['taskId', 'mode', 'problems'],
  // FLOW.md F12: a plan's claim that the goal is met.
  'plan.claim': ['n', 'decision', 'gaps', 'handback', 'audit'],
  'escalation.amended': ['id', 'kind'],
  // FLOW.md F13.3: a reviewer still running after its last word, stopped.
  'run.lingered': ['role', 'runner', 'taskId', 'attempt', 'seconds'],
  // FLOW.md F14.3: links from accepted work to requirements.
  'requirement.linked': ['n', 'taskId', 'requirement', 'statements', 'by'],
  'requirement.link.refused': ['taskId', 'requirement', 'reason', 'by'],
  'requirement.unlinked': ['n', 'taskId', 'requirement', 'by'],
  // FLOW.md F15: foreign work on the integration branch, missing check files, contracts given later.
  'integration.accepted': ['from', 'to', 'commits', 'by'],
  'check.found': ['taskId', 'paths', 'commit'],
  'task.contract.given': ['taskId', 'commit', 'files', 'by'],
  // FLOW.md F16: a plan whose tasks the contract gate refused.
  'plan.refused': ['n', 'count', 'roots', 'dependents'],
  // FLOW.md F17.4: a halt that lasts, reported once a period.
  'halt.reported': ['reason', 'since'],
  // FLOW.md F17.1: the integration branch moved outside ratchet, put back to its sealed tip.
  'integration.restored': ['from', 'to', 'kept'],
  'integration.discarded': ['ref', 'commit', 'deleted'],
  // FLOW.md F17.4: nothing moved for notify.stallMinutes while tasks are ready.
  'run.stalled': ['since', 'ready', 'holds'],
  // FLOW.md F21: a runner whose provider stopped serving, its fallback, and its return.
  'runner.unavailable': ['runner', 'role', 'cause', 'until'],
  'runner.available': ['runner', 'since'],
  'runner.fallback': ['role', 'from', 'to', 'until'],
  'runner.restored': ['role', 'runner', 'from'],
  // DESIGN.md 7.10 (RR-6): tests a batched run found failing on one run and not on another of the same code.
  'suite.flaky': ['n', 'commit', 'how', 'tests'],
  // FLOW.md F22: the manager's park defers a ready task to its next review.
  'task.parked': ['taskId', 'until', 'reason'],
  'task.unparked': ['taskId'],
  // FLOW.md F23: a trespassing call the worker's runner refused before it ran.
  'trespass.refused': ['role', 'runner', 'taskId', 'attempt', 'patterns', 'detail'],
  // Declared regression-test migrations and explicit operator reconciliation.
  'test-migration.validated': ['state', 'candidate', 'baseline', 'anchor', 'configSha256', 'discoverySha256', 'manifests'],
  'test-migration.reconcile-requested': ['by', 'from', 'to', 'disabled', 'retired', 'enrolled', 'commit'],
  'test-migration.reconciled': ['by', 'from', 'to', 'disabled', 'retired', 'enrolled', 'commit', 'discoverySha256'],
  // FLOW.md F24: a command only a person may run, refused to an agent.
  'vouch.refused': ['command', 'agent'],
  // Project initiation delegates operator decisions; retain their identity and authority.
  'authorization.used': ['command', 'agent', 'mode'],
})

/**
 * The events of the quality packages (docs/QUALITY.md) and the fields each requires, checked by `append` as the
 * two tables above are (NX-12: before, none was in a table, so their fields were never checked). No type is in two
 * maps.
 */
export const QUALITY_EVENT_FIELDS = Object.freeze({
  // QUALITY.md Q4: one run of the full suite, and how long it took.
  'suite.measured': ['commit', 'state', 'ms', 'passCount'],
  // QUALITY.md Q3, Q5, Q6: the steward's measurements, the tasks it made, and each of its runs.
  'health.measured': ['commit', 'files', 'lines', 'duplicatedLines', 'oversize', 'clones'],
  'protection.measured': ['path', 'commit', 'state', 'score'],
  'steward.task': ['taskId', 'kind', 'key', 'profile', 'admitted', 'result'],
  'steward.result': ['commit', 'findings', 'minted', 'skipped'],
  // QUALITY.md Q10: a finding that became a follow-up task.
  'task.deferred': ['taskId', 'followUp'],
  // QUALITY.md Q13: an accepted change's check measured for teeth.
  'task.teeth': ['taskId', 'state', 'score'],
})

const EVENT_TYPE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/
const ROTATED_NAME = /^journal\.([1-9]\d*)\.jsonl$/
const RESERVED_FIELDS = ['ts', 'seq', 'type']

/**
 * The numbers of the rotated journal files that exist, lowest (newest) first.
 * @param {{ journalDir(): string }} paths
 * @returns {number[]}
 */
function rotatedNumbers(paths) {
  return listDir(paths.journalDir())
    .map((name) => ROTATED_NAME.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b)
}

/**
 * The journal files that exist, oldest first: the rotated files from the highest number down, then the
 * current file.
 * @param {{ journalDir(): string, journal(): string, journalRotated(n: number): string }} paths `ctx.paths`
 * @returns {string[]} absolute paths
 */
export function journalFiles(paths) {
  const files = rotatedNumbers(paths).reverse().map((n) => paths.journalRotated(n))
  if (exists(paths.journal())) files.push(paths.journal())
  return files
}

/**
 * Parse the lines of one journal file.
 * @param {string} text
 * @returns {{ events: object[], malformed: number }} `malformed` counts non-empty lines that are not a
 *   JSON object (a torn write, or tampering; the integrity check is what reports the latter)
 */
function parseLines(text) {
  const events = []
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value = JSON.parse(line)
      if (isObject(value)) events.push(value)
      else malformed += 1
    } catch {
      malformed += 1
    }
  }
  return { events, malformed }
}

/** Keep at most one parsed rotation alive when a reader only needs a page or a cursor. */
function* segments(paths, newestFirst = false) {
  const files = journalFiles(paths)
  if (newestFirst) files.reverse()
  for (const file of files) {
    const text = readTextIfExists(file)
    if (text !== null) yield parseLines(text)
  }
}

/**
 * A bounded journal page. The cursor reports the highest sequence in all files,
 * even if later events do not match the requested types.
 * @param {object} paths
 * @param {{ since: number, limit: number, types?: string[] }} options
 * @returns {{ events: object[], next: number | null, last: number }}
 */
export function journalPage(paths, { since, limit, types = [] }) {
  const matches = new Set(types)
  const events = []
  let last = 0
  let next = null
  for (const segment of segments(paths)) {
    for (const event of segment.events) {
      if (!Number.isInteger(event.seq)) continue
      last = Math.max(last, event.seq)
      if (next !== null || event.seq <= since || (matches.size > 0 && !matches.has(event.type))) continue
      if (events.length < limit) events.push(event)
      else next = events.at(-1).seq
    }
  }
  return { events, next, last }
}

/**
 * Read every journal event in order, oldest first, across the rotated files and the current one.
 * @param {{ journalDir(): string, journal(): string, journalRotated(n: number): string }} paths `ctx.paths`
 * @returns {{ events: object[], malformed: number }}
 */
export function readJournal(paths) {
  const events = []
  let malformed = 0
  for (const parsed of segments(paths)) {
    malformed += parsed.malformed
    for (const event of parsed.events) events.push(event)
  }
  return { events, malformed }
}

/**
 * The events after sequence number `seq`, oldest first, reading the files from the newest back only as far
 * as needed.
 * @param {{ journalDir(): string, journal(): string, journalRotated(n: number): string }} paths `ctx.paths`
 * @param {number} seq
 * @returns {object[]}
 */
export function journalSince(paths, seq) {
  const found = []
  for (const { events } of segments(paths, true)) {
    found.push(events.filter((event) => Number.isInteger(event.seq) && event.seq > seq))
    if (events.some((event) => Number.isInteger(event.seq) && event.seq <= seq)) break
  }
  return found.reverse().flat()
}

/**
 * The `seq` of the last event on disk, looking at the current file first and then at the rotated files
 * from the newest; 0 when no file holds an event. Used to re-derive the sequence when the manifest does
 * not carry it (`ratchet trust` on a hand-repaired state directory).
 * @param {{ journalDir(): string, journal(): string, journalRotated(n: number): string }} paths `ctx.paths`
 * @returns {number}
 */
export function lastJournalSeq(paths) {
  for (const { events } of segments(paths, true)) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (Number.isInteger(events[i].seq) && events[i].seq >= 0) return events[i].seq
    }
  }
  return 0
}

/**
 * Rotate the journal files: every rotated file moves up one number, files that would exceed `keep` are
 * removed, and the current file becomes `journal.1.jsonl` (or is removed when `keep` is 0). Called by
 * the integrity manifest inside its critical section, after it recorded the pending journal entry.
 * @param {{ journalDir(): string, journal(): string, journalRotated(n: number): string }} paths
 * @param {number} keep
 * @returns {void}
 */
function rotateFiles(paths, keep) {
  for (const n of rotatedNumbers(paths).reverse()) {
    if (n + 1 > keep) removeFile(paths.journalRotated(n))
    else renameSync(paths.journalRotated(n), paths.journalRotated(n + 1))
  }
  if (keep >= 1) renameSync(paths.journal(), paths.journalRotated(1))
  else removeFile(paths.journal())
  fsyncDir(paths.journalDir())
}

/**
 * Build the journal of one project. This is `ctx.journal`.
 *
 * - `append(type, fields)` appends one event `{ ts, seq, type, ...fields }` with a single write and
 *   returns it as stored. For a type listed in section 5.4 the required fields must be present. It is
 *   synchronous, and safe to call from a process that does not hold the supervisor lock.
 * - `read()` returns every event in order, oldest first, across rotations.
 *
 * @param {object} options
 * @param {object} options.paths `ctx.paths`
 * @param {{ journalAppend(makeLine: (seq: number) => string, options: object): object }} options.integrity `ctx.integrity`
 * @param {{ iso(): string }} options.clock `ctx.clock`
 * @param {number} [options.maxBytes] `journal.maxBytes` (default 5000000)
 * @param {number} [options.keep] `journal.keep` (default 5)
 * @param {(level: string, message: string) => void} [options.log]
 * @returns {Readonly<{ append(type: string, fields?: object): object, read(): object[] }>}
 */
export function createJournal({ paths, integrity, clock, maxBytes = 5_000_000, keep = 5, log = () => {} }) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new TypeError('createJournal: maxBytes must be a positive integer')
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError('createJournal: keep must be a non-negative integer')

  function append(type, fields = {}) {
    if (typeof type !== 'string' || !EVENT_TYPE.test(type)) throw new TypeError(`journal: invalid event type: ${JSON.stringify(type)}`)
    if (!isPlainObject(fields)) throw new TypeError(`journal: the fields of ${type} must be a plain object`)
    for (const name of RESERVED_FIELDS) {
      if (Object.hasOwn(fields, name)) throw new TypeError(`journal: ${type} must not set the reserved field ${name}`)
    }
    for (const name of EVENT_FIELDS[type] ?? FLOW_EVENT_FIELDS[type] ?? QUALITY_EVENT_FIELDS[type] ?? []) {
      if (fields[name] === undefined) throw new TypeError(`journal: event ${type} requires the field ${name}`)
    }
    let stored = null
    integrity.journalAppend(
      (seq) => {
        stored = JSON.stringify({ ts: clock.iso(), seq, type, ...fields })
        return `${stored}\n`
      },
      { rotateAbove: maxBytes, rotate: () => rotateFiles(paths, keep) },
    )
    return JSON.parse(stored)
  }

  function read() {
    const { events, malformed } = readJournal(paths)
    if (malformed > 0) log('warn', `the journal holds ${malformed} line(s) that are not JSON objects; they were skipped`)
    return events
  }

  return Object.freeze({ append, read })
}
