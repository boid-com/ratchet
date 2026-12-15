/** View evidence, tests and health. Run jobs and reconcile protected test migrations. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { humanAction, numberOption, open, refuseAgent, usage } from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { EXIT, RatchetError } from './errors.mjs'
import { declaredJobs, jobsView, runJob } from './jobs.mjs'
import { loadTask, loadTasks } from './ledger.mjs'
import { suiteTime } from './metrics.mjs'
import { reconcileTestMigration } from './migration-reconcile.mjs'
import { measureProtection, protectingChecks, recordProtection, taskCheckMap } from './protection.mjs'
import { readRun, runLines, runRequirementAudit } from './requirement-audit.mjs'
import { completeTable } from './requirement-auditor.mjs'
import { loadState } from './state.mjs'
import { healthReport, measureHealth } from './steward.mjs'
import { CATALOGUE_SCHEMA, catalogueOn, loadCatalogue, rank, unprotectedPaths } from './tests.mjs'
import { TICK_SIGNALS } from './tick.mjs'
import { installedTimerKeepsJobs, timerPlan } from './timer.mjs'

/**
 * `ratchet audit requirements [--no-auditor]`: make a requirement audit run (FLOW.md F4.4) under the
 * supervisor lock, the auditor's part included when configured; `--show [N | last]` prints a sealed run and
 * takes no lock (exit 4 when there is none).
 */
export async function cmdAuditRequirements(cli) {
  const show = cli.options.show === true
  if (!show && cli.args.length > 0) throw usage('audit requirements takes a run number only with --show')
  if (show && cli.options['no-auditor'] === true) throw usage('--show and --no-auditor do not go together')
  const which = cli.args[0] ?? 'last'
  if (show && which !== 'last' && !/^[1-9]\d{0,8}$/.test(which)) throw usage('--show takes a run number or "last"')
  const ctx = await open(cli)
  if (show) {
    const run = readRun(ctx, which === 'last' ? 'last' : Number(which))
    if (run === null) {
      cli.print({ run: null }, [which === 'last' ? 'no requirement audit has run yet ("ratchet audit requirements")' : `no requirement audit ${which}`])
      return EXIT.NO
    }
    cli.print(run, runLines(run))
    return EXIT.OK
  }
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const auditor = cli.options['no-auditor'] === true ? null : (input) => completeTable(ctx, input)
    const result = await runRequirementAudit(ctx, { trigger: 'command', auditor, signal })
    if (result.aborted) return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'audit.requirements', n: result.run.n })
    cli.print(result.run, runLines(result.run))
    return EXIT.OK
  })
}

const JOB_TRIGGERS = Object.freeze(['demand', 'integration-moved', 'schedule', 'accepted', 'revive'])

/**
 * `ratchet jobs [list]` and `ratchet jobs run <id> [--trigger T] [--commit SHA]` (FLOW.md F9.1): the
 * standing jobs, and one run now. Neither takes the supervisor lock: a run holds only its job's own lock.
 * SIGINT, SIGTERM and SIGHUP stop a run: its command is killed, it ends `stopped` with `job.end`, exit 5.
 */
export async function cmdJobs(cli) {
  const [sub = 'list', id] = cli.args
  const ctx = await open(cli)
  if (sub === 'list' && id === undefined) {
    const view = await jobsView(ctx)
    const lines = view.jobs.length === 0 ? ['no jobs are declared (config "jobs")'] : view.jobs.map(jobLine)
    // A timer exists only where `ratchet timer` can install one (Linux, macOS).
    if (view.jobs.length > 0 && ['linux', 'darwin'].includes(process.platform)) {
      view.timerKeepsJobs = installedTimerKeepsJobs(timerPlan({ repo: ctx.repo, stateDir: ctx.stateDir, env: cli.env, jobs: true }))
      if (view.timerKeepsJobs === false) lines.push('the installed timer stops these jobs when each cycle ends; run "ratchet timer install" again to keep them running')
    }
    cli.print(view, lines)
    return EXIT.OK
  }
  if (sub !== 'run' || id === undefined) throw usage('ratchet jobs [list] | ratchet jobs run <id> [--trigger T] [--commit SHA]')
  const trigger = cli.options.trigger ?? 'demand'
  if (!JOB_TRIGGERS.includes(trigger)) throw usage(`--trigger must be one of ${JOB_TRIGGERS.join(', ')}`)
  if (!Object.hasOwn(declaredJobs(ctx.config), id)) throw new RatchetError('E_USAGE_JOB', `no job ${JSON.stringify(id)} is declared (config "jobs")`, { id })
  const controller = new AbortController()
  const handlers = TICK_SIGNALS.map((name) => [name, () => controller.abort()])
  cli.ownSignals(handlers)
  let end
  try {
    end = await runJob(ctx, { id, trigger, commit: cli.options.commit ?? null, signal: controller.signal })
  } finally {
    for (const [name, handler] of handlers) process.removeListener(name, handler)
  }
  if (end.skipped) {
    cli.print(end, [`job ${id} not run: ${end.skipped === 'running' ? 'a run of it is going' : 'no integration commit yet'}`])
    return EXIT.NO
  }
  cli.print(end, [`job ${id} run ${end.n}: ${end.result}${end.reason ? ` (${end.reason})` : ''} in ${Math.round(end.ms / 1000)} s${end.address ? `; ${end.address} serves ${end.served?.slice(0, 12) ?? 'nothing'}` : ''}`])
  if (end.result === 'stopped') return EXIT.INTERRUPTED
  return end.result === 'ok' ? EXIT.OK : EXIT.NO
}

