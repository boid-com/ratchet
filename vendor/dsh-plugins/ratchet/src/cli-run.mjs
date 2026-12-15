/** Run the supervisor and manage its schedule, services, worker setup and queued commands. */
import { lastJournalEvent } from './attempt.mjs'
import { suitePending } from './batch.mjs'
import { renderCheckpoint } from './checkpoint.mjs'
import { brief, humanAction, numberOption, open, operatorText, usage } from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { sleep } from './clock.mjs'
import { discoveryArtifact } from './discovery.mjs'
import { doctorText, runDoctor } from './doctor.mjs'
import { DEFAULT_SOURCE_PROFILE, refreshDshPlugins, setupDsh } from './dshsetup.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { checkGitVersion } from './git.mjs'
import { declaredJobs } from './jobs.mjs'
import { managerBlocker, runManager } from './manager.mjs'
import { computeMetrics } from './metrics.mjs'
import { pageText } from './page.mjs'
import { runPlan } from './planner.mjs'
import { reportInputs } from './progress.mjs'
import { isRequestId, loadRequest, withdrawRequest } from './requests.mjs'
import { DEFAULT_SERVE_HOST, DEFAULT_SERVE_PORT, isWildcardHost, lanUrls, pageState, startServer } from './serve.mjs'
import { loadState } from './state.mjs'
import { TICK_SIGNALS, housekeeping, runTick } from './tick.mjs'
import { DEFAULT_TIMER_INTERVAL_SEC, installTimer, servePlan, timerPlan, timerText, uninstallTimer } from './timer.mjs'
import { runCanary } from './verifier.mjs'

/** Seconds `ratchet run` sleeps between two ticks when `--interval` is not given. */
export const DEFAULT_RUN_INTERVAL_SEC = 60

const TICK_OUTCOMES = Object.freeze(['tick.end', 'tick.idle', 'tick.skipped', 'tick.error', 'tick.stopped', 'lock.busy'])

export async function cmdManager(cli) {
  const force = cli.options.now === true
  if (cli.options.note !== undefined && !force) throw usage('manager --note needs --now')
  const ctx = await open(cli)
  const note = cli.options.note === undefined ? null : operatorText(ctx, cli.options.note, 'manager --note')
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    // Section 11.6: a review asked for now that cannot run is refused, not reported as "not due".
    const blocker = force ? managerBlocker(ctx, loadState(ctx)) : null
    if (blocker !== null) throw new RatchetError(blocker.code, `manager --now: ${blocker.message}`, {})
    const result = await runManager(ctx, { signal, force, note })
    if (force) humanAction(cli, ctx, { action: 'manager', forced: true, noteChars: note === null ? 0 : note.length, n: result?.n ?? null })
    cli.print(result ?? { state: 'not-due' }, [result?.summary ?? 'Manager not configured, not due, or mission stopped.'])
    return result && result.state !== 'ok' ? EXIT.NO : EXIT.OK
  })
}

export async function cmdPlan(cli) {
  const ctx = await open(cli)
  const operator = cli.options.guidance === undefined ? null : operatorText(ctx, cli.options.guidance, 'plan --guidance')
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const plan = await runPlan(ctx, { signal, operator })
    if (plan.aborted) return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'plan', n: plan.n, result: plan.result, ...(operator === null ? {} : { guidanceChars: operator.length }) })
    const { ran, n, result, detail, tasks, admitted, rejected, ignored } = plan
    cli.print(
      { ran, n, result, detail, admitted, rejected, ignored, tasks },
      [
        `plan${n === null ? '' : ` ${n}`}: ${result}${detail === '' ? '' : ` (${brief(detail, 400)})`}`,
        ...tasks.map((task) => `${task.taskId ?? `#${task.index}`}: ${task.admitted ? `admitted, ${task.status}` : `${task.status ?? 'not created'} (${task.result})`} ${brief(task.title, 80)}`),
        ...(ignored > 0 ? [`${ignored} task(s) beyond plan.maxTasks were ignored`] : []),
      ],
    )
    // A plan that admitted nothing, could not be read, or was not allowed to start is a "no".
    return result === 'admitted' ? EXIT.OK : EXIT.NO
  })
}

/**
 * What the last tick did, from the journal.
 * @param {object} ctx
 * @param {number} code the tick's exit code
 * @returns {{ value: object, line: string }}
 */
