// FLOW.md F21: a provider that stops serving a runner (out of credits, a usage or rate limit, overloaded, an
// expired login) is recognised, the call it cost is given back, and the runner waits until its stated reset time
// or a back-off; with `runners.<name>.fallback` another runner the owner listed serves meanwhile (F21.4).
//
// Recognition needs two signals: the run ended abnormally (never a normal end and never a kill), and one of the
// last lines of the runner's own error output (or, for a run with no tool call, of its final text) is a limit
// message its CLI prints. The messages are anchored lines and error types, never a bare status code or phrase,
// so a model's answer about rate limiting or a test log that prints "HTTP 429" is not the provider's.
import { isObject } from './records.mjs'
import { notify, openEscalation, resolveEscalation } from './escalations.mjs'
import { loadState, updateState } from './state.mjs'

/**
 * The limit messages of a CLI, each with the cause it means (F21.1): the lines the CLI itself prints, anchored at
 * the start of a line, and the Anthropic API's error types in its error JSON.
 */
// The CLIs print typographic apostrophes as well as plain ones (Codex's "You’ve hit your usage limit", 29 Nov).
const CLAUDE_CODE = Object.freeze([
  { cause: 'credits', pattern: /^\s*You['’]re out of (?:usage )?credits\b|Your credit balance is too low to access the (?:Anthropic|Claude) API/im },
  { cause: 'usage', pattern: /^\s*Claude AI usage limit reached\b|^\s*(?:5-hour|weekly|opus weekly) limit reached\b/im },
  // F21.1: a model-named limit, the line Claude Code prints when one model's quota is out: "You've hit your
  // Fable limit · resets Dec 5, 5am (Asia/Jakarta)" (1 Dec). Read as a refusal until this line was known, which
  // cost a 5-minute back-off and a `refused` cause where the provider had stated its reset.
  { cause: 'usage', pattern: /^\s*You['’]ve hit your [\w .'-]*\blimit\b/im },
  { cause: 'rate', pattern: /"type"\s*:\s*"rate_limit_error"/ },
  { cause: 'overload', pattern: /"type"\s*:\s*"overloaded_error"/ },
  // RR-5: "Failed to authenticate: OAuth session expired and could not be refreshed" (Claude Code 2.1, 29 Nov).
  { cause: 'login', pattern: /"type"\s*:\s*"authentication_error"|^\s*Invalid API key · Please run \/login\b|^\s*OAuth (?:token|session) (?:has )?expired\b|^\s*Failed to authenticate\b/im },
])
/** Codex's own lines: its usage message, and its `ERROR:` lines (after an optional `[timestamp]`). */
const CODEX_ERROR = String.raw`^\s*(?:\[[^\]\n]*\]\s*)?ERROR:[^\n]*`
const CODEX = Object.freeze([
  { cause: 'usage', pattern: /^\s*(?:\[[^\]\n]*\]\s*)?(?:ERROR:\s*)?You['’]ve hit your usage limit\b/im },
  { cause: 'credits', pattern: new RegExp(`${CODEX_ERROR}\\binsufficient_quota\\b`, 'im') },
  { cause: 'rate', pattern: new RegExp(`${CODEX_ERROR}(?:exceeded retry limit, last status: 429\\b|\\brate_limit_exceeded\\b)`, 'im') },
  { cause: 'login', pattern: new RegExp(`${CODEX_ERROR}(?:401 Unauthorized\\b|\\bnot logged in\\b)`, 'im') },
])

/** The limit messages each runner preset knows: a `command` runner usually wraps one of these CLIs. */
export const LIMIT_MESSAGES = Object.freeze({ claude: CLAUDE_CODE, command: Object.freeze([...CLAUDE_CODE, ...CODEX]), dsh: Object.freeze([]) })

const MINUTE_MS = 60_000
const BACKOFF_FIRST_MS = 5 * MINUTE_MS
const BACKOFF_MAX_MS = 60 * MINUTE_MS
/** A stated reset further away than this is not believed; the back-off applies (a misread date). */
const RESET_HORIZON_MS = 7 * 24 * 60 * MINUTE_MS
/** F21.4: a runner that fell back stays on its fallback at least this long before the primary is tried again. */
export const MIN_FALLBACK_STAY_MS = 15 * MINUTE_MS
const MESSAGE_CHARS = 300
/** F21.1: only the last lines of an output are read: where a CLI that stops prints why. */
const LAST_LINES = 5
/**
 * F21.2: a runner refused this many times in a row, with no reset time stated, is put to a person once (an
 * `infra` question): a limit that never ends may be no limit at all. The runner keeps waiting meanwhile.
 */
export const ASK_AFTER_FAILURES = 4

/**
 * The limit patterns of a runner: its preset's, and `limitMessages` it adds (regular expressions, cause `usage`).
 * @param {{ preset?: string, limitMessages?: readonly string[] } | undefined} runner
 * @returns {{ cause: string, pattern: RegExp }[]}
 */
function patternsOf(runner) {
  const own = (runner?.limitMessages ?? []).map((source) => ({ cause: 'usage', pattern: new RegExp(source, 'i') }))
  return [...(LIMIT_MESSAGES[runner?.preset] ?? []), ...own]
}

/**
 * A reset time the message states, when it is one: Claude Code's `usage limit reached|<epoch>`, or "try again
 * at …" / "resets …" followed by a date Date.parse reads. Null when none, or when it is not in the next week.
 * @param {string} text
 * @param {number} now ms
 * @returns {number | null} ms
 */
export function statedReset(text, now) {
  const epoch = /usage limit reached\|(\d{10,13})/i.exec(text)
  let at = epoch === null ? NaN : Number(epoch[1]) * (epoch[1].length === 10 ? 1000 : 1)
  if (!Number.isFinite(at)) {
    const said = /(?:try again|resets?|reset)\s+(?:(?:at|after|on)\s+)?([^\n.]+(?:\.\d+)?)/i.exec(text)
    if (said !== null) at = parseStatedDate(said[1], now)
  }
  return Number.isFinite(at) && at > now && at - now <= RESET_HORIZON_MS ? at : null
}

/**
 * A date a CLI stated in words, read in the host's zone: Codex's "Jan 1st, 2031 1:00 AM" and Claude Code's terse
 * "Dec 5, 5am (Asia/Jakarta)" — the ordinal dropped, a bare clock widened to "5:00 AM", the zone label in
 * parentheses dropped (the CLI speaks the machine's zone), and a date with no year stamped with this year from
 * the clock (the parser's own default is 2001), rolled to next year's when that moment has passed.
 * @param {string} stated the words after "resets" / "try again at"
 * @param {number} now ms, for the year of a date that states none
 * @returns {number} ms, NaN when the words are not a date
 */
function parseStatedDate(stated, now) {
  const cleaned = stated.replace(/(\d+)(?:st|nd|rd|th)\b/g, '$1').replace(/\s*\([^)]*\)\s*$/, '').trim()
  const clocked = cleaned.replace(/\b(\d{1,2})\s*([ap])\.?m\.?(?=\s|$)/gi, (_all, hour, meridiem) => `${hour}:00 ${meridiem.toUpperCase()}M`)
  const at = Date.parse(clocked)
  if (!Number.isFinite(at) || /\b20\d\d\b/.test(clocked) || at >= now) return at
  const statedYear = new Date(at)
  statedYear.setFullYear(new Date(now).getFullYear())
  if (statedYear.getTime() < now) statedYear.setFullYear(statedYear.getFullYear() + 1)
  return statedYear.getTime()
}

/**
 * F21.1: whether a run stopped because its provider stopped serving. Null for a normal end, a kill, or an
 * abnormal end with no limit message of the runner's preset in the last lines of its own error output
 * (`stderrTail`, the runner-level `errors`), or, for a run with no tool call, of its final text.
 * @param {{ preset?: string, limitMessages?: readonly string[] } | undefined} runner the runner's configuration
 * @param {{ ended: string, toolCalls?: number, stderrTail?: string, errors?: readonly string[], finalText?: string } | null} run
 * @param {number} now ms
 * @returns {{ cause: string, message: string, reset: number | null } | null}
 */
export function providerLimit(runner, run, now) {
  if (run === null || run === undefined || run.ended !== 'abnormal') return null
  const last = (text) => (typeof text === 'string' ? text.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '').slice(-LAST_LINES).join('\n') : '')
  const texts = [last(run.stderrTail), ...(run.errors ?? []).slice(-LAST_LINES).map(last), (run.toolCalls ?? 0) === 0 ? last(run.finalText) : '']
  for (const text of texts) {
    if (text === '') continue
    for (const { cause, pattern } of patternsOf(runner)) {
      const found = pattern.exec(text)
      if (found === null) continue
      const line = text.split('\n').find((candidate) => pattern.test(candidate)) ?? found[0]
      return { cause, message: line.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_CHARS), reset: statedReset(text, now) }
    }
  }
  return null
}

