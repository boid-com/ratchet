import { diagnosticSignature } from './diagnosis.mjs'
import { acquireResourceLease } from './resources.mjs'
/**
 * Run monitors (DESIGN.md section 9.4): the stop rules that watch a running runner and ask for it to be
 * killed.
 *
 * | Monitor | Trigger | Kill reason |
 * |---|---|---|
 * | Identical calls | the same tool call (name plus canonical JSON of its arguments) seen `identicalCallKillAt` times since the working directory's content hash last changed (roles other than worker: in this run) | `loop` |
 * | Identical errors | the same tool error signature (tool name plus the first 200 characters of the error text, digits collapsed) seen `identicalErrorKillAt` times since the content hash last changed, consecutive or not | `error-loop` |
 * | Stall | the content hash has not changed for `stallSeconds` (workers only) | `stall` |
 * | Silence | no bytes on stdout or stderr for the silence limit, not counting time with a tool call outstanding | `silence` |
 * | Time | the time limit elapsed | `timeout` |
 * | Halt | the `HALT` sentinel appeared | `halt` |
 * | Cancel | the operator cancelled this try (`cancel/<task>.json`, section 11.9) | `cancel` |
 * | Trespass | a tool call's arguments name the state directory, the project repository, `/.ratchet` or `heldout` (every role; `monitor.trespass`, default true); where the runner refuses such a call itself, only a second one, or one that ran | `trespass` |
 *
 * A limit of 0 switches its monitor off (the time limit cannot be 0).
 *
 * No runner preset stops an agent from reading files outside its directory (docs/dsh-api/sandbox.md section
 * 1), so a tool call that names the supervisor's records or the user's repository is taken as the attempt to
 * read them. A role whose runner refuses such a call before it runs (FLOW.md F23: ratchet-gate in a `dsh`
 * worker, the PreToolUse hook in every `claude` role) is let off once: the monitor holds its first trespassing
 * call until the call's result shows the refusal, and kills when the result shows that the call ran, or at
 * a second trespassing call. Any other run is stopped at the first. A path the agent builds indirectly
 * (`cd ..`, a variable, a glob, a script it wrote) is seen by neither.
 *
 * `createMonitor` is the logic alone: it is fed normalized events, output notifications and polls, reads
 * time from an injected clock and the content hash from an injected function, and calls `onKill` once.
 * `runMonitored` wires it to a real runner: the project clock, a git tree hash of the working directory,
 * the `HALT` sentinel, the trespass patterns of the project, and a poll every `monitor.pollSeconds`.
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { exists } from './fsx.mjs'
import { AFTER_FINAL, startRunner } from './runners.mjs'
import { afterFinalSeconds } from './agent-commands.mjs'
import { hiddenPattern, isTrespassRefusal, markerPatterns, trespassEnabled, trespassMatcher } from './trespass.mjs'

export { TRESPASS_MARKERS, trespassEnabled, trespassMatcher } from './trespass.mjs'

/** Kill reasons a monitor can give. */
export const KILL_REASONS = Object.freeze(['loop', 'error-loop', 'stall', 'silence', 'timeout', 'halt', 'trespass', 'cancel'])

/** Characters of an error text that are part of its signature. */
const SIGNATURE_CHARS = 200
/** Characters of a repeated call's arguments quoted in a kill detail. */
const DETAIL_CHARS = 300
/** The longest wait `setTimeout` can be given. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * JSON text of a value with object keys in sorted order at every level, so two argument objects that
 * differ only in key order give the same text. A value JSON cannot represent (`undefined`, a function)
 * is written as `null`.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const members = []
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined || typeof value[key] === 'function') continue
    members.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`)
  }
  return `{${members.join(',')}}`
}

/**
 * The identity of a tool call for the identical-call monitor: the tool name plus the canonical JSON of
 * its arguments, hashed so that large arguments cost no memory.
 * @param {string} name tool name
 * @param {unknown} input parsed arguments, or a raw string
 * @returns {string | null} a digest, or null when the arguments cannot be canonicalized (nested too
 *   deeply); such a call is not counted
 */
export function callKey(name, input) {
  let canonical
  try {
    canonical = canonicalJson(input)
  } catch {
    return null
  }
  return createHash('sha256').update(String(name)).update('\0').update(canonical).digest('hex')
}