function tickReport(ctx, code) {
  const event = lastJournalEvent(ctx, (entry) => TICK_OUTCOMES.includes(entry.type))
  const value = { exit: code, tick: event?.tick ?? null, result: event === null ? null : event.type === 'lock.busy' ? 'lock-busy' : event.type.slice('tick.'.length) }
  if (event === null) return { value, line: `tick: exit ${code}` }
  const head = `tick ${event.tick ?? '?'}`
  switch (event.type) {
    case 'lock.busy':
      return { value: { ...value, holderPid: event.holderPid }, line: `tick: the lock is held by pid ${event.holderPid ?? 'unknown'}; nothing was done` }
    case 'tick.idle':
      return { value, line: `${head}: idle, nothing is due` }
    case 'tick.skipped':
      return { value: { ...value, reason: event.reason }, line: `${head}: skipped, the supervisor is ${event.reason === 'halt' ? 'halted' : 'paused'}` }
    case 'tick.end':
      return {
        value: { ...value, attempts: event.attempts, paused: event.paused, holds: event.holds },
        line: `${head}: ${event.attempts} attempt(s)${event.paused ? ', paused part-way' : ''}${Array.isArray(event.holds) && event.holds.length > 0 ? `, holds: ${event.holds.join(', ')}` : ''}`,
      }
    case 'tick.error':
      return { value: { ...value, step: event.step, message: event.message }, line: `${head}: internal error at step ${event.step}: ${brief(event.message, 400)}` }
    default:
      return { value: { ...value, reason: event.reason, step: event.step }, line: `${head}: stopped at step ${event.step} (${event.reason})` }
  }
}

/**
 * Run one tick with the checkpoint and metrics of the later modules.
 * @param {object} ctx
 * @param {object} [options] passed on to `tick.runTick`
 * @returns {Promise<number>} the tick's exit code
 */
function tickOnce(ctx, options = {}) {
  return runTick(ctx, { checkpoint: renderCheckpoint, metrics: (context, facts) => computeMetrics(context, facts), ...options })
}

/** `ratchet tick`: one supervisor cycle. */
export async function cmdTick(cli) {
  const ctx = await open(cli)
  // The tick installs its own handlers: it kills its children and records what was in flight.
  const code = await tickOnce(ctx, { listen: (handlers) => cli.ownSignals(handlers) })
  const report = tickReport(ctx, code)
  cli.print(report.value, [report.line])
  return code
}

/** `ratchet run [--ticks N] [--interval SEC]`: loop ticks until one exits non-zero. */
export async function cmdRun(cli) {
  const limit = numberOption(cli, 'ticks', { integer: true, min: 1 })
  const interval = numberOption(cli, 'interval', { fallback: DEFAULT_RUN_INTERVAL_SEC, min: 0 })
  // Fail on a project that cannot be opened before the first tick, like `tick` does.
  let ctx = await open(cli)
  // A signal during a tick is the tick's to handle (it exits 5); between ticks it ends the loop.
  const controller = new AbortController()
  const handlers = TICK_SIGNALS.map((name) => [name, () => controller.abort()])
  cli.ownSignals(handlers)
  let ticks = 0
  let code = EXIT.OK
  let last = null
  try {
    for (;;) {
      code = await tickOnce(ctx)
      ticks += 1
      last = tickReport(ctx, code)
      if (!cli.json) cli.print(null, [last.line])
      if (code !== EXIT.OK) break
      if (controller.signal.aborted) {
        code = EXIT.INTERRUPTED
        break
      }
      if (limit !== null && ticks >= limit) break
      await sleep(interval * 1000, { signal: controller.signal })
      // Pick up sealed changes between ticks. Never start new work after cancellation.
      if (!controller.signal.aborted) ctx = await open(cli)
      if (controller.signal.aborted) {
        code = EXIT.INTERRUPTED
        break
      }
    }
  } finally {
    for (const [name, handler] of handlers) process.removeListener(name, handler)
  }
  if (cli.json) cli.print({ exit: code, ticks, last: last?.value ?? null }, [])
  return code
}

/**
 * `ratchet command show <request>`: a queued command's record and, once settled, its outcome (FLOW.md F1.5).
 * Read-only: it takes no lock.
 */