/**
 * F21.7: a refusal in words Ratchet does not know. A CLI rewords its messages between versions (Claude Code's
 * "Failed to authenticate: OAuth session expired …" and Codex's typographic apostrophe, both on 29 Nov 2026), and
 * until `LIMIT_MESSAGES` knows the new line every refused call reads as a broken role run: each review was
 * undetermined, each change waited on a reviewer that could not answer, and seven questions went to a person.
 *
 * Without known words the evidence is the repetition: `REFUSALS_IN_A_ROW` runs of the runner in a row that each
 * ended abnormally within `REFUSAL_SECONDS`, with no tool call, and with the same last line (digits aside), for at
 * least two different calls (a role and its task or attempt). A model doing the work is neither that fast nor that
 * alike for different work; one call that fails the same way three times (a prompt the CLI refuses) is not enough.
 * Nothing is matched against the model's words: only the shape of the runs.
 */
export const REFUSAL_SECONDS = 30
export const REFUSALS_IN_A_ROW = 3
const SIGNATURE_CHARS = 200

/**
 * The last line a run that may be a refusal printed, normalized for comparison; null for a run that is not one.
 * @param {{ ended: string, ms?: number, toolCalls?: number, stderrTail?: string, errors?: readonly string[], finalText?: string } | null} run
 * @returns {{ signature: string, line: string } | null}
 */
