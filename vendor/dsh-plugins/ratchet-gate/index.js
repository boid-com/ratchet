/**
 * Host plugin loaded into headless worker runs by the ratchet supervisor. It steers the worker
 * while it runs; it decides nothing about acceptance, which the supervisor settles by running the
 * checks itself afterwards.
 *
 * This file only maps Harness hooks to the functions in `lib.js`:
 *
 * - `agent/turn-stopping` (serial, awaited) -> `onStop`: run the task's checks when the root
 *   agent's turn is about to stop, and steer once more while a check fails and continuations remain.
 * - `tools/pre-execute` (waterfall, awaited) -> `checkTrespassCall`: deny any call that names the
 *   supervisor's records or the user's repository. Then `guardWrite`: deny `write`, `edit` and
 *   `apply_patch` calls whose target, resolved by the file provider itself, is protected. Then
 *   `afterPassVerdict` (the budget after a passing check) and the notices before a limit.
 * - `tools.register` -> `writeReport`: the `ratchet_report` tool.
 * - `agent/pre-step` (waterfall) and `agent/turn-stopping` -> `readInbox`, `guidanceMessage`: give the
 *   root agent the operator's guidance waiting in the attempt's inbox (task file `inbox`).
 * - `ctx.provide('ratchetGate')`: the service an overlay adds to the headless runner's `inject`, so
 *   a plugin that failed to load stops the run at startup.
 *
 * No imports from Harness packages: the plugin is loaded by file path, where they do not resolve.
 */
import {
  afterPassVerdict, checkCommandCall, checkTrespassCall, CHECK_TOOL, createFocusState, deliverNotice, liftBudget, noteCheck, passAdvice, repeatNotice, timeNotice,
  DENIAL_INFO, PLUGIN_NAME, REPORT_DESCRIPTION, REPORT_GAP_PARAMETERS, REPORT_PARAMETERS, REPORT_TOOL, SERVICE_NAME,
  checkWriteCall, describeResult, guidanceMessage, hasPendingInput, inertReason, isSubAgent, killGroups, loadTask,
  makeSteerMessage, markGuidanceDelivered, onStop, readConfig, readInbox, reportConfirmation, runCheck, serviceValue, steerSummary,
  writeReport,
} from './lib.js'

export const name = PLUGIN_NAME

/** `tools` registers the report tool; `fs` and `workingDirectory` resolve a write target as the file tools do. */
export const inject = ['tools', 'fs', 'workingDirectory']

/**
 * Mount the plugin. Without a usable task file, or outside a worker run (`RATCHET_ROLE` is not
 * `worker`), it provides its service and registers nothing else.
 * @param {object} ctx Plugin context.
 * @param {{ enabled?: boolean, killGraceMs?: number }} [rawConfig] Row configuration.
 */