export async function cmdCommandShow(cli) {
  const [id] = cli.args
  if (!isRequestId(id)) throw usage(`not a request id: ${JSON.stringify(id)}`)
  const ctx = await open(cli)
  const record = loadRequest(ctx, id)
  if (record === null) throw new RatchetError('E_NOT_FOUND_REQUEST', `no request ${id}`, { request: id })
  cli.print(record, [
    `${record.id}: ${record.command}${record.args.length > 0 ? ` ${record.args.join(' ')}` : ''}, queued ${record.queuedAt}${record.by ? ` by ${record.by}` : ''}`,
    `state: ${record.state}${record.reason ? ` (${record.reason})` : ''}${record.settledAt ? `, settled ${record.settledAt}` : ''}`,
    ...(record.outcome === undefined ? [] : [`exit ${record.outcome.code}`, ...[record.outcome.stdout, record.outcome.stderr].filter((text) => text.trim() !== '').map((text) => text.trimEnd())]),
  ])
  return EXIT.OK
}

/**
 * `ratchet command withdraw <request>`: withdraw a queued command nobody has started to apply (FLOW.md F1.5).
 * Lock-free: one atomic change of the sealed record. A command waiting for it exits 5.
 */
export async function cmdCommandWithdraw(cli) {
  const [id] = cli.args
  if (!isRequestId(id)) throw usage(`not a request id: ${JSON.stringify(id)}`)
  const ctx = await open(cli)
  const record = loadRequest(ctx, id)
  if (record === null) throw new RatchetError('E_NOT_FOUND_REQUEST', `no request ${id}`, { request: id })
  const reason = cli.by === null ? 'withdrawn' : `withdrawn by ${cli.by}`
  if (!withdrawRequest(ctx, id, reason, { by: cli.by })) {
    const now = loadRequest(ctx, id)
    throw new RatchetError('E_TRANSITION_REQUEST', `request ${id} is ${now.state}; only a queued or deferred request can be withdrawn`, { request: id, state: now.state })
  }
  cli.print({ request: id, state: 'refused' }, [`${id}: withdrawn; nothing of it was applied`])
  return EXIT.OK
}

/** `ratchet canary`: test the verifier now. */
export async function cmdCanary(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const canary = await runCanary(ctx, { signal })
    if (canary.aborted) return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'canary', detail: canary.detail })
    cli.print(
      { n: canary.n, detail: canary.detail, passed: canary.passed, reason: canary.reason, runner: canary.runner, wrongInARow: canary.wrongInARow, escalation: canary.escalation?.id ?? null },
      [
        `canary${canary.n === null ? '' : ` ${canary.n}`} (${canary.runner}): ${canary.detail}${canary.reason ? ` (${brief(canary.reason, 400)})` : ''}`,
        ...(canary.escalation ? [`escalation ${canary.escalation.id} was opened: the verifier was wrong twice in a row`] : []),
      ],
    )
    // Only `ok` shows that the verifier works; an undetermined canary is not a pass.
    return canary.detail === 'ok' ? EXIT.OK : EXIT.NO
  })
}

/** `ratchet doctor`: exit 4 when a check fails. */
export async function cmdDoctor(cli) {
  const show = (report) => {
    cli.print(report, [doctorText(report).trimEnd()])
    return report.ok ? EXIT.OK : EXIT.NO
  }
  let ctx
  try {
    ctx = await open(cli, { checkWorkRoot: false, checkGit: false })
  } catch (error) {
    // An invalid configuration is what doctor is asked about: a failed check, not a refusal.
    if (!isRatchetError(error, 'E_CONFIG')) throw error
    const git = await checkGitVersion({ env: cli.env })
    const checks = [
      { id: 'git', status: git.ok ? 'pass' : 'fail', detail: git.detail },
      { id: 'config', status: 'fail', detail: `${error.message}; the other checks need a valid configuration and were not run` },
    ]
    return show({ ok: false, failed: checks.filter((check) => check.status === 'fail').length, warnings: 0, aborted: false, checks })
  }
  return locked(cli, ctx, { verify: false }, async (signal) => {
    const report = await runDoctor(ctx, { signal })
    if (report.aborted || signal.aborted) return EXIT.INTERRUPTED
    return show(report)
  })
}