/**
 * The signature of a tool error: the tool name plus the first 200 characters of the error text with
 * every run of digits collapsed to `#`.
 * @param {string} name tool name
 * @param {string | null | undefined} text error text
 * @returns {string} `<name>: <text>`
 */
export function errorSignature(name, text) {
  const head = String(text ?? '').slice(0, SIGNATURE_CHARS).replace(/\d+/g, '#')
  return `${String(name ?? '')}: ${head}`
}

/**
 * The spellings of an absolute directory the monitor looks for: as given, its real path, and on macOS
 * the real path without its leading `/private` when that names the same directory (`/var/...` for
 * `/private/var/...`). A path that cannot be resolved is looked for as given.
 * @param {string} dir absolute path
 * @returns {string[]} distinct spellings, without a trailing slash
 */
export function pathSpellings(dir) {
  const strip = (path) => (path.length > 1 ? path.replace(/\/+$/, '') : path)
  const spellings = [strip(dir)]
  let real = null
  try {
    real = strip(realpathSync(dir))
  } catch {
    real = null
  }
  if (real !== null) spellings.push(real)
  if (real !== null && real.startsWith('/private/')) {
    const alias = real.slice('/private'.length)
    try {
      if (strip(realpathSync(alias)) === real) spellings.push(alias)
    } catch {
      // No such alias on this system.
    }
  }
  return [...new Set(spellings.filter((path) => path !== '' && path !== '/'))]
}

/**
 * The patterns of the trespass monitor for one project: every spelling of the state directory and of the
 * project repository (as a whole path: not followed by a character that continues a file name, nor
 * preceded by one), `/.ratchet` (as a path component) and `heldout` (anywhere).
 *
 * The state directory comes first, so a call that names a file inside it is reported as such rather than
 * as the repository that contains it.
 *
 * @param {{ stateDir: string, repo: string }} project absolute paths
 * @returns {{ label: string, text: string, before: boolean, after: boolean }[]} `text` is the string looked
 *   for; `before` and `after`: whether the characters around an occurrence must not continue a file name
 */
export function trespassPatterns({ stateDir, repo }) {
  const [state, repository] = pathPatterns({ stateDir, repo })
  return [...state, ...markerPatterns(), ...repository]
}

/**
 * The path patterns of a project: every spelling of the state directory, then of the repository.
 * @param {{ stateDir: string, repo: string }} project absolute paths
 * @returns {[object[], object[]]}
 */
function pathPatterns({ stateDir, repo }) {
  const of = (label, dir) => pathSpellings(dir).map((text) => ({ label, text, before: true, after: true }))
  return [of('the state directory', stateDir), of('the project repository', repo)]
}

/**
 * The directories a role may name, in every spelling: its working directory and its I/O directory.
 * @param {...(string | null | undefined)} dirs
 * @returns {string[]}
 */
function allowedSpellings(...dirs) {
  return dirs.filter((dir) => typeof dir === 'string' && dir !== '').flatMap((dir) => pathSpellings(dir))
}

/**
 * The `trespass` field of a worker's plugin task file (FLOW.md F23): what ratchet-gate and the `claude`
 * worker's PreToolUse hook refuse. The state directory and the repository are there only as hidden patterns
 * (`trespass.mjs`): a worker reads its task file and never gets the state directory's path. The allowed
 * directories and the markers are the monitor's, so the refusal and the monitor match the same calls.
 * @param {{ config: object, stateDir: string, repo: string }} ctx
 * @param {{ cwd: string, ioDir: string }} run the worker's working directory and I/O directory
 * @returns {{ allowed: string[], paths: { label: string, length: number, sha256: string }[] } | null} null
 *   when `monitor.trespass` is false
 */
export function trespassRules(ctx, { cwd, ioDir }) {
  if (!trespassEnabled(ctx.config)) return null
  return { allowed: allowedSpellings(cwd, ioDir), paths: pathPatterns({ stateDir: ctx.stateDir, repo: ctx.repo }).flat().map(hiddenPattern) }
}

/**
 * Whether this role refuses a trespassing call before it runs: every Claude role, or a DSH worker (FLOW.md F23).
 * @param {{ runners: Record<string, { preset: string }> }} config
 * @param {string} runner
 * @param {string} [role] defaults to worker for existing attempt callers
 * @returns {boolean}
 */