export function refusalSignature(run) {
  if (run === null || run === undefined || run.ended !== 'abnormal' || (run.toolCalls ?? 0) > 0) return null
  if (!Number.isFinite(run.ms) || run.ms > REFUSAL_SECONDS * 1000) return null
  const lastLine = (text) => (typeof text === 'string' ? text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1) ?? '' : '')
  const line = lastLine(run.stderrTail) || (run.errors ?? []).map(lastLine).filter((text) => text !== '').at(-1) || lastLine(run.finalText)
  if (line === '') return null
  return { signature: line.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').slice(0, SIGNATURE_CHARS), line: line.replace(/\s+/g, ' ').slice(0, MESSAGE_CHARS) }
}

/**
 * The refusal records of `state.refusals`, by runner (F21.7).
 * @param {object | null | undefined} state
 * @returns {Record<string, { signature: string, line: string, count: number, subjects: string[], since: string }>}
 */
export function refusalRecords(state) {
  return isObject(state?.refusals) ? state.refusals : {}
}

/**
 * F21.1 and F21.7: why a runner's run stopped, when its provider stopped serving: its CLI's own limit message
 * (`providerLimit`), else a refusal shown by repetition. Every run of the runner moves its refusal record: a run that
 * may be a refusal adds to it (or starts it, when its last line differs), any other run ends it.
 * @param {object} ctx
 * @param {{ runner: string, run: object | null, subject: string, state?: object | null }} options `subject`: the
 *   call, so that one call failing again is told from different calls failing alike
 * @returns {{ cause: string, message: string, reset: number | null } | null}
 */
export function recognizeRefusal(ctx, { runner, run, subject, state = null }) {
  if (run === null || run === undefined) return null
  const known = providerLimit(ctx.config.runners[runner], run, ctx.clock.now().getTime())
  const refusal = known === null ? refusalSignature(run) : null
  // Read from the file: another call may have written a record since the caller's copy was read.
  const before = refusalRecords(loadState(ctx))[runner] ?? null
  if (refusal === null && before === null) return known
  let record = null
  const written = updateState(ctx, (current) => {
    const records = { ...refusalRecords(current) }
    const stored = records[runner] ?? null
    if (refusal === null) delete records[runner]
    else if (stored !== null && stored.signature === refusal.signature) {
      record = { ...stored, line: refusal.line, count: stored.count + 1, subjects: [...new Set([...stored.subjects, subject])].slice(-REFUSALS_IN_A_ROW) }
      records[runner] = record
    } else {
      record = { signature: refusal.signature, line: refusal.line, count: 1, subjects: [subject], since: ctx.clock.iso() }
      records[runner] = record
    }
    if (Object.keys(records).length === 0) delete current.refusals
    else current.refusals = records
  })
  if (state !== null && state !== undefined) {
    if (written.refusals === undefined) delete state.refusals
    else state.refusals = written.refusals
  }
  if (known !== null) return known
  if (record === null || record.count < REFUSALS_IN_A_ROW || record.subjects.length < 2) return null
  return { cause: 'refused', message: `${record.count} runs in a row ended within ${REFUSAL_SECONDS} s with no tool call, each saying: ${record.line}`, reset: null }
}