/** `ratchet gc`: the housekeeping sweep on demand. */
export async function cmdGc(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, {}, async (signal) => {
    const swept = await housekeeping(ctx, { signal })
    humanAction(cli, ctx, { action: 'gc' })
    cli.print(
      {
        merged: swept.merged,
        budgetRolled: swept.budgetRolled,
        blocked: swept.blocked,
        rejected: swept.rejected,
        escalations: swept.escalations.map((escalation) => escalation.id),
        removedDirs: swept.removedDirs,
        removedRefs: swept.removedRefs,
        removedEvidence: swept.removedEvidence,
      },
      [
        `removed ${swept.removedDirs.length} work director${swept.removedDirs.length === 1 ? 'y' : 'ies'}, ${swept.removedRefs.length} wip branch(es) and the evidence of ${swept.removedEvidence.length} attempt(s)`,
        ...(swept.merged.length > 0 ? [`now merged (reachable from ${ctx.config.mainBranch}): ${swept.merged.join(', ')}`] : []),
        ...(swept.blocked.length > 0 ? [`blocked, a dependency was rejected or withdrawn: ${swept.blocked.join(', ')}`] : []),
        ...(swept.rejected.length > 0 ? [`rejected, a dependency was rejected or withdrawn: ${swept.rejected.join(', ')}`] : []),
      ],
    )
    return EXIT.OK
  })
}

/** `ratchet timer print|install|uninstall [--interval SEC]`. */
export async function cmdTimer(cli) {
  const action = cli.command.split(' ')[1]
  const intervalSec = numberOption(cli, 'interval', { fallback: DEFAULT_TIMER_INTERVAL_SEC, min: 1 })
  const ctx = await open(cli)
  const plan = timerPlan({ repo: ctx.repo, stateDir: ctx.stateDir, intervalSec, env: cli.env, jobs: Object.keys(declaredJobs(ctx.config)).length > 0 })
  if (action === 'print') {
    cli.print(plan, [timerText(plan).trimEnd()])
    return EXIT.OK
  }
  if (action === 'install') {
    const done = await installTimer(plan, { env: cli.env })
    cli.print({ installed: plan.name, kind: plan.kind, intervalSec, files: done.files, commands: done.commands }, [`installed ${plan.kind} timer ${plan.name}: "ratchet tick" every ${intervalSec} s`, ...done.files.map((file) => `wrote ${file}`), ...plan.notes])
    return EXIT.OK
  }
  const done = await uninstallTimer(plan, { env: cli.env })
  cli.print({ uninstalled: plan.name, kind: plan.kind, removed: done.removed, commands: done.commands }, [done.removed.length === 0 ? `no timer file of ${plan.name} was installed` : `uninstalled ${plan.kind} timer ${plan.name}`, ...done.removed.map((file) => `removed ${file}`)])
  return EXIT.OK
}

/** How long `ratchet serve` reuses the metrics it computed (they read git). */
const SERVE_METRICS_MS = 60_000

/**
 * `ratchet serve [print|install|uninstall] [--port N] [--host H] [--once]`: the progress page (section
 * 10.2). Read-only and without the lock; every request opens the project afresh, so a changed
 * configuration is seen at once. Runs until it is interrupted (exit 5).
 */