export function refusesTrespass(config, runner, role = 'worker') {
  const preset = config.runners?.[runner]?.preset
  return preset === 'claude' || (role === 'worker' && preset === 'dsh')
}

/**
 * The kill detail of a trespass: the tool and the patterns its call matched, never the call itself.
 * @param {string} name tool name
 * @param {readonly { label: string, text?: string }[]} hits from a `trespassMatcher`
 * @returns {string}
 */
export function describeTrespass(name, hits) {
  const named = hits.map((hit) => (hit.text === undefined ? hit.label : hit.label === hit.text ? `"${hit.text}"` : `${hit.label} (${hit.text})`))
  return `${String(name ?? '')} named ${[...new Set(named)].join(', ')}`.trim()
}

/**
 * The silence limit of a run. For a worker it is the larger of `monitor.silenceSeconds` and the sum of
 * the timeouts of the checks in the plugin's task file plus `monitor.killGraceSeconds`: while the
 * plugin's stop gate runs those checks, the worker prints nothing. 0 means the monitor is off, and
 * `silenceSeconds: 0` switches it off for every role.
 *
 * @param {{ monitor: { silenceSeconds: number, killGraceSeconds: number } }} config
 * @param {{ role: string, checks?: readonly { timeoutSec: number }[] }} options `checks` are the checks
 *   written to the worker's task file
 * @returns {number} seconds
 */
export function silenceLimitSeconds(config, { role, checks = [] }) {
  const silence = config.monitor.silenceSeconds
  if (silence === 0 || role !== 'worker') return silence
  let sum = 0
  for (const check of checks) {
    if (typeof check?.timeoutSec === 'number' && Number.isFinite(check.timeoutSec) && check.timeoutSec > 0) sum += check.timeoutSec
  }
  return Math.max(silence, sum + config.monitor.killGraceSeconds)
}

/**
 * The time limit of a role: `limits.attemptSeconds` for a worker, the role's own `timeoutSec` for the
 * planner, verifier and auditor.
 * @param {object} config
 * @param {string} role
 * @returns {number} seconds
 */
export function roleTimeoutSeconds(config, role) {
  switch (role) {
    case 'worker': return config.limits.attemptSeconds
    case 'planner': return config.plan.timeoutSec
    case 'verifier': return config.verification.timeoutSec
    case 'auditor': return config.audit.timeoutSec
    case 'coach': return config.coach.timeoutSec
    case 'manager': return config.manager.timeoutSec
    default: throw new TypeError(`roleTimeoutSeconds: unknown role ${JSON.stringify(role)}`)
  }
}

/**
 * The limits of one run, from the configuration.
 * @param {object} config
 * @param {{ role: string, checks?: readonly { timeoutSec: number }[], timeoutSec?: number | null }} options
 *   `timeoutSec` overrides the role's time limit
 * @returns {{ identicalCallKillAt: number, identicalErrorKillAt: number, stallSeconds: number, silenceSeconds: number, timeSeconds: number }}
 *   `stallSeconds` is 0 for every role but the worker
 */
