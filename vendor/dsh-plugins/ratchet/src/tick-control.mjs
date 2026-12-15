/** State and guards shared by supervisor phases. Never start more work after a stop or a lost lock. */
import { exists } from './fsx.mjs'
import { loadState } from './state.mjs'

/** Thrown to leave the tick when it is interrupted by a signal or stopped by `HALT`. */
export class TickStop extends Error {
  /**
   * @param {'signal' | 'halt'} kind
   * @param {string | null} [detail] the name of the signal
   */
  constructor(kind, detail = null) {
    super(kind === 'signal' ? `interrupted by ${detail ?? 'a signal'}` : 'the HALT sentinel appeared')
    this.name = 'TickStop'
    this.kind = kind
    this.detail = detail
  }
}

/**
 * Whether the dispatch loop may start another attempt as far as the tick window and `tick.maxAttempts`
 * go (sections 6.1 step 12 and 9.2): the loop ends when `tick.maxSeconds` have elapsed; a new attempt
 * does not start when less than `limits.attemptSeconds` remain in the window, unless no attempt has
 * started in this tick; and fewer than `tick.maxAttempts` attempts have started.
 *
 * @param {{ elapsedSeconds: number, started: number, maxSeconds: number, attemptSeconds: number, maxAttempts: number }} facts
 * @returns {boolean}
 */
export function windowAllows({ elapsedSeconds, started, maxSeconds, attemptSeconds, maxAttempts }) {
  if (started >= maxAttempts) return false
  if (elapsedSeconds >= maxSeconds) return false
  return started === 0 || maxSeconds - elapsedSeconds >= attemptSeconds
}

/**
 * Which sentinel stops the supervisor now.
 * @param {{ paths: { halt(): string, pause(): string } }} ctx
 * @returns {'halt' | 'pause' | null} `halt` wins when both exist
 */
export function sentinelOf(ctx) {
  if (exists(ctx.paths.halt())) return 'halt'
  if (exists(ctx.paths.pause())) return 'pause'
  return null
}

/**
 * Replace the content of the in-memory state document with `state.json` as it is on disk.
 * @param {object} ctx
 * @param {object} state
 * @returns {object} `state`
 */
export function syncState(ctx, state) {
  const fresh = loadState(ctx)
  for (const key of Object.keys(state)) delete state[key]
  return Object.assign(state, fresh)
}

/**
 * Throw when the tick must not go on: the lock was lost, the supervisor was interrupted, or `HALT`
 * appeared.
 * @param {object} t the tick
 * @returns {void}
 */
export function guard(t) {
  if (t.lockLost !== null) throw t.lockLost
  if (t.interrupt.signal.aborted) throw new TickStop('signal', t.signalName)
  if (t.halt.signal.aborted || exists(t.ctx.paths.halt())) throw new TickStop('halt')
}

/**
 * The sentinel re-read before starting an attempt, a verification, an audit, a plan or a canary
 * (section 6.1, "Sentinels during a tick"): `HALT` stops the tick; under `PAUSE` running work finishes
 * and nothing new starts.
 * @param {object} t the tick
 * @returns {boolean} whether something new may start
 */
export function mayStart(t) {
  guard(t)
  if (!t.paused && exists(t.ctx.paths.pause())) {
    t.paused = true
    t.events.push('PAUSE was found: nothing new was started after it')
    t.ctx.log('info', 'PAUSE found: running work finishes and nothing new is started')
  }
  return !t.paused
}
