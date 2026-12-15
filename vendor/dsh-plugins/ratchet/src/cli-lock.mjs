/** Supervisor lock ownership, integrity verification and command inbox delivery. Only this layer acquires or releases a command lock. */
import { refuseIfStopped, reviewTasks } from './cli-common.mjs'
import { sleep } from './clock.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { openEscalation, openEscalations } from './escalations.mjs'
import { createExclusive, exists, jsonText, removeFile } from './fsx.mjs'
import { faultPoint } from './integrate.mjs'
import { integrationRef } from './ledger.mjs'
import { integrityRecommendation } from './lessons.mjs'
import { announceWaiting, inspectLock, releaseLock, waitForLock } from './lock.mjs'
import { isObject } from './records.mjs'
import {
  EXIT_IN_HANDS, FINAL_STATES, INBOX_COMMANDS, inboxOn, isRequestId, loadRequest, newRequestId,
  queueRequest, settleRequest, withdrawRequest,
} from './requests.mjs'
import { loadState, updateState } from './state.mjs'
import { TICK_SIGNALS } from './tick.mjs'

/**
 * Seconds a state-changing command waits for the supervisor lock when `--wait` is not given: as long as
 * a tick can hold it (its window, one attempt that started at the end of the window, and five minutes for
 * verification and integration), and never less than 30.
 * @param {object} config
 * @returns {number}
 */
export function defaultWaitSeconds(config) {
  return Math.max(30, config.tick.maxSeconds + config.limits.attemptSeconds + 300)
}

/**
 * Halt the supervisor for an integrity violation a CLI command found (section 9.6): create `HALT`,
 * journal `halt` and `integrity.violation`, record `state.halted`, and open one `integrity` escalation
 * (which notifies). A violation that is already on record (the supervisor is halted and an `integrity`
 * escalation for the same paths is open) is only reported again.
 *
 * @param {object} cli
 * @param {object} ctx holding the supervisor lock
 * @param {{ paths: readonly string[], violations: readonly object[], message?: string }} violation
 * @returns {Promise<number>} exit code 2
 */
async function haltForIntegrity(cli, ctx, { paths, violations, message = '', restored = false }) {
  const named = [...new Set(paths)]
  if (restored) {
    // Section 9.6: operator files were only put back; what this command ran counts for nothing, and
    // nothing halts. The note for the operator says what was set aside.
    cli.log('warn', `${message || `${named.join(', ')} changed outside ratchet and put back`}. Nothing is halted; run the command again.`)
    return EXIT.REFUSED
  }
  const same = (other) => Array.isArray(other) && other.length === named.length && named.every((path) => other.includes(path))
  const duplicate = (escalation) => escalation.kind === 'integrity' && isObject(escalation.context) && same(escalation.context.paths)
  const openNow = () => {
    try {
      return openEscalations(ctx)
    } catch (error) {
      // An escalation file may be the very file that was changed.
      if (!isRatchetError(error, 'E_ESCALATION_INVALID')) throw error
      return []
    }
  }
  const onRecord = exists(ctx.paths.halt()) && openNow().some(duplicate)
  if (!onRecord) {
    const at = ctx.clock.iso()
    const reason = `integrity: ${named.join(', ')}`
    if (createExclusive(ctx.paths.halt(), jsonText({ reason, at }))) {
      ctx.journal.append('halt', { reason })
      try {
        updateState(ctx, (state) => {
          state.halted = { reason, at }
        })
      } catch (error) {
        // `state.json` may be the very file that was changed; the sentinel and the journal stand.
        if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION') && !isRatchetError(error, 'E_STATE_INVALID')) throw error
        ctx.log('warn', `state.halted could not be recorded: ${error.message}`)
      }
    }
    ctx.journal.append('integrity.violation', { paths: named, violations: [...violations], step: `cli:${cli.command}` })
    if (!openNow().some(duplicate)) {
      await openEscalation(ctx, {
        kind: 'integrity',
        question: `Files or branches that only ratchet writes were changed outside it: ${named.join(', ')}. The supervisor has halted. Who changed them, and is the content right?`,
        recommendation: integrityRecommendation(named, { branch: integrationRef(ctx.config), tip: sealedTip(ctx) }),
        context: { paths: named, violations: [...violations], detail: message, step: `cli:${cli.command}` },
      })
    }
  }
  return cli.fail(new RatchetError(
    'E_HALTED_INTEGRITY',
    `the state was changed outside ratchet: ${named.join(', ')}. The supervisor is halted and "${cli.command}" did nothing. "ratchet restore" puts back what ratchet recorded; if the change is yours and right, "ratchet trust" seals it instead; then "ratchet unhalt".`,
    { paths: named },
  ))
}