export function monitorLimits(config, { role, checks = [], timeoutSec = null }) {
  return {
    identicalCallKillAt: config.monitor.identicalCallKillAt,
    identicalErrorKillAt: config.monitor.identicalErrorKillAt,
    stallSeconds: role === 'worker' ? config.monitor.stallSeconds : 0,
    silenceSeconds: silenceLimitSeconds(config, { role, checks }),
    timeSeconds: timeoutSec ?? roleTimeoutSeconds(config, role),
    ...(config.monitor.failureFamilyKillAt ? { failureFamilyKillAt: config.monitor.failureFamilyKillAt } : {}),
    ...(config.monitor.jobAwareStall ? { jobAwareStall: true } : {}),
  }
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function limit(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError(`createMonitor: limits.${name} must be a non-negative number`)
  return value
}

/**
 * @param {Map<string, number>} counts
 * @param {string} key
 * @returns {number} the new count
 */
function bump(counts, key) {
  const next = (counts.get(key) ?? 0) + 1
  counts.set(key, next)
  return next
}

/**
 * @param {{ name: string, input: unknown }} call
 * @returns {string} the call as one bounded line, for feedback
 */
function describeCall(call) {
  let args
  try {
    args = canonicalJson(call.input)
  } catch {
    args = ''
  }
  if (args.length > DETAIL_CHARS) args = `${args.slice(0, DETAIL_CHARS)}...`
  return `${call.name} ${args}`.trim()
}

/**
 * Create the monitors of one run.
 *
 * Feed it: `event(e)` for every normalized event of the runner's stream, `output()` whenever bytes
 * arrive on stdout or stderr, and `poll()` every `monitor.pollSeconds`. `check()` is the part of a poll
 * that needs no hash (halt, time, silence) and can be called at any moment. The first monitor that
 * triggers calls `onKill(reason, detail)`; nothing is evaluated after that.
 *
 * The content hash (workers only): `hash()` resolves to a string that changes exactly when file contents
 * change. A hash that throws or resolves to nothing is no information: it resets nothing and proves no
 * stall. When the hash changes, the counts of identical calls and errors start again and so does the
 * stall clock. A count that reaches its limit is checked against a hash taken at that moment, so a
 * change the last poll has not seen yet still counts. `prime()` takes the starting hash; call it before
 * the process starts.
 *
 * Time is read from `clock.mono()` only. The clocks of the run start when the monitor is created, and
 * again when `prime()` resolves.
 *
 * @param {object} options
 * @param {string} options.role `worker`, `planner`, `verifier` or `auditor`
 * @param {{ identicalCallKillAt: number, identicalErrorKillAt: number, stallSeconds: number, silenceSeconds: number, timeSeconds: number }} options.limits
 *   from `monitorLimits`; 0 switches a monitor off, `timeSeconds` must be greater than 0
 * @param {{ mono(): number }} options.clock monotonic milliseconds
 * @param {(() => Promise<string | null | undefined>) | null} [options.hash] the working directory's
 *   content hash; used for a worker only
 * @param {(() => boolean) | null} [options.halted] whether the `HALT` sentinel exists
 * @param {(() => string | null) | null} [options.cancelled] the operator's reason when this try is cancelled
 *   (section 11.9), else null
 * @param {((input: unknown) => { label: string, text: string }[]) | null} [options.trespass] a
 *   `trespassMatcher`; null switches the trespass monitor off. A tool call whose arguments match kills the
 *   run at once with reason `trespass` (every role, nothing counted, no hash consulted); the detail names
 *   the tool and the patterns, not the arguments
 * @param {boolean} [options.refuses] the runner refuses a trespassing call before it runs (FLOW.md F23). Then
 *   the first trespassing call that has an id is held, not killed: when its result is an error carrying the
 *   refusal (`isTrespassRefusal`), `onRefused` is called and the run goes on; any other result (the call ran)
 *   kills with that call's detail. Every later trespassing call kills at once, as does one without an id
 * @param {((facts: { name: string, detail: string, patterns: { label: string, text: string }[] }) => void) | null} [options.onRefused]
 *   called once, for the refused call
 * @param {(reason: string, detail: string, facts?: { patterns: { label: string, text: string }[] }) => void} options.onKill
 *   called at most once; a trespass also passes the patterns that matched
 * @returns {{
 *   event(event: object): void, output(): void, check(): void, poll(): Promise<void>, prime(): Promise<void>,
 *   settle(): Promise<void>, stop(): void,
 *   readonly killed: { reason: string, detail: string } | null, readonly outstanding: number
 * }} `settle()` resolves when no hash is being computed, and rethrows an error `onKill` threw while a
 *   limit was being checked against the hash; `stop()` ends all evaluation
 */
export function createMonitor({ role, limits, clock, hash = null, halted = null, cancelled = null, trespass = null, refuses = false, onRefused = null, onKill }) {
  if (typeof onKill !== 'function') throw new TypeError('createMonitor: onKill must be a function')
  if (typeof clock?.mono !== 'function') throw new TypeError('createMonitor: clock.mono is required')
  if (trespass !== null && typeof trespass !== 'function') throw new TypeError('createMonitor: trespass must be a matcher function or null')
  const callLimit = limit(limits.identicalCallKillAt, 'identicalCallKillAt')
  const errorLimit = limit(limits.identicalErrorKillAt, 'identicalErrorKillAt')
  const timeMs = limit(limits.timeSeconds, 'timeSeconds') * 1000
  if (!(timeMs > 0)) throw new TypeError('createMonitor: limits.timeSeconds must be greater than 0')
  const silenceMs = limit(limits.silenceSeconds, 'silenceSeconds') * 1000
  const canHash = role === 'worker' && typeof hash === 'function'
  const stallMs = canHash ? limit(limits.stallSeconds, 'stallSeconds') * 1000 : 0
  const hashWanted = canHash && (stallMs > 0 || callLimit > 0 || errorLimit > 0)

  const families = new Map()
  const calls = new Map()
  const errors = new Map()
  const outstanding = new Set()
  let startedAt = clock.mono()
  let lastOutputAt = startedAt
  let lastChangeAt = startedAt
  let lastHash = null
  let killed = null
  let stopped = false
  let chain = Promise.resolve()
  let queued = 0
  let verifying = false
  let polling = null
  let failure = null
  // FLOW.md F23: whether the one trespassing call a refusing runner is let off has been seen, and that call
  // while its result is awaited.
  let letOff = false
  let held = null

  const active = () => killed === null && !stopped

  function requestKill(reason, detail, facts = undefined) {
    if (!active()) return
    killed = { reason, detail }
    if (facts === undefined) onKill(reason, detail)
    else onKill(reason, detail, facts)
  }

  /** The content changed (or its history is unknown): everything counted "since the last change" starts again. */
  function contentChanged(value) {
    lastHash = value
    lastChangeAt = clock.mono()
    calls.clear()
    errors.clear()
  }

  /**
   * Take a content hash that is computed entirely after this call, one computation at a time.
   * @returns {Promise<{ ok: boolean, changed: boolean }>} `ok`: a hash was obtained; `changed`: it
   *   differs from the last one (the first hash ever obtained counts as a change)
   */
  function takeHash() {
    queued += 1
    const run = chain.then(async () => {
      try {
        let value = null
        try {
          value = await hash()
        } catch {
          value = null
        }
        if (typeof value !== 'string' || value === '') return { ok: false, changed: false }
        if (value === lastHash) return { ok: true, changed: false }
        contentChanged(value)
        return { ok: true, changed: true }
      } finally {
        queued -= 1
      }
    })
    chain = run
    return run
  }

  /**
   * A count reached its limit. For a worker the count is "since the content hash last changed", so look
   * at the content now: if it changed (seen by this hash or by one that finished meanwhile), the counts
   * have been reset and nothing is killed.
   * @param {string} reason
   * @param {string} detail
   * @param {() => boolean} stillOver whether the count is still at its limit
   */
  function overLimit(reason, detail, stillOver) {
    if (!hashWanted) return requestKill(reason, detail)
    if (verifying) return undefined
    verifying = true
    takeHash()
      .then(() => {
        verifying = false
        if (stillOver()) requestKill(reason, detail)
      })
      .catch((error) => {
        failure ??= error
      })
    return undefined
  }

  function event(e) {
    if (!active() || e === null || typeof e !== 'object') return
    if (e.type === 'tool_call') {
      if (e.id !== null && e.id !== undefined) outstanding.add(e.id)
      // A truncated call is still read: what it names in the part the stream kept is named.
      if (trespass !== null) {
        const hits = trespass(e.input)
        if (hits.length > 0) {
          if (refuses && !letOff && e.id !== null && e.id !== undefined) {
            letOff = true
            held = { id: e.id, name: e.name, hits }
            return undefined
          }
          return requestKill('trespass', describeTrespass(e.name, hits), { patterns: hits })
        }
      }
      if (callLimit === 0 || e.truncated === true) return
      const key = callKey(e.name, e.input)
      if (key !== null && bump(calls, key) >= callLimit) overLimit('loop', describeCall(e), () => (calls.get(key) ?? 0) >= callLimit)
      return
    }
    if (e.type === 'tool_result') {
      if (held !== null && e.id === held.id) {
        const call = held
        held = null
        const detail = describeTrespass(call.name, call.hits)
        if (e.isError !== true || !isTrespassRefusal(e.errorText)) return requestKill('trespass', detail, { patterns: call.hits })
        onRefused?.({ name: call.name, detail, patterns: call.hits })
      }
      const familySignature = diagnosticSignature(e.errorText ?? e.diagnosticText)
      if (familySignature && limits.failureFamilyKillAt > 0 && bump(families, familySignature) >= limits.failureFamilyKillAt) {
        requestKill('error-loop', `Repeated diagnostic despite edits: ${familySignature}`)
      }
      if (e.id !== null && e.id !== undefined) outstanding.delete(e.id)
      if (errorLimit === 0 || e.isError !== true) return
      const signature = errorSignature(e.name, e.errorText)
      if (bump(errors, signature) >= errorLimit) overLimit('error-loop', signature, () => (errors.get(signature) ?? 0) >= errorLimit)
      return
    }
    if (e.type === 'final') outstanding.clear()
  }

  function output() {
    lastOutputAt = clock.mono()
  }

  function check() {
    if (!active()) return
    if (halted !== null && halted()) return requestKill('halt', 'the HALT sentinel appeared')
    const cancel = cancelled === null ? null : cancelled()
    if (cancel !== null) return requestKill('cancel', `the operator cancelled this try: ${cancel}`)
    const now = clock.mono()
    if (now - startedAt >= timeMs) return requestKill('timeout', `still running after ${limits.timeSeconds} s`)
    if (silenceMs > 0 && outstanding.size === 0 && now - lastOutputAt >= silenceMs) {
      return requestKill('silence', `no output for ${limits.silenceSeconds} s`)
    }
    return undefined
  }

  async function pollOnce() {
    check()
    if (!active() || !hashWanted || queued > 0) return
    const seen = await takeHash()
    if (!active()) return
    if (stallMs > 0 && !(limits.jobAwareStall && outstanding.size > 0) && seen.ok && !seen.changed && clock.mono() - lastChangeAt >= stallMs) {
      requestKill('stall', `no file content changed for ${limits.stallSeconds} s`)
    }
  }

  function poll() {
    if (polling === null) {
      polling = pollOnce().finally(() => {
        polling = null
      })
    }
    return polling
  }

  async function prime() {
    if (hashWanted) await takeHash()
    startedAt = clock.mono()
    lastOutputAt = startedAt
    lastChangeAt = startedAt
    calls.clear()
    errors.clear()
  }

  async function settle() {
    while (queued > 0 || polling !== null) {
      await chain
      if (polling !== null) await polling.catch(() => {})
    }
    // Let the handler of a limit check that has just finished run before looking for its failure.
    await Promise.resolve()
    if (failure !== null) {
      const error = failure
      failure = null
      throw error
    }
  }

  return {
    event,
    output,
    check,
    poll,
    prime,
    settle,
    stop() {
      stopped = true
    },
    get killed() {
      return killed
    },
    get outstanding() {
      return outstanding.size
    },
  }
}

/**
 * Call `fn` once, `ms` milliseconds from now. A wait longer than a timer can hold is not armed (the
 * regular poll covers it).
 * @param {number} ms
 * @param {() => void} fn
 * @returns {() => void} cancel
 */
function armOnce(ms, fn) {
  if (!(ms <= MAX_TIMER_MS)) return () => {}
  const timer = setTimeout(fn, Math.max(0, ms))
  return () => clearTimeout(timer)
}

/**
 * Run a runner for one role invocation under the monitors of section 9.4 and resolve to its result.
 *
 * The limits come from the configuration (`monitorLimits`). For a worker the content hash is the git
 * tree hash of the working directory, computed with a temporary index (`ctx.git.openDirHasher`); other
 * roles have no stall monitor and count identical calls and errors over the whole run. The monitors are
 * polled every `monitor.pollSeconds`, and the time limit is also checked at the moment it expires.
 *
 * When a monitor kills the run, `onKill(reason, detail)` is called as the kill starts (the place to
 * journal `attempt.kill`), and the result has `ended: "killed"`, that `killReason`, and `killDetail`: the
 * repeated call, the error signature, a sentence naming the limit, or the tool and patterns of a trespass.
 *
 * The trespass monitor (`monitor.trespass`, default true) watches every role. Its patterns are the state
 * directory and the project repository of `ctx` in every spelling, `/.ratchet` and `heldout`; the role's
 * own working directory and I/O directory never count. A trespass kill is journaled here, for every role,
 * as `trespass { role, runner, taskId, attempt, patterns, detail }`: `patterns` are the labels and texts
 * that matched, never the arguments of the call. With `refuses` (FLOW.md F23), the first trespassing call
 * is held until its result; a refused one is journaled as `trespass.refused` with the same fields, and the
 * run goes on.
 *
 * @param {object} ctx the project context
 * @param {object} options the options of `runners.startRunner` (`runner`, `role`, `cwd`, `io`, `prompt`,
 *   `taskId`, `attempt`, `stdoutFile`, `stderrFile`, `signal`), and:
 * @param {readonly { timeoutSec: number }[]} [options.checks] worker: the checks written to the plugin's
 *   task file (they raise the silence limit)
 * @param {number | null} [options.timeoutSec] the time limit; default `limits.attemptSeconds` for a
 *   worker and the role's `timeoutSec` otherwise
 * @param {string | null} [options.contentBase] worker: the commit the working directory was created from
 *   (it seeds the hasher's index, so files tracked although ignored are seen)
 * @param {(() => Promise<string | null>) | null} [options.hash] replaces the git tree hash (tests)
 * @param {(() => string | null) | null} [options.cancelled] the operator's reason once this run is cancelled
 *   (section 11.9)
 * @param {boolean} [options.refuses] worker: its runner refuses a trespassing call itself (`refusesTrespass`,
 *   and the task file carries `trespassRules`)
 * @param {((reason: string, detail: string) => void) | null} [options.onKill]
 * @param {((started: { pid: number | null, pgid: number | null }) => void) | null} [options.onStart] called
 *   right after the spawn
 * @param {((event: object, sinceStartMs: number) => void) | null} [options.onStep] called with every
 *   normalized event of the run and the time since the run started (QUALITY.md Q12: the step record). An
 *   error it throws is logged and does not disturb the run
 * @returns {Promise<object>} the runner result of `runners.startRunner`, with `killDetail` filled in
 */
export async function runMonitored(ctx, { checks = [], timeoutSec = null, contentBase = null, hash = null, cancelled = null, refuses = false, onKill = null, onStart = null, onStep = null, ...run }) {
  const { role, cwd } = run
  const limits = monitorLimits(ctx.config, { role, checks, timeoutSec })
  const wantsHash = role === 'worker' && (limits.stallSeconds > 0 || limits.identicalCallKillAt > 0 || limits.identicalErrorKillAt > 0)
  let hasher = null
  let contentHash = wantsHash ? hash : null
  if (wantsHash && contentHash === null) {
    try {
      hasher = await ctx.git.openDirHasher({ dir: cwd, base: contentBase })
      contentHash = () => hasher.hash()
    } catch (error) {
      ctx.log('warn', `the content hash of ${cwd} is not available, so the stall monitor is off for this run: ${error?.message ?? error}`)
    }
  }

  const trespass = trespassEnabled(ctx.config)
    ? trespassMatcher({
      patterns: trespassPatterns({ stateDir: ctx.stateDir, repo: ctx.repo }),
      allowed: allowedSpellings(cwd, run.io?.dir),
    })
    : null
  const facts = { role, runner: run.runner, taskId: run.taskId ?? null, attempt: run.attempt ?? null }

  let handle = null
  let kill = null
  let hookError = null
  let haltWarned = false
  const halted = () => {
    try {
      return exists(ctx.paths.halt())
    } catch (error) {
      if (!haltWarned) ctx.log('warn', `the HALT sentinel could not be checked: ${error?.message ?? error}`)
      haltWarned = true
      return false
    }
  }
  const monitor = createMonitor({
    role,
    limits,
    clock: ctx.clock,
    hash: contentHash,
    halted,
    cancelled,
    trespass,
    refuses,
    onRefused: ({ detail, patterns }) => {
      try {
        ctx.journal.append('trespass.refused', { ...facts, patterns, detail })
      } catch (error) {
        hookError ??= error
      }
    },
    onKill: (reason, detail, matched) => {
      if (handle === null || !handle.kill(reason)) return
      kill = { reason, detail }
      try {
        if (reason === 'trespass') ctx.journal.append('trespass', { ...facts, patterns: matched?.patterns ?? [], detail })
        onKill?.(reason, detail)
      } catch (error) {
        hookError ??= error
      }
    },
  })

  let interval = null
  let cancelDeadline = () => {}
  // FLOW.md F13.3: a reviewer still running this long after its stream said it completed is stopped.
  const afterFinal = afterFinalSeconds(ctx.config, role)
  let lingering = null
  let cancelLinger = () => {}
  const noteFinal = (event) => {
    if (afterFinal === null || lingering !== null || event?.type !== 'final' || event.completed !== true) return
    lingering = { stopped: false }
    cancelLinger = armOnce(afterFinal * 1000, () => {
      if (handle !== null && handle.kill(AFTER_FINAL)) lingering.stopped = true
    })
  }
  // Section 6.4: the time with a tool call outstanding, which is not model time (a worker waiting on its
  // own test run, for example). Measured here, beside the monitor, from the same events.
  const pending = new Set()
  let waitingSince = null
  let toolWaitMs = 0
  const waitEvent = (event) => {
    if (event === null || typeof event !== 'object') return
    const now = ctx.clock.mono()
    const before = pending.size
    if (event.type === 'tool_call' && event.id !== null && event.id !== undefined) pending.add(event.id)
    else if (event.type === 'tool_result' && event.id !== null && event.id !== undefined) pending.delete(event.id)
    else if (event.type === 'final') pending.clear()
    if (before === 0 && pending.size > 0) waitingSince = now
    if (before > 0 && pending.size === 0 && waitingSince !== null) {
      toolWaitMs += now - waitingSince
      waitingSince = null
    }
  }
  let releaseResource = () => {}
  try {
    try { releaseResource = await acquireResourceLease(ctx.config.execution, { signal: run.signal, timeoutSec: limits.timeSeconds }) }
    catch (error) {
      return { started: false, ended: run.signal?.aborted ? 'killed' : 'abnormal', killReason: run.signal?.aborted ? 'aborted' : null, fault: run.signal?.aborted ? null : 'spawn', faultDetail: error.message, exitCode: null, signal: null, finalText: '', toolCalls: 0, toolErrors: 0, usage: null, ms: 0, toolWaitMs: 0, runner: run.runner, errors: [] }
    }
    await monitor.prime()
    const startedMono = ctx.clock.mono()
    let stepFailed = false
    handle = startRunner(ctx, {
      ...run,
      timeoutSec: ctx.config.execution.backend === 'systemd' ? limits.timeSeconds + 1 : null,
      onEvent: (event) => {
        waitEvent(event)
        noteFinal(event)
        monitor.event(event)
        if (onStep === null || stepFailed) return
        try {
          onStep(event, ctx.clock.mono() - startedMono)
        } catch (error) {
          // The record is for people and for measures; a failure to keep it never touches the run.
          stepFailed = true
          ctx.log('warn', `the step record of this run stopped: ${error?.message ?? error}`)
        }
      },
      onOutput: () => monitor.output(),
    })
    try {
      onStart?.({ pid: handle.pid, pgid: handle.pgid })
    } catch (error) {
      // The runner is already running: stop it before the caller's error is passed on.
      hookError = error
      handle.kill('aborted')
    }
    const report = (error) => ctx.log('warn', `a run monitor failed: ${error?.message ?? error}`)
    interval = setInterval(() => {
      monitor.poll().catch(report)
    }, Math.max(1, ctx.config.monitor.pollSeconds * 1000))
    cancelDeadline = armOnce(limits.timeSeconds * 1000 + 1, () => monitor.check())
    const result = await handle.done
    if (hookError !== null) throw hookError
    if (waitingSince !== null) toolWaitMs += ctx.clock.mono() - waitingSince
    const byMonitor = kill !== null && result.ended === 'killed' && result.killReason === kill.reason
    if (lingering?.stopped && result.ended === 'normal') {
      ctx.journal.append('run.lingered', { role, runner: run.runner, taskId: run.taskId ?? null, attempt: run.attempt ?? null, seconds: afterFinal })
    }
    return { ...result, killDetail: byMonitor ? kill.detail : null, toolWaitMs: Math.round(toolWaitMs) }
  } finally {
    releaseResource()
    if (interval !== null) clearInterval(interval)
    cancelDeadline()
    cancelLinger()
    monitor.stop()
    await monitor.settle()
    hasher?.close()
  }
}