/**
 * The unavailability records of `state.providers`, by runner (F21.2).
 * @param {object | null | undefined} state
 * @returns {Record<string, { since: string, until: string, cause: string, message: string, role: string, failures: number, fallback?: string | null }>}
 */
export function providerRecords(state) {
  return isObject(state?.providers) ? state.providers : {}
}

/**
 * Whether a runner may be called now: no record, or its `until` has passed (F21.2).
 * @param {object} ctx
 * @param {object | null} state
 * @param {string} runner
 * @returns {{ available: boolean, record: object | null }}
 */
export function availability(ctx, state, runner) {
  const record = providerRecords(state ?? loadState(ctx))[runner] ?? null
  if (record === null) return { available: true, record: null }
  const until = Date.parse(record.until)
  return { available: !(Number.isFinite(until) && until > ctx.clock.now().getTime()), record }
}

/** The back-off after the n-th unavailable call in a row: 5 minutes, doubling, at most an hour. */
export function backoffMs(failures) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, failures - 1))
}

/**
 * Record that a runner's provider stopped serving (F21.2): until the stated reset, else the back-off, and for a
 * runner with a `fallback` list at least `MIN_FALLBACK_STAY_MS`, so a run does not flap. A new episode is
 * journaled once (`runner.unavailable`) and told once through `notify.cmd`; a further failure in the same
 * episode only moves `until`.
 * @param {object} ctx
 * @param {{ runner: string, role: string, limit: { cause: string, message: string, reset: number | null }, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<object>} the record as written
 */
export async function noteUnavailable(ctx, { runner, role, limit, state = null, signal = null }) {
  const now = ctx.clock.now().getTime()
  const fallbacks = ctx.config.runners[runner]?.fallback ?? []
  let record = null
  let fresh = false
  const written = updateState(ctx, (current) => {
    const records = { ...providerRecords(current) }
    const before = records[runner] ?? null
    const failures = (before?.failures ?? 0) + 1
    let until = limit.reset ?? now + backoffMs(failures)
    if (fallbacks.length > 0) until = Math.max(until, now + MIN_FALLBACK_STAY_MS)
    fresh = before === null
    record = {
      since: before?.since ?? new Date(now).toISOString(), until: new Date(until).toISOString(), cause: limit.cause,
      message: limit.message, role, failures, ...(typeof before?.fallback === 'string' ? { fallback: before.fallback } : {}),
      ...(typeof before?.asked === 'string' ? { asked: before.asked } : {}),
    }
    records[runner] = record
    current.providers = records
  })
  if (state !== null && state !== undefined) state.providers = written.providers
  if (fresh) {
    ctx.journal.append('runner.unavailable', { runner, role, cause: limit.cause, until: record.until, message: limit.message })
    const meanwhile = fallbacks.length === 0 ? 'nothing is asked of it until then' : `its fallback (${fallbacks.join(', ')}) serves meanwhile when one is free`
    await notify(ctx, { event: 'runner.unavailable', message: `The ${role}'s runner ${runner} cannot be used (${limit.cause}: ${limit.message}). Ratchet tries it again at ${record.until}; ${meanwhile}.`, signal })
  }
  // F21.2: a limit that never ends and never says when may be no limit at all: a person is asked, once.
  if (limit.reset === null && record.failures >= ASK_AFTER_FAILURES && record.asked === undefined) {
    const question = await openEscalation(ctx, {
      kind: 'infra',
      taskId: null,
      question: `The ${role}'s runner ${runner} was refused ${record.failures} times in a row since ${record.since}, each time with what reads as its provider's limit (${limit.cause}: ${limit.message}), and the provider named no time it resets. Is its account, login or configuration right?`,
      recommendation: `If the provider is out (credits, a usage limit), nothing is needed: Ratchet tries ${runner} again by itself, at most hourly, and charges nothing meanwhile; a fallback in runners.${runner}.fallback would serve meanwhile. If it is not, repair the runner. This question closes by itself when ${runner} serves again.`,
      context: { provider: runner, role, cause: limit.cause, message: limit.message, since: record.since, failures: record.failures },
      signal,
    })
    const written = updateState(ctx, (current) => {
      const records = { ...providerRecords(current) }
      if (records[runner] !== undefined) records[runner] = { ...records[runner], asked: question.id }
      current.providers = records
    })
    if (state !== null && state !== undefined) state.providers = written.providers
    record = { ...record, asked: question.id }
  }
  return record
}