/**
 * The integration tip the state records, or null when the state cannot be read (it was changed outside
 * ratchet, say); for advice only.
 * @param {object} ctx
 * @returns {string | null}
 */
function sealedTip(ctx) {
  try {
    return loadState(ctx).integration
  } catch {
    return null
  }
}

/**
 * Run a state-changing command under the supervisor lock.
 *
 * Waits up to `--wait` seconds for the lock (exit 3 naming the holder otherwise), verifies the integrity
 * manifest, runs `work`, and releases the lock on every path. SIGINT, SIGTERM and SIGHUP abort the
 * signal `work` is given; a command cut short that way exits 5.
 *
 * @param {object} cli
 * @param {object} ctx
 * @param {{ verify?: boolean, stoppable?: boolean }} how `verify`: check the manifest first (default
 *   true); `stoppable`: refuse with exit 2 while `HALT` or `PAUSE` exists
 * @param {(signal: AbortSignal) => Promise<number> | number} work returns the exit code
 * @returns {Promise<number>} the exit code
 */
export async function locked(cli, ctx, { verify = true, stoppable = false }, work) {
  if (stoppable) refuseIfStopped(ctx)
  if (cli.cycle !== null) {
    // Queued work borrows the caller's lock and cancellation signal.
    cli.waitedMs = cli.cycle.waitedMs
    return runChecked(cli, ctx, verify, cli.cycle.signal ?? new AbortController().signal, work)
  }
  const queued = await throughInbox(cli, ctx)
  if (queued !== null) return queued
  const controller = new AbortController()
  const handlers = TICK_SIGNALS.map((name) => [name, () => controller.abort()])
  cli.ownSignals(handlers)
  // Section 11.7: SIGUSR2 until the lock is announced as taken means "do not do the work".
  const callOff = new AbortController()
  const calledOff = () => {
    cli.log('info', 'did not take the supervisor lock: the wait was called off; nothing was changed')
    return EXIT.INTERRUPTED
  }
  try {
    if (cli.calloff.requested) return calledOff()
    cli.calloff.onRequest = () => callOff.abort()
    try {
      const waitSeconds = cli.wait ?? defaultWaitSeconds(ctx.config)
      const askedAt = ctx.clock.mono()
      let busy = false
      const onWait = (holder) => {
        busy = true
        const who = holder && typeof holder.pid === 'number' ? `process ${holder.pid}` : 'another ratchet process'
        cli.log('info', `waiting for the supervisor lock held by ${who} (a tick can hold it for up to ${Math.round(waitSeconds / 60)} min); pass --wait 0 to give up now`)
      }
      await waitForLock(ctx, { waitSeconds, signal: AbortSignal.any([controller.signal, callOff.signal]), onWait, command: cli.command })
      // FLOW.md F2: the wait is journaled with the command's human action.
      if (busy) cli.waitedMs = Math.max(1, Math.round(ctx.clock.mono() - askedAt))
    } catch (error) {
      if (callOff.signal.aborted && isRatchetError(error, 'E_LOCK_BUSY')) return calledOff()
      if (controller.signal.aborted && isRatchetError(error, 'E_LOCK_BUSY')) return EXIT.INTERRUPTED
      throw error
    } finally {
      cli.calloff.onRequest = null
    }
    try {
      // Called off while the lock was being taken: release it (below) without doing anything.
      if (cli.calloff.requested) return calledOff()
      if (cli.announceLock) cli.log('info', 'took the supervisor lock')
      if (stoppable) refuseIfStopped(ctx)
      return await runChecked(cli, ctx, verify, controller.signal, work)
    } finally {
      releaseCommandLock(ctx)
    }
  } finally {
    for (const [name, handler] of handlers) process.removeListener(name, handler)
  }
}

/** Report a lost lock without hiding any other release error. */
function releaseCommandLock(ctx) {
  try {
    releaseLock(ctx)
  } catch (error) {
    if (!isRatchetError(error, 'E_LOCK_LOST')) throw error
    ctx.log('warn', `the supervisor lock could not be released: ${error.message}`)
  }
}

/** A direct command and its queued replay must enforce the same integrity checks under the lock. */
async function runChecked(cli, ctx, verify, signal, work) {
  try {
    if (verify) {
      const sealed = ctx.integrity.verify()
      if (!sealed.ok) return await haltForIntegrity(cli, ctx, { paths: sealed.paths, violations: sealed.violations })
    }
    return await work(signal)
  } catch (error) {
    if (isRatchetError(error, 'E_INTEGRITY_VIOLATION')) {
      return await haltForIntegrity(cli, ctx, { paths: error.details?.paths ?? [], violations: error.details?.violations ?? [], message: error.message, restored: error.details?.restored === true })
    }
    throw error
  }
}