function jobLine(job) {
  const last = job.last ? `last run ${job.last.n} ${job.last.result} at ${job.last.at}` : 'never run'
  const preview = job.kind === 'preview' ? `; ${job.address} ${job.answers ? `serves ${job.served?.slice(0, 12) ?? '?'}` : 'does not answer'}` : ''
  return `${job.id} (${job.kind}): ${job.running ? 'running now; ' : ''}${last}${job.due ? `; due (${job.due})` : ''}${preview}`
}

/**
 * FLOW.md F11.5: who asks. A command run inside a try (the worker's environment names its task file) is
 * answered as the worker, whatever it asks for.
 * @param {object} cli
 * @returns {'worker' | 'planner' | 'reviewer' | 'operator'}
 */
function testsRole(cli) {
  if (typeof cli.env.RATCHET_TASK_FILE === 'string' && cli.env.RATCHET_TASK_FILE !== '') return 'worker'
  const role = cli.options.role ?? 'operator'
  if (!['worker', 'planner', 'reviewer', 'operator'].includes(role)) throw usage(`--role must be worker, planner, reviewer or operator, got ${JSON.stringify(role)}`)
  return role
}

/**
 * The catalogue for a `tests` command, or a refusal when it is off (nothing is written then).
 * @param {object} ctx
 * @param {{ rebuild?: boolean }} [options]
 * @returns {Promise<object>}
 */
async function catalogueFor(ctx, { rebuild = false } = {}) {
  if (!catalogueOn(ctx.config)) throw new RatchetError('E_PRECONDITION_CATALOGUE', 'the test catalogue is off; set tests.catalogue to "on" ("ratchet config set tests.catalogue on")', {})
  return loadCatalogue(ctx, { rebuild })
}

/** One line of a test for a person. */
function testLine(test) {
  const seconds = test.cost.ms === null ? '?' : `${Math.round(test.cost.ms / 1000)} s`
  return `${test.id}  ${test.tier} ${test.kind} ${test.cost.class} (${seconds}) ${test.stability.class} ${test.strength}${test.hidden ? ' hidden' : ''}  ${test.command}`
}

/**
 * `ratchet tests list|show|for|rebuild` (FLOW.md F11.5): the test catalogue. No lock; the cache is written
 * atomically by whichever command finds it stale.
 */
export async function cmdTests(cli) {
  const ctx = await open(cli)
  const role = testsRole(cli)
  const visible = (test) => role !== 'worker' || !test.hidden
  const action = cli.command.split(' ')[1]
  if (action === 'rebuild') {
    const catalogue = await catalogueFor(ctx, { rebuild: true })
    const counts = { tests: Object.keys(catalogue.tests).length, paths: Object.keys(catalogue.byPath).length }
    cli.print({ schema: CATALOGUE_SCHEMA, builtFrom: catalogue.builtFrom, ...counts }, [`the test catalogue was rebuilt: ${counts.tests} tests, ${counts.paths} paths with a protecting test`])
    return EXIT.OK
  }
  const catalogue = await catalogueFor(ctx)
  if (action === 'show') {
    const test = catalogue.tests[cli.args[0]]
    if (test === undefined || !visible(test)) throw new RatchetError('E_NOT_FOUND_TEST', `no test ${JSON.stringify(cli.args[0])} in the catalogue`, { test: cli.args[0] })
    cli.print(test, [testLine(test), ...test.protects.map((entry) => `  protects ${entry.path} (${entry.by}${entry.strength === null ? '' : `, strength ${entry.strength}`})`), ...test.proves.map((entry) => `  proves ${entry.requirement}`)])
    return EXIT.OK
  }
  if (action === 'for') {
    const task = typeof cli.options.task === 'string' ? loadTask(ctx, cli.options.task) : null
    const ranked = rank(catalogue, { paths: cli.args, requirements: task?.requirements ?? [], role })
    cli.print({ schema: CATALOGUE_SCHEMA, role, paths: [...cli.args], tests: ranked }, ranked.length === 0
      ? ['no test protects these paths yet']
      : ranked.map((test) => `${test.command} · ${test.ms === null ? '?' : Math.round(test.ms / 1000)} s · ${test.why}${test.stability === 'flaky' ? ' · flaky' : ''}${test.hidden ? ' · hidden' : ''}${test.group === 'now' ? '' : ` · ${test.group === 'gate' ? 'the gate runs it' : 'runs later'}`}`))
    return EXIT.OK
  }
  // list
  if (cli.options['unprotected-paths'] === true) {
    const paths = await unprotectedPaths(ctx, catalogue)
    cli.print({ schema: CATALOGUE_SCHEMA, paths }, paths.length === 0 ? ['every source file has a protecting test'] : paths)
    return EXIT.OK
  }
  const tests = Object.values(catalogue.tests).filter((test) => visible(test)
    && (cli.options.kind === undefined || test.kind === cli.options.kind)
    && (cli.options.tier === undefined || test.tier === cli.options.tier)
    && (cli.options.flaky !== true || test.stability.class === 'flaky'))
  cli.print({ schema: CATALOGUE_SCHEMA, tests }, tests.length === 0 ? ['no test matches'] : tests.map(testLine))
  return EXIT.OK
}

