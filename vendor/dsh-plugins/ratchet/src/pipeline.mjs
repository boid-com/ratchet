import { loadState } from './state.mjs'
/**
 * Coordination inside one supervisor process for the pipeline of DESIGN.md section 6.4: the runner slots
 * a worker's run takes, the serialization of integration, and baseline measurements shared by the
 * attempts that need the same tip. Everything is kept per project context, in memory; nothing here is
 * written to disk.
 */

/** Per context: `{ slots: Map<runner, semaphore>, locks: Map<key, Promise>, shared: Map<key, Promise> }`. */
const registry = new WeakMap()

function of(ctx) {
  let entry = registry.get(ctx)
  if (entry === undefined) {
    entry = { slots: new Map(), locks: new Map(), shared: new Map() }
    registry.set(ctx, entry)
  }
  return entry
}

/**
 * A counting semaphore.
 * @param {number} capacity
 * @returns {{ acquire(signal?: AbortSignal | null): Promise<boolean>, release(): void, readonly busy: number, readonly waiting: number }}
 *   `acquire` resolves true once a unit is held, or false when the signal aborts first (nothing is held)
 */
export function createSemaphore(capacity) {
  if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError('createSemaphore: capacity must be a positive integer')
  let busy = 0
  const queue = []
  function drain() {
    while (busy < capacity && queue.length > 0) {
      const next = queue.shift()
      if (next.signal !== null) next.signal.removeEventListener('abort', next.onAbort)
      busy += 1
      next.resolve(true)
    }
  }
  return {
    acquire(signal = null) {
      if (signal?.aborted === true) return Promise.resolve(false)
      if (busy < capacity) {
        busy += 1
        return Promise.resolve(true)
      }
      return new Promise((resolve) => {
        const waiter = { resolve, signal, onAbort: null }
        if (signal !== null) {
          waiter.onAbort = () => {
            const at = queue.indexOf(waiter)
            if (at >= 0) queue.splice(at, 1)
            resolve(false)
          }
          signal.addEventListener('abort', waiter.onAbort, { once: true })
        }
        queue.push(waiter)
      })
    },
    release() {
      busy = Math.max(0, busy - 1)
      drain()
    },
    setCapacity(value) {
      if (!Number.isInteger(value) || value < 1) throw new TypeError('capacity must be positive')
      capacity = value
      drain()
    },
    get capacity() { return capacity },
    get busy() {
      return busy
    },
    get waiting() {
      return queue.length
    },
  }
}

/**
 * The slots of one worker runner: `parallel.max` runs at once (section 6.4). Only the worker's run takes
 * one; preparing, gating, verifying and integrating do not.
 * @param {object} ctx
 * @param {string} runner
 * @returns {ReturnType<typeof createSemaphore>}
 */
export function runnerSlots(ctx, runner) {
  const { slots } = of(ctx)
  const key = ctx.config.runners?.[runner]?.capacityKey || runner
  let slot = slots.get(key)
  let capacity = ctx.config.parallel.max
  if (ctx.paths) {
    const controls = loadState(ctx).manager?.capacity ?? {}
    const controlled = Object.hasOwn(controls, key) ? controls[key] : null
    if (controlled && ctx.clock.now().getTime() - Date.parse(controlled.at) < 2 * 3600000) capacity = Math.min(capacity, controlled.value)
  }
  if (slot === undefined) {
    slot = createSemaphore(Math.max(1, capacity))
    slots.set(key, slot)
  } else if (ctx.paths) slot.setCapacity(Math.max(1, capacity))
  return slot
}

/**
 * Run `fn` when no other call with the same key is running in this process (a mutex); calls run in the
 * order they were made. Integration uses the key `integrate` (section 6.4: one candidate at a time).
 * @template T
 * @param {object} ctx
 * @param {string} key
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export function serialized(ctx, key, fn) {
  const { locks } = of(ctx)
  const before = locks.get(key) ?? Promise.resolve()
  const run = before.then(() => fn(), () => fn())
  const tail = run.then(() => {}, () => {})
  locks.set(key, tail)
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

/**
 * Share one call among the callers that ask for the same key while it runs (a baseline measurement of
 * one tip, section 6.4). The result is not kept after the call ends.
 * @template T
 * @param {object} ctx
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function sharedCall(ctx, key, fn) {
  const { shared } = of(ctx)
  const running = shared.get(key)
  if (running !== undefined) return running
  const call = Promise.resolve().then(fn).finally(() => {
    if (shared.get(key) === call) shared.delete(key)
  })
  shared.set(key, call)
  return call
}

/** Apply a bounded, measured manager adjustment; running jobs finish before a reduction admits more. */
export function setRunnerCapacity(ctx, runner, value) {
  if (!Number.isInteger(value) || value < 1 || value > ctx.config.parallel.max) throw new TypeError('capacity exceeds the configured policy')
  runnerSlots(ctx, runner).setCapacity(value)
}