/** Milliseconds between two looks of a command waiting for its queued request. */
const REQUEST_POLL_MS = 200

/**
 * FLOW.md F1.2: with `commands.inbox` on, a command of the inbox that finds a cycle holding the lock is
 * queued for the cycle instead of waiting for the lock; so is one whose `--request` names a queued request
 * (a command started again). With `--no-wait` it returns the receipt at once.
 * @param {object} cli
 * @param {object} ctx
 * @returns {Promise<number | null>} the exit code, or null when the command takes the lock as before
 */
async function throughInbox(cli, ctx) {
  if (!Object.hasOwn(INBOX_COMMANDS, cli.command)) return null
  // An agent's run (a worker, a reviewer: RATCHET_ROLE is set) is never queued: it waits for the lock as before.
  if (typeof cli.env.RATCHET_ROLE === 'string' && cli.env.RATCHET_ROLE !== '') return null
  if (cli.request !== null && !isRequestId(cli.request)) return null
  // A `--request` that names a record attaches to it whatever the switch says now: the cycle drains every
  // record on disk, so taking the lock as well would apply the command twice.
  const existing = cli.request === null ? null : loadRequest(ctx, cli.request)
  if (existing === null) {
    if (!inboxOn(ctx.config)) return null
    const lock = await inspectLock(ctx)
    if (lock.state !== 'live' || lock.holder?.mode !== 'tick') return null
  }
  const id = cli.request ?? newRequestId(ctx)
  let reviewSnapshot = null
  if (existing === null && cli.command === 'review ack') {
    const tasks = reviewTasks(ctx, cli.options.all === true ? null : cli.args)
    reviewSnapshot = tasks.map((task) => ({ id: task.id, accepted: task.accepted, attempts: task.attempts.length }))
  }
  const { record, created } = queueRequest(ctx, { id, command: cli.command, args: cli.args, options: cli.options, json: cli.json, by: cli.by, reviewSnapshot })
  if (cli.noWait && !FINAL_STATES.includes(record.state)) {
    cli.print({ request: id, state: record.state, queuedAt: record.queuedAt }, [`queued as request ${id}: the running cycle applies it ("ratchet command show ${id}")`])
    return EXIT.OK
  }
  // FLOW.md F17.2: the person's command is a record; only the person withdraws it.
  if (created) cli.log('info', `queued as request ${id}: the running cycle applies it at its next safe point. Ctrl-C withdraws it; closing this terminal does not; "ratchet command withdraw ${id}" does. Pass --no-wait to return at once`)
  return awaitRequest(cli, ctx, id)
}

/** Seconds a waiting command tries to take a free lock before it looks at its request again. */
const SETTLE_TRY_SECONDS = 2

/**
 * Wait for a queued request to be settled and give its outcome as the command's own: its output and exit
 * code. When the cycle ends (or dies) without settling it, the command takes the lock and settles it itself.
 *
 * Leaving early (FLOW.md F1.2): called off (SIGUSR2) or stopped (SIGINT, SIGTERM, SIGHUP), it withdraws the
 * request if nobody has started applying it (exit 5, nothing changed); out of `--wait`, or stopped while the
 * cycle applies it, it exits 6 with the receipt `{ request, state, queuedAt }`: the request is in Ratchet's
 * hands and `command show` gives its outcome. A signal while this process applies the request itself aborts
 * the command through its own path; its outcome is then the command's own.
 * @param {object} cli
 * @param {object} ctx
 * @param {string} id
 * @returns {Promise<number>}
 */