export async function cmdServe(cli) {
  const action = cli.args[0] ?? null
  if (action !== null && !['print', 'install', 'uninstall'].includes(action)) throw usage(`"serve" takes print, install or uninstall, or nothing; got ${JSON.stringify(action)}`)
  const port = numberOption(cli, 'port', { fallback: DEFAULT_SERVE_PORT, min: 0, integer: true })
  if (port > 65535) throw usage(`--port must be at most 65535, got ${port}`)
  const host = cli.options.host ?? DEFAULT_SERVE_HOST
  if (typeof host !== 'string' || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) throw usage(`--host must be an address or a host name, got ${JSON.stringify(host)}`)
  const ctx = await open(cli, { setModes: action !== null })
  if (action !== null) {
    if (cli.options.once) throw usage('--once does not go with print, install or uninstall')
    const plan = servePlan({ repo: ctx.repo, stateDir: ctx.stateDir, port, host, env: cli.env })
    if (action === 'print') {
      cli.print(plan, [timerText(plan).trimEnd()])
      return EXIT.OK
    }
    if (action === 'install') {
      const done = await installTimer(plan, { env: cli.env })
      cli.print({ installed: plan.name, kind: plan.kind, port, host, files: done.files, commands: done.commands }, [`installed ${plan.kind} service ${plan.name}: "ratchet serve" on ${host}:${port}, kept running`, ...done.files.map((file) => `wrote ${file}`), ...plan.notes])
      return EXIT.OK
    }
    const done = await uninstallTimer(plan, { env: cli.env })
    cli.print({ uninstalled: plan.name, kind: plan.kind, removed: done.removed, commands: done.commands }, [done.removed.length === 0 ? `no service file of ${plan.name} was installed` : `uninstalled ${plan.kind} service ${plan.name}`, ...done.removed.map((file) => `removed ${file}`)])
    return EXIT.OK
  }
  let metrics = { at: -Infinity, value: null }
  const state = async () => {
    // Opened afresh for every request, so a changed configuration shows at once; without touching the
    // operator files' modes, so a human's "chmod u+w" before a hand edit stays.
    const fresh = await open(cli, { setModes: false, checkGit: false })
    const facts = reportInputs(fresh)
    if (fresh.clock.mono() - metrics.at >= SERVE_METRICS_MS) {
      try {
        metrics = { at: fresh.clock.mono(), value: await computeMetrics(fresh, { ...facts, escalations: facts.open }) }
      } catch (error) {
        metrics = { at: fresh.clock.mono(), value: null }
        cli.log('warn', `the metrics could not be computed for the progress page: ${error?.message ?? error}`)
      }
    }
    return pageState(fresh, { metrics: metrics.value, facts, pending: await suitePending(fresh, facts) })
  }
  if (cli.options.once) {
    const document = await state()
    cli.print(document, [pageText(document, Date.parse(document.at))])
    return EXIT.OK
  }
  const server = await startServer({ state, artifact: async (presentation, digest) => discoveryArtifact(await open(cli, { setModes: false, checkGit: false }), presentation, digest), port, host, log: cli.log })
  const wildcard = isWildcardHost(host)
  const local = `http://${wildcard ? 'localhost' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${server.port}/`
  const others = wildcard ? lanUrls(server.port) : []
  if (wildcard) cli.log('warn', 'the page has no login: anyone who can reach this machine on your network can read it (task titles, questions, what the workers do)')
  cli.print({ url: local, urls: [local, ...others], host, port: server.port }, [
    `the progress page of ${ctx.repo} is at ${local} (read-only; Ctrl-C stops it)`,
    ...others.map((url) => `  on your network: ${url}`),
  ])
  return new Promise(() => {})
}

/** `ratchet dsh setup [--from-profile NAME] [--provider ROUTE --model ID] [--with-plugin PATH]...`. */
export async function cmdDshSetup(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    if (cli.options['refresh-plugins']) {
      if (['from-profile', 'provider', 'model'].some((key) => cli.options[key] !== undefined)) {
        throw usage('--refresh-plugins cannot change a profile or model')
      }
      const result = refreshDshPlugins(ctx, { withPlugins: cli.options['with-plugin'] ?? [], cwd: cli.cwd })
      if (result.changed) humanAction(cli, ctx, { action: 'dsh.refresh-plugins', ids: result.ids })
      cli.print(result, [result.changed ? 'Updated worker plugin paths.' : 'Worker plugin paths are current.'])
      return EXIT.OK
    }
    const done = setupDsh(ctx, {
      fromProfile: cli.options['from-profile'] ?? DEFAULT_SOURCE_PROFILE,
      provider: cli.options.provider ?? null,
      model: cli.options.model ?? null,
      withPlugins: cli.options['with-plugin'] ?? [],
      cwd: cli.cwd,
    })
    humanAction(cli, ctx, { action: 'dsh.setup', profile: done.profile, runner: done.runner })
    cli.print(
      { overlay: done.overlay, runner: done.runner, profile: done.profile, modelSource: done.modelSource, followModel: done.followModel, model: done.model, pluginFile: done.pluginFile, plugins: done.plugins, configChanged: done.configChanged },
      [
        `wrote ${done.overlay}`,
        `provider rows copied from the DSH profile "${done.profile}"; the default model comes from ${done.modelSource === 'flags' ? '--provider and --model' : 'the same profile'}`,
        `the runner follows the model of the DSH profile "${done.followModel}" on every run (now ${done.model ?? 'not set there'}; the model in the overlay is used only when that profile names none). Set "followModel": null on the runner to pin it`,
        `${done.configChanged ? 'added' : 'kept'} the runner "${done.runner}" in config.json; put "${done.runner}" into roles.worker (then "ratchet trust") to use it`,
      ],
    )
    return EXIT.OK
  })
}