/**
 * Record that a fallback serves in place of an unavailable runner (F21.4): `runner.fallback` once per switch,
 * and one notice. A later call on the same fallback in the same episode records nothing.
 * @param {object} ctx
 * @param {{ role: string, from: string, to: string, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<boolean>} whether this call switched
 */
export async function noteFallback(ctx, { role, from, to, state = null, signal = null }) {
  let switched = null
  const written = updateState(ctx, (current) => {
    const records = { ...providerRecords(current) }
    const record = records[from] ?? null
    if (record === null || record.fallback === to) return
    switched = { ...record, fallback: to }
    records[from] = switched
    current.providers = records
  })
  if (state !== null && state !== undefined) state.providers = written.providers
  if (switched === null) return false
  ctx.journal.append('runner.fallback', { role, from, to, cause: switched.cause, until: switched.until })
  await notify(ctx, { event: 'runner.fallback', message: `The ${role} runs on ${to} while ${from} cannot be used (${switched.cause}); ${from} is tried again at ${switched.until}.`, signal })
  return true
}

/**
 * Record that a runner served again: its record goes, `runner.available` is journaled (and `runner.restored`
 * when a fallback had served in its place, F21.4). Nothing happens when it had no record.
 * @param {object} ctx
 * @param {{ runner: string, role: string, state?: object | null }} options
 * @returns {boolean} whether a record was closed
 */
export function noteAvailable(ctx, { runner, role, state = null }) {
  if (providerRecords(state ?? loadState(ctx))[runner] === undefined) return false
  let closed = null
  const written = updateState(ctx, (current) => {
    const records = { ...providerRecords(current) }
    closed = records[runner] ?? null
    delete records[runner]
    if (Object.keys(records).length === 0) delete current.providers
    else current.providers = records
  })
  if (state !== null && state !== undefined) {
    if (written.providers === undefined) delete state.providers
    else state.providers = written.providers
  }
  if (closed === null) return false
  ctx.journal.append('runner.available', { runner, since: closed.since, failures: closed.failures })
  if (typeof closed.asked === 'string') {
    try {
      resolveEscalation(ctx, closed.asked, { answer: `Resolved by ratchet: ${runner} served again.`, by: 'ratchet' })
    } catch (error) {
      // A person may have answered or closed it already.
      if (error?.code !== 'E_NOT_FOUND_ESCALATION' && error?.code !== 'E_USAGE_ESCALATION_RESOLVED') throw error
    }
  }
  if (typeof closed.fallback === 'string') ctx.journal.append('runner.restored', { role, runner, from: closed.fallback })
  return true
}

/**
 * The runner to call for a role (F21.4): the configured one when it is available, else the first runner of its
 * `fallback` list that is available and not excluded (a reviewer's independence), else null (every runner of
 * the chain is out: the caller waits, uncharged).
 * @param {object} ctx
 * @param {object | null} state
 * @param {string} runner the configured runner
 * @param {{ exclude?: (name: string) => boolean }} [options]
 * @returns {{ runner: string | null, fallback: boolean, waiting: object | null }} `waiting`: the primary's record
 */
export function chooseRunner(ctx, state, runner, { exclude = () => false } = {}) {
  const current = state ?? loadState(ctx)
  const primary = availability(ctx, current, runner)
  if (primary.available) return { runner, fallback: false, waiting: null }
  for (const name of ctx.config.runners[runner]?.fallback ?? []) {
    if (name === runner || exclude(name) || ctx.config.runners[name] === undefined) continue
    if (availability(ctx, current, name).available) return { runner: name, fallback: true, waiting: primary.record }
  }
  return { runner: null, fallback: false, waiting: primary.record }
}