async function awaitRequest(cli, ctx, id) {
  const waitSeconds = cli.wait ?? defaultWaitSeconds(ctx.config)
  const deadline = ctx.clock.mono() + waitSeconds * 1000
  const stop = new AbortController()
  // FLOW.md F17.2: SIGINT is the person's Ctrl-C and withdraws; SIGTERM and SIGHUP (a shutdown, a closed
  // terminal, a killed shell job) end only the waiting, and the request stays in Ratchet's hands.
  let caught = null
  const handlers = TICK_SIGNALS.map((name) => [name, () => {
    caught ??= name
    stop.abort()
  }])
  cli.ownSignals(handlers)
  const announced = announceWaiting(ctx, cli.command)
  try {
    for (;;) {
      const record = loadRequest(ctx, id)
      if (record === null) throw new RatchetError('E_NOT_FOUND_REQUEST', `request ${id} is gone`, { request: id })
      if (FINAL_STATES.includes(record.state)) return replayRequest(cli, record)
      if (stop.signal.aborted && caught !== 'SIGINT' && !cli.calloff.requested) {
        const now = loadRequest(ctx, id) ?? record
        if (FINAL_STATES.includes(now.state)) return replayRequest(cli, now)
        return inHands(cli, now, now.state === 'applying'
          ? `request ${id} is being applied and is in Ratchet's hands; its outcome: "ratchet command show ${id}"`
          : `the waiting command was stopped (${caught}); request ${id} stays queued and the cycle applies it ("ratchet command show ${id}"; "ratchet command withdraw ${id}" withdraws it)`)
      }
      const leaving = cli.calloff.requested ? 'called off' : stop.signal.aborted ? 'stopped by a signal' : null
      if (leaving !== null) {
        if (withdrawRequest(ctx, id, `the waiting command was ${leaving}; nothing was changed`)) {
          cli.log('info', `request ${id} was withdrawn: the waiting command was ${leaving}; nothing was changed`)
          return EXIT.INTERRUPTED
        }
        const now = loadRequest(ctx, id) ?? record
        if (FINAL_STATES.includes(now.state)) return replayRequest(cli, now)
        return inHands(cli, now, `request ${id} is being applied and is in Ratchet's hands; its outcome: "ratchet command show ${id}"`)
      }
      const lock = await inspectLock(ctx)
      if (lock.state !== 'live' || lock.holder?.mode !== 'tick') {
        const left = Math.max(0, (deadline - ctx.clock.mono()) / 1000)
        const settled = await settleHere(cli, ctx, id, Math.min(SETTLE_TRY_SECONDS, left), stop.signal)
        if (settled !== null) return replayRequest(cli, settled)
      }
      if (ctx.clock.mono() > deadline) {
        const now = loadRequest(ctx, id) ?? record
        if (FINAL_STATES.includes(now.state)) return replayRequest(cli, now)
        return inHands(cli, now, `gave up waiting after ${waitSeconds} s; request ${id} is ${now.state} and stays in Ratchet's hands: the cycle applies it ("ratchet command show ${id}")`)
      }
      await sleep(REQUEST_POLL_MS, { signal: stop.signal })
    }
  } finally {
    if (announced !== null) removeFile(announced)
    for (const [name, handler] of handlers) process.removeListener(name, handler)
  }
}

/**
 * Leave a request in Ratchet's hands (FLOW.md F1.2): print its receipt and exit 6.
 * @param {object} cli
 * @param {object} record
 * @param {string} message
 * @returns {number} `EXIT_IN_HANDS`
 */
function inHands(cli, record, message) {
  cli.log('info', message)
  cli.print({ request: record.id, state: record.state, queuedAt: record.queuedAt }, [`request ${record.id}: ${record.state} ("ratchet command show ${record.id}")`])
  return EXIT_IN_HANDS
}

/**
 * Take the lock and settle request `id` in this process (the cycle that should have has ended). Waits at most
 * `waitSeconds` for the lock, so the caller looks at the request again (a new cycle may settle it).
 * @param {object} cli
 * @param {object} ctx
 * @param {string} id
 * @param {number} waitSeconds
 * @param {AbortSignal} signal ends the wait for the lock, and aborts the command once it is being applied
 * @returns {Promise<object | null>} the settled record, or null when the lock was not had
 */
async function settleHere(cli, ctx, id, waitSeconds, signal) {
  try {
    // The waiting file is awaitRequest's, kept for the whole wait: this try does not write or remove it.
    await waitForLock(ctx, { waitSeconds, signal, command: cli.command, announce: false })
  } catch (error) {
    if (isRatchetError(error, 'E_LOCK_BUSY')) return null
    throw error
  }
  try {
    // If cancelled during acquisition, release the lock before the caller withdraws the request.
    if (signal.aborted || cli.calloff.requested) return null
    const sealed = ctx.integrity.verify()
    if (!sealed.ok) {
      await haltForIntegrity(cli, ctx, { paths: sealed.paths, violations: sealed.violations })
      throw new RatchetError('E_HALTED_INTEGRITY', 'the state directory was changed outside ratchet; the supervisor is halted', {})
    }
    return await settleRequest(ctx, id, (record) => cli.applyRequest(ctx, record, { signal }), { fault: (point) => faultPoint(ctx, point) })
  } finally {
    releaseCommandLock(ctx)
  }
}

/**
 * Give a settled request's outcome as this command's: its output, and its exit code.
 * @param {object} cli
 * @param {object} record
 * @returns {number}
 */
function replayRequest(cli, record) {
  cli.write(record.outcome?.stdout ?? '', record.outcome?.stderr ?? '')
  return Number.isInteger(record.outcome?.code) ? record.outcome.code : EXIT.INTERNAL
}
