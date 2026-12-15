/** Apply queued commands only at a boundary that cannot race a worker choice or integration. */
import { faultPoint } from './integrate.mjs'
import { INBOX_COMMANDS, deferRequest, inboxOn, listRequests, placement, requestsOnDisk, settleRequest } from './requests.mjs'
import { guard } from './tick-control.mjs'

/** Milliseconds between two looks at the command inbox while the cycle dispatches (FLOW.md F1.3). */
const DRAIN_EVERY_MS = 500

/**
 * @param {object} ctx
 * @returns {boolean} whether the cycle looks at the inbox: it is on, or records are on disk (queued before it
 *   was turned off; FLOW.md F1.5)
 */
export function inboxInUse(ctx) {
  return inboxOn(ctx.config) || requestsOnDisk(ctx)
}

/**
 * FLOW.md F1.3: apply the commands queued for this cycle that may be applied now, one at a time and oldest
 * first, through each command's own code. A request that touches a task whose try is in flight, or that runs
 * only at the end, is deferred (journaled once with its reason). Nothing is applied while the dispatcher
 * chooses what to start or the holds are recomputed (`t.turns`). A request left waiting holds back the later
 * ones on the same tasks, so their order is kept.
 * @param {object} t the tick
 * @param {'boundary' | 'dispatch' | 'end'} during
 * @returns {Promise<void>}
 */
export async function drainRequests(t, during) {
  if (t.lockLost !== null || t.signal.aborted || !inboxInUse(t.ctx)) return
  await t.turns.drain(() => drainOpen(t, during))
}

/** The work of `drainRequests`, inside its turn. */
async function drainOpen(t, during) {
  const { ctx } = t
  const open = listRequests(ctx, { open: true })
  if (open.length === 0) return
  const { applyRequest } = await import('./cli.mjs')
  const held = new Set()
  for (const request of open) {
    if (t.lockLost !== null || t.signal.aborted) return
    let touched = []
    try {
      touched = INBOX_COMMANDS[request.command]?.touches(ctx, request) ?? []
    } catch {
      touched = []
    }
    // A request cut short while it was being applied goes first; in a halted cycle only one it may apply.
    let verdict = request.state === 'applying' && during !== 'halted' ? { act: 'apply', reason: null } : placement(request, { during, inFlight: t.inFlight, suiteRunning: t.suiteRunning, touched })
    if (verdict.act === 'apply' && touched.some((id) => held.has(id))) verdict = { act: 'wait', reason: null }
    if (verdict.act !== 'apply') {
      for (const id of touched) held.add(id)
      if (verdict.act === 'defer') deferRequest(ctx, request, verdict.reason)
      continue
    }
    const settled = await settleRequest(ctx, request.id, (record) => applyRequest(ctx, record, { signal: t.signal }), { fault: (point) => faultPoint(ctx, point) })
    if (settled !== null) t.events.push(`request ${request.id} (${request.command}): ${settled.state}${settled.reason ? ` (${settled.reason})` : ''}`)
    // A burst of commands does not hold the dispatcher back: the rest wait for the next look.
    if (t.turns.wanted) return
  }
}

/**
 * FLOW.md F1.3: the dispatcher starts choosing what to start next (once a drain in progress has ended); no
 * queued command is applied until it stops.
 * @param {object} t the tick
 * @returns {Promise<void>}
 */
export async function startChoosing(t) {
  if (t.leaveChoosing === null) t.leaveChoosing = await t.turns.enter()
}

/** @param {object} t the tick */
export function stopChoosing(t) {
  t.leaveChoosing?.()
  t.leaveChoosing = null
}

/**
 * Enter a step of the cycle (FLOW.md F1.3): the commands queued meanwhile are applied first.
 * @param {object} t the tick
 * @param {string} step
 * @returns {Promise<void>}
 */
export async function enterStep(t, step) {
  await drainRequests(t, 'boundary')
  guard(t)
  t.step = step
  await stepFault(t, step)
}

/**
 * FLOW.md F17.6: the restart scenarios stop a cycle at one of its steps (RATCHET_TEST only):
 * `RATCHET_FAULT=step:<step>` kills the supervisor, `step:<step>:sigterm` sends it SIGTERM. The signal is
 * taken before the step goes on, as one that arrived just then would be at the step's first look.
 * @param {object} t the tick
 * @param {string} step
 * @returns {Promise<void>}
 */
export async function stepFault(t, step) {
  faultPoint(t.ctx, `step:${step}`)
  if (t.ctx.env.RATCHET_TEST !== '1' || t.ctx.env.RATCHET_FAULT !== `step:${step}:sigterm`) return
  for (let i = 0; i < 100 && !t.interrupt.signal.aborted; i += 1) await new Promise((resolve) => setImmediate(resolve))
  guard(t)
}

/**
 * While the cycle dispatches or verifies, look at the inbox every `DRAIN_EVERY_MS` (FLOW.md F1.3).
 * @param {object} t the tick
 * @param {'boundary' | 'dispatch'} during
 * @returns {() => Promise<void>} stops looking, and waits for a drain in progress
 */
export function drainMeanwhile(t, during) {
  if (!inboxInUse(t.ctx)) return async () => {}
  let running = Promise.resolve()
  const timer = setInterval(() => {
    if (t.turns.draining || t.leaveChoosing !== null) return
    running = drainRequests(t, during).catch((error) => {
      t.ctx.log('warn', `the command inbox could not be drained: ${error?.message ?? error}`)
    })
  }, DRAIN_EVERY_MS)
  timer.unref?.()
  return async () => {
    clearInterval(timer)
    await running
  }
}