export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  // stderr only: in --json runs stdout is the event stream, and ctx.logger reaches no console.
  const log = (...parts) => console.warn(`[${PLUGIN_NAME}]`, ...parts)

  const task = config.enabled ? loadTask(process.env) : null
  if (task === null) {
    const reason = config.enabled ? inertReason(process.env) : 'disabled by its row config'
    ctx.provide(SERVICE_NAME, serviceValue(null, reason))
    log(`inert: ${reason}`)
    return
  }

  /** Continuations used. One counter for the whole run, because the cap is per run. */
  const state = { continuations: 0 }
  /** Process-group leaders of the checks running right now. */
  const live = new Set()
  /** What the budget after a pass and the notices remember (ratchet QUALITY.md Q14). */
  const focus = createFocusState()

  // A check must not outlive the plugin or the process.
  ctx.effect(() => {
    const sweep = () => { killGroups(live) }
    process.on('exit', sweep)
    return () => {
      process.removeListener('exit', sweep)
      sweep()
    }
  }, 'ratchet-gate: check processes')

  const checkRunner = signal => async (check) => {
    const result = await runCheck(task, check, { signal, killGraceMs: config.killGraceMs, live })
    log(`check "${check.id}": ${result.state} (${describeResult(result)})`)
    noteCheck(task, focus, check.id, result.state)
    return result
  }

  /** Give the root agent the operator's waiting guidance; true when something was given. */
  const deliverGuidance = (via, give) => {
    const waiting = readInbox(task)
    if (waiting.length === 0) return false
    markGuidanceDelivered(task, waiting, via, new Date().toISOString())
    give(guidanceMessage(waiting))
    // What the operator asks for outranks the budget after a pass (ratchet QUALITY.md Q14).
    liftBudget(focus)
    log(`guidance ${waiting.map(entry => entry.id).join(', ')} delivered (${via})`)
    return true
  }

  if (task.inbox !== null) {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages) || isSubAgent(payload?.agent)) return decision
        let message = null
        deliverGuidance('dsh-pre-step', (built) => { message = built })
        return message === null ? decision : { ...decision, messages: [...decision.messages, message] }
      } catch (error) {
        log('guidance skipped:', error)
        return decision
      }
    })
  }

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    try {
      // Root agent only; nothing to do for a cancelled turn or one that already has input waiting.
      if (isSubAgent(agent) || signal?.aborted || hasPendingInput(agent)) return
      // Guidance that arrived during the last step continues the turn; the stop gate runs at the next stop.
      if (deliverGuidance('dsh-turn-stopping', message => agent.steer(message))) return
      const outcome = await onStop(task, state, checkRunner(signal))
      if (outcome.action !== 'continue') {
        log(`stop gate: turn ${turn} ends (${outcome.reason})`)
        return
      }
      // Steering after an abort would start a new turn, and pending input continues this one anyway.
      if (signal?.aborted || hasPendingInput(agent)) {
        log(`stop gate: turn ${turn} not steered (cancelled, or other input arrived during the check)`)
        return
      }
      agent.steer(makeSteerMessage(outcome.message, steerSummary(state.continuations + 1, task.maxContinuations)))
      state.continuations += 1
      log(`stop gate: turn ${turn} continues (continuation ${state.continuations} of ${task.maxContinuations})`)
    } catch (error) {
      // A plugin error must never end the worker's turn with an error.
      log('stop gate skipped:', error)
    }
  })

  /** Resolve a path exactly as the file tools do: session directory first, then the provider. */
  const resolverFor = (exec) => {
    let options
    return async (raw) => {
      if (options === undefined) {
        const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        options = { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal }
      }
      return ctx.fs.processPath(await ctx.fs.resolve(raw, options))
    }
  }

  // Prepended so the denial is decided before listeners that are already registered.
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      // Ratchet FLOW.md F23: first, so that the call does not run and nothing else answers it.
      const trespass = checkTrespassCall(task, exec?.arguments)
      if (trespass.allow === false) {
        log(`trespass refusal: denied a ${exec.name} call`)
        return { kind: 'deny', reason: trespass.message, info: { ...DENIAL_INFO } }
      }
    } catch (error) {
      log('trespass refusal skipped:', error)
    }
    let verdict = null
    try {
      verdict = checkCommandCall(task, exec?.name, exec?.arguments)
      if (verdict.allow === false) {
        log(`command guard: denied a ${exec.name} call`)
        return { kind: 'deny', reason: verdict.message, info: { ...DENIAL_INFO } }
      }
      verdict = await checkWriteCall(task, exec?.name, exec?.arguments, resolverFor(exec))
    } catch (error) {
      log('write guard skipped:', error)
    }
    if (verdict?.allow === false) {
      log(`write guard: denied a ${exec.name} call`)
      return { kind: 'deny', reason: verdict.message, info: { ...DENIAL_INFO } }
    }
    try {
      const held = afterPassVerdict(task, focus, exec?.name, exec?.arguments)
      if (held.allow === false) {
        log(`budget after the pass: denied a ${exec.name} call`)
        return { kind: 'deny', reason: held.message, info: { ...DENIAL_INFO } }
      }
      for (const notice of [repeatNotice(task, focus, exec?.name, exec?.arguments), timeNotice(task, focus)]) {
        if (deliverNotice(exec?.agent, notice)) log(`notice: ${notice.summary}`)
      }
    } catch (error) {
      log('budget and notices skipped:', error)
    }
    return next()
  }, { prepend: true })

  ctx.tools.register({
    name: REPORT_TOOL,
    description: REPORT_DESCRIPTION,
    parameters: structuredClone(task?.reportGaps === true ? REPORT_GAP_PARAMETERS : REPORT_PARAMETERS),
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args) {
      const result = writeReport(task, args)
      // A throw is how a tool reports failure: the model sees `Error: <message>` and the turn goes on.
      if (!result.ok) throw new Error(`${REPORT_TOOL}: ${result.error}`)
      log('report filed')
      return reportConfirmation(args)
    },
  }, {
    // The report is the worker's own; sub-agents do not get the tool.
    when: ({ agent } = {}) => {
      try {
        return !isSubAgent(agent)
      } catch {
        return true
      }
    },
  })

  ctx.tools.register({
    name: CHECK_TOOL,
    description: 'Run a configured task check and return its real outcome. No arbitrary commands. A passing result is feedback; the supervisor independently grades your final files.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      const check = task.checks.find((check) => check.id === (args.id ?? 'check'))
      if (!check) throw new Error('unknown configured check id')
      const result = await checkRunner(null)(check)
      const next = passAdvice(task, focus)
      return JSON.stringify({ id: check.id, state: result.state, exitCode: result.exitCode, timedOut: result.timedOut, detail: result.detail ?? result.error, tail: result.tail, evidence: result.evidence ?? null, ...(next === null ? {} : { next }) })
    },
  }, { when: ({ agent } = {}) => !isSubAgent(agent) })

  // Last, so the service exists only when everything above is in place.
  ctx.provide(SERVICE_NAME, serviceValue(task))
  log(`active: task ${task.taskId} attempt ${task.attempt}; ${task.checks.length} check(s), `
    + `up to ${task.maxContinuations} continuation(s), ${task.protected.length + task.forbidden.length} guarded glob(s)`)
}