/**
 * `ratchet health [--commit REV]`: the code-health measurement of the integration tip or of a commit
 * (QUALITY.md Q3). Read-only: it takes no lock and checks the commit out in a temporary directory outside
 * the work root.
 */
export async function cmdHealth(cli) {
  const ctx = await open(cli)
  const named = typeof cli.options.commit === 'string' ? cli.options.commit : null
  const commit = named === null ? loadState(ctx).integration : await ctx.git.resolveCommit(named)
  if (commit === null) throw new RatchetError(named === null ? 'E_PRECONDITION_NO_INTEGRATION' : 'E_NOT_FOUND_COMMIT', named === null ? 'there is no integration branch yet; run "ratchet init"' : `no such commit: ${named}`)
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-health-'))
  try {
    const report = healthReport(await measureHealth(ctx, { commit, dir: join(dir, 'tree') }), ctx.config.health)
    cli.print(report.json, report.lines)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return EXIT.OK
}

/**
 * `ratchet protection <path> [--sample N]`: measure how well the tests protect one source file at the
 * integration tip, record the result and print it with the planted bugs nothing caught (QUALITY.md Q5).
 */
export async function cmdProtection(cli) {
  const [path] = cli.args
  const sample = numberOption(cli, 'sample', { exclusiveMin: 0 })
  const ctx = await open(cli)
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const state = loadState(ctx)
    if (state.integration === null) throw new RatchetError('E_PRECONDITION_NO_INTEGRATION', 'there is no integration branch yet; run "ratchet init"')
    const checks = protectingChecks(ctx.config, { path, taskChecks: await taskCheckMap(ctx, { tasks: loadTasks(ctx) }), suiteMs: suiteTime(ctx.journal.read()).lastMs })
    const record = await measureProtection(ctx, { commit: state.integration, path, checks, signal, ...(sample === null ? {} : { sample }) })
    if (record.aborted) return EXIT.INTERRUPTED
    recordProtection(ctx, state, record)
    ctx.journal.append('human.action', { action: 'protection', path })
    const { aborted, ...shown } = record
    cli.print(shown, [
      record.state === 'measured'
        ? `${path}: of ${record.caught + record.survived} planted bugs the tests caught ${record.caught} (protection ${record.score})${record.undetermined > 0 ? `; ${record.undetermined} decided nothing` : ''}`
        : `${path}: protection ${record.state} (${record.reason})${record.detail ? `: ${record.detail}` : ''}`,
      checks.length === 0 ? 'no check is known to protect this file: add it to stewardship.tests.map' : `checked with: ${checks.map((check) => check.cmd).join('; ')}`,
      ...record.survivors.map((survivor) => `  not caught: ${survivor.description}`),
    ])
    return record.state === 'measured' ? EXIT.OK : EXIT.NO
  })
}

/** `ratchet config show [KEY]`: config.json as written, or one dotted key of it; takes no lock. */
export async function cmdTestMigrationReconcile(cli) {
  const baseline = cli.options.baseline
  if (typeof baseline !== 'string' || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(baseline)) throw usage('test-migration reconcile needs --baseline with a full commit SHA')
  if (!cli.by) throw usage('test-migration reconcile needs --by to record the operator')
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'test-migration reconcile')
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const result = await reconcileTestMigration(ctx, { baseline, disable: cli.options.disable === true, retire: cli.options.retire ?? null, enroll: cli.options.enroll ?? null, by: cli.by, signal })
    cli.print(result, [result.state === 'pass' ? 'test migration protection reconciled' : 'test migration reconciliation failed: ' + (result.detail ?? result.state)])
    return result.state === 'pass' ? EXIT.OK : result.state === 'aborted' ? EXIT.INTERRUPTED : EXIT.NO
  })
}
