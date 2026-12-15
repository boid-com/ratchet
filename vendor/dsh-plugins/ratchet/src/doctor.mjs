import { missionProblems } from './mission.mjs'
/**
 * `ratchet doctor` (DESIGN.md sections 2, 4, 7.5, 9.5 and 11): check that a project can run unattended.
 *
 * Every check has a status: `pass`, `fail`, `warn` or `skip`. A failed check makes `doctor` exit 4;
 * warnings and skipped checks do not.
 *
 * | Check | Fails when | Warns when |
 * |---|---|---|
 * | `git` | git is missing or older than 2.40 | |
 * | `config` | `config.json` does not validate (reported by the CLI, which cannot open such a project) | |
 * | `work-root` | the work root is inside (or contains) the repository or the state directory | |
 * | `integrity` | the manifest does not describe the state directory | |
 * | `state` | `state.json` is not a state document | |
 * | `sentinels` | | `HALT` or `PAUSE` exists |
 * | `goal` | no approved goal, or `GOAL.md` changed since it was approved | |
 * | `branches` | `mainBranch` or the integration branch is missing, or a `ratchet/*` ref is not where the ledger says | |
 * | `integration-checkout` | `integrationBranch` is checked out in a worktree (nothing can be integrated) | |
 * | `roles` | `roles.worker` is empty | |
 * | `runner <name>` | the binary of a runner a role uses does not resolve | the binary of an unused runner does not resolve |
 * | `confinement <name>` | | always, for every worker runner: no preset keeps a worker from reading the state directory (the detail says what the runner can and cannot reach) |
 * | `protected` | `project.protected` is empty | |
 * | `regression` | `project.regression.cmd` is empty | `regression.format` is `exit` |
 * | `verification` | | `verification.mode` is `off`, or verification is unavailable for lack of a canary |
 * | `budget` | | a `frontier: true` runner cannot report its cost (unmetered) |
 * | `monitor <name>` | | a text-format runner exposes no tool calls: trespass, repeated-call and repeated-error monitoring cannot run |
 * | `decisions` | | `DECISIONS.md` is over `brief.decisionsMaxChars` |
 * | `experimental` | | a setting outside both supported configurations is set (NX-23; the detail names each, and why) |
 * | `stewardship-tests` (stewardship and its tests on) | a source file on the integration tip has no `stewardship.tests.map` entry and the suite took longer than `stewardship.mutation.maxSuiteSeconds` at its newest run | such a file exists and the suite was never timed |
 * | `dsh <name>` | a `dsh` runner's patch file, or a plugin the generated overlay inserts, is missing | |
 * | `setup`, `regression-run` | on a scratch repository of `mainBranch`, either is not `pass` (a step that is not configured is skipped; both are skipped while `work-root` fails) | |
 *
 * `doctor` changes nothing in the state directory or the working tree. The last two checks run
 * configured commands in a scratch repository under the work root, so the caller holds the supervisor
 * lock, and they do not run at all when the work root is misplaced.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { unmeteredRunners } from './budget.mjs'
import { decisionsSize } from './checkpoint.mjs'
import { hasCommand } from './config.mjs'
import { isRatchetError } from './errors.mjs'
import { matchAny } from './globs.mjs'
import { DEFAULT_EXCLUDE } from './health.mjs'
import { goalStatus } from './goal.mjs'
import { childEnv } from './exec.mjs'
import { exists, fileType, readJsonIfExists, readTextIfExists, removeRecursive } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { checkGitVersion } from './git.mjs'
import { checkRefs } from './integrate.mjs'
import { integrationRef } from './ledger.mjs'
import { suiteTime } from './metrics.mjs'
import { checkWorkRoot } from './paths.mjs'
import { experimentalKeys } from './presets.mjs'
import { readPause } from './pause.mjs'
import { runRegression } from './regression.mjs'
import { runnerProgram } from './runners.mjs'
import { loadState } from './state.mjs'
import { verificationAvailability } from './verifier.mjs'

/**
 * QUALITY.md Q6 (NX-7): the test of a survivor in a source file is run by the `stewardship.tests.map` entry that
 * covers the file, else by the regression suite, and by the suite only when it is known to take at most
 * `stewardship.mutation.maxSuiteSeconds`: the task's check runs it `repeat` + 2 times, its admission inside the
 * cycle. A file no entry covers, beside a slower suite, gets no test task, so stewardship's tests cannot do
 * their work there.
 * @param {object} ctx
 * @param {string} tip the integration tip, whose files are the sources
 * @returns {Promise<{ id: string, status: string, detail: string } | null>} null when stewardship or its tests are off
 */
async function stewardshipTestsCheck(ctx, tip) {
  const { stewardship, health, project } = ctx.config
  if (!stewardship.enabled || !stewardship.tests.enabled) return null
  const id = 'stewardship-tests'
  const listed = (await ctx.git.ok(['ls-tree', '-r', '-z', '--name-only', tip])).split('\0').filter(Boolean)
  const map = stewardship.tests.map ?? []
  const uncovered = listed.filter((path) => matchAny(health.include, path) && !matchAny([...DEFAULT_EXCLUDE, ...health.exclude, ...project.protected], path) && !map.some((entry) => matchAny(entry.sources ?? [], path)))
  if (uncovered.length === 0) return { id, status: 'pass', detail: 'stewardship.tests.map covers every source file' }
  const limit = stewardship.mutation.maxSuiteSeconds
  const named = `${uncovered.length === 1 ? 'a source file' : `${uncovered.length} source files`} (${uncovered.slice(0, 3).join(', ')}${uncovered.length > 3 ? ', …' : ''}) ${uncovered.length === 1 ? 'has' : 'have'} no stewardship.tests.map entry`
  const { lastMs } = suiteTime(ctx.journal.read())
  if (lastMs === null) return { id, status: 'warn', detail: `${named}, and the regression suite was never timed: a survivor there gets a test task only once the suite is known to take at most stewardship.mutation.maxSuiteSeconds (${limit} s)` }
  const took = `the regression suite took ${Math.round(lastMs / 1000)} s at its newest run`
  if (lastMs > limit * 1000) return { id, status: 'fail', detail: `${named}, and ${took}, over stewardship.mutation.maxSuiteSeconds (${limit} s): a survivor there gets no test task. Add map entries that run the tests of those files, or set stewardship.tests.enabled to false` }
  return { id, status: 'pass', detail: `${named}; their survivors' tests run the regression suite (${took}, within ${limit} s)` }
}

/** The statuses a check can have. */
export const CHECK_STATUSES = Object.freeze(['pass', 'fail', 'warn', 'skip'])

const TAIL_CHARS = 600

/**
 * @param {string} file
 * @returns {boolean} whether the path is a regular file (links followed) this user may execute
 */
function isExecutable(file) {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a program the way a spawn does: a name with a slash is a path (it must be absolute to mean
 * the same file from every working directory), a bare name is looked up in `PATH`.
 * @param {string} program
 * @param {{ path?: string }} [options] the `PATH` the program is started with
 * @returns {string | null} the absolute path of an executable file, or null
 */
export function resolveProgram(program, { path = '' } = {}) {
  if (typeof program !== 'string' || program === '') return null
  if (program.includes('/')) return isAbsolute(program) && isExecutable(program) ? program : null
  for (const dir of path.split(':')) {
    if (dir === '' || !isAbsolute(dir)) continue
    const candidate = join(dir, program)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/**
 * @param {unknown} text
 * @returns {string} the end of a command's output, on one line, for a check's detail
 */
function tailOf(text) {
  const flat = String(text ?? '').trim().replace(/\s*\n\s*/g, ' | ')
  return flat.length > TAIL_CHARS ? `...${flat.slice(-TAIL_CHARS)}` : flat
}

/**
 * Why the goal file is not the approved one, or null when it is.
 * @param {object} ctx
 * @returns {string | null}
 */
function goalProblem(ctx) {
  let lock
  try {
    lock = readJsonIfExists(ctx.paths.goalLock(), null)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
    return 'goal.lock.json is not valid JSON'
  }
  if (lock === null) return 'there is no approved goal: write GOAL.md and run "ratchet goal approve" (a tick refuses to run without it)'
  if (typeof lock?.sha256 !== 'string') return 'goal.lock.json does not pin a hash: run "ratchet goal approve"'
  const status = goalStatus(ctx)
  if (status.state === 'approved') return null
  if (status.state === 'edited') return 'GOAL.md was changed after "ratchet goal approve": work goes on under the approved goal until you approve the new text with "ratchet goal approve"'
  return `${status.reason}: approve it again, or the next tick halts`
}

/**
 * Which roles use each runner.
 * @param {object} config
 * @returns {Map<string, string[]>} runner name to role names
 */
function runnerRoles(config) {
  const uses = new Map()
  const note = (name, role) => {
    if (typeof name !== 'string') return
    uses.set(name, [...(uses.get(name) ?? []), role])
  }
  for (const name of config.roles.worker) note(name, 'worker')
  for (const role of ['planner', 'verifier', 'auditor', 'coach', 'manager']) note(config.roles[role], role)
  return uses
}

/**
 * The checks of every runner's binary (section 11: "resolves every runner binary").
 * @param {object} ctx
 * @returns {{ id: string, status: string, detail: string }[]}
 */
function runnerChecks(ctx) {
  const uses = runnerRoles(ctx.config)
  const checks = []
  for (const name of Object.keys(ctx.config.runners).sort()) {
    const runner = ctx.config.runners[name]
    const program = runnerProgram(runner)
    const roles = uses.get(name) ?? []
    const id = `runner ${name}`
    if (/\{(cwd|promptFile|outDir)\}/.test(program)) {
      checks.push({ id, status: 'skip', detail: `${program} depends on the run's directories and is resolved when the runner starts` })
      continue
    }
    const path = childEnv(ctx.env, ctx.config.env, runner.env).PATH ?? ''
    const found = resolveProgram(program, { path })
    if (found !== null) {
      checks.push({ id, status: 'pass', detail: `${runner.preset} runner, ${found}${roles.length === 0 ? ' (not used by any role)' : ` (${[...new Set(roles)].join(', ')})`}` })
      continue
    }
    const why = program.includes('/')
      ? `${program} is not an executable file${isAbsolute(program) ? '' : ' (a path with a slash must be absolute: a runner starts in a scratch directory)'}`
      : `${program} was not found in the PATH the runner is started with`
    checks.push({ id, status: roles.length === 0 ? 'warn' : 'fail', detail: roles.length === 0 ? `${why}; no role uses this runner` : `${why}; it is the runner of: ${[...new Set(roles)].join(', ')}` })
  }
  return checks
}

/** What a worker that can read the state directory can read there (sections 2, 5.5, 7.4, 8.1). */
const STATE_EXPOSURE = 'held-out checks and metric files, verifier evidence (verify.json, verifier.out) and earlier briefs and reports included'

/**
 * What one worker runner can and cannot reach, for its confinement warning.
 *
 * No preset keeps a worker from reading the state directory. DSH's `workspace-write` and `read-only`
 * sandboxes are Seatbelt profiles of the form `(allow default) (deny file-write*)` plus writable roots
 * (docs/dsh-api/sandbox.md section 1): they govern writes only, and every file this user can read stays
 * readable. `danger-full-access` and the `command` and `claude` presets have no sandbox ratchet sets up.
 * When the runner loads the generated overlay, ratchet-gate's stop gate also runs the task's checks, and
 * so the worker's own code, as plain child processes of DSH, outside its sandbox.
 * @param {string} name
 * @param {object} runner
 * @param {boolean} gated the runner's patches include the generated overlay, which loads ratchet-gate
 * @returns {string}
 */
function confinementDetail(name, runner, gated) {
  const reads = `worker runner ${name} can read the state directory, ${STATE_EXPOSURE}`
  if (runner.preset === 'dsh' && (runner.permissionMode === 'workspace-write' || runner.permissionMode === 'read-only')) {
    const writable = runner.permissionMode === 'workspace-write'
      ? `its shell and file tools cannot write outside its working directory, its I/O directory${runner.addDirs.length > 0 ? ', its addDirs' : ''}, /tmp and the per-user temp directory`
      : 'its shell and file tools cannot write any file'
    const gate = gated
      ? "; ratchet-gate's stop gate runs the task's checks (the worker's own code) outside that sandbox, where they can also write wherever this user can"
      : ''
    return `${reads}: the DSH ${runner.permissionMode} sandbox fences writes only (${writable}) and leaves every file this user can read readable${gate}`
  }
  if (runner.preset === 'dsh') {
    return `${reads}: its permissionMode ${JSON.stringify(runner.permissionMode)} is no sandbox, so it can read and write every file this user can`
  }
  if (runner.preset === 'claude') {
    return `${reads}: ratchet starts Claude Code without a sandbox (its permissionMode and allowedTools decide which tool calls run, not which files they reach), so it can read and write every file this user can`
  }
  return `${reads}: preset "${runner.preset}" runs the agent without a sandbox, so it can read and write every file this user can`
}

/**
 * The confinement warning of every worker runner (section 11). Doctor reports a runner as confined only
 * when it cannot read the state directory, and no preset achieves that today, so every worker runner
 * warns; the detail says what that runner can and cannot do.
 * @param {object} ctx
 * @returns {{ id: string, status: string, detail: string }[]}
 */
function confinementChecks(ctx) {
  const { config } = ctx
  const overlay = ctx.paths.dshOverlay()
  const checks = []
  for (const name of [...new Set(config.roles.worker)]) {
    const runner = config.runners[name]
    const gated = runner.preset === 'dsh' && runner.patches.includes(overlay)
    checks.push({ id: `confinement ${name}`, status: 'warn', detail: confinementDetail(name, runner, gated) })
  }
  return checks
}

/**
 * The checks of the DSH setup (section 12): every patch file of a `dsh` runner exists, and every plugin
 * the generated overlay inserts by path exists.
 * @param {object} ctx
 * @returns {{ id: string, status: string, detail: string }[]}
 */
function dshChecks(ctx) {
  const checks = []
  const overlay = ctx.paths.dshOverlay()
  for (const name of Object.keys(ctx.config.runners).sort()) {
    const runner = ctx.config.runners[name]
    if (runner.preset !== 'dsh') continue
    const problems = []
    for (const patch of runner.patches) {
      if (fileType(patch) !== 'file') {
        problems.push(`the patch file ${patch} does not exist${patch === overlay ? ' (run "ratchet dsh setup")' : ''}`)
        continue
      }
      if (patch !== overlay) continue
      // The generated overlay names plugins by absolute path as JSON strings; a missing one stops every run at startup.
      for (const match of (readTextIfExists(patch) ?? '').matchAll(/^\s+name:\s*("(?:[^"\\]|\\.)*")\s*$/gm)) {
        let plugin = null
        try {
          plugin = JSON.parse(match[1])
        } catch {
          continue
        }
        if (typeof plugin === 'string' && isAbsolute(plugin) && fileType(plugin) !== 'file') problems.push(`the overlay inserts ${plugin}, which does not exist`)
      }
    }
    if (problems.length > 0) checks.push({ id: `dsh ${name}`, status: 'fail', detail: problems.join('; ') })
    else if (runner.requireCleanStart !== true) checks.push({ id: `dsh ${name}`, status: 'warn', detail: 'requireCleanStart is false: a plugin that fails to load goes unnoticed and the run continues unguarded' })
    else checks.push({ id: `dsh ${name}`, status: 'pass', detail: `profile ${runner.profile}, ${runner.patches.length} patch file(s)` })
  }
  if (checks.length === 0) checks.push({ id: 'dsh', status: 'skip', detail: 'no dsh runner is configured ("ratchet dsh setup" adds one)' })
  return checks
}

/**
 * Run `project.setup` and `project.regression` in a scratch repository of `mainBranch` (section 11):
 * each must be `pass`; a step that is not configured is skipped.
 * @param {object} ctx the caller holds the supervisor lock
 * @param {string | null} main the tip of `mainBranch`
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ checks: { id: string, status: string, detail: string }[], aborted: boolean }>}
 */
async function commandChecks(ctx, main, signal) {
  const { setup, regression } = ctx.config.project
  const skipped = (id, what) => ({ id, status: 'skip', detail: what })
  if (!hasCommand(setup.cmd) && !hasCommand(regression.cmd)) {
    return { checks: [skipped('setup', 'project.setup.cmd is not configured'), skipped('regression-run', 'project.regression.cmd is not configured')], aborted: false }
  }
  if (main === null) {
    const why = `not run: the branch ${ctx.config.mainBranch} does not exist`
    return { checks: [skipped('setup', why), skipped('regression-run', why)], aborted: false }
  }
  const io = ctx.paths.io({ purpose: 'doctor' })
  const checks = []
  let aborted = false
  try {
    await ctx.git.withScratch({ commit: main, dir: ctx.paths.scratch({ purpose: 'doctor' }) }, async (cwd) => {
      const ran = await runSetup(ctx, { cwd, outputFile: join(io, 'setup.out'), signal })
      aborted = ran.aborted === true
      if (ran.state === 'skipped') checks.push(skipped('setup', 'project.setup.cmd is not configured'))
      else if (ran.state === 'pass') checks.push({ id: 'setup', status: 'pass', detail: `project.setup passed on ${ctx.config.mainBranch} (${main.slice(0, 12)})` })
      else {
        checks.push({ id: 'setup', status: 'fail', detail: `project.setup is ${ran.state} on ${ctx.config.mainBranch} (${ran.detail}): ${tailOf(ran.tail)}` })
        checks.push(skipped('regression-run', 'not run: project.setup did not pass'))
        return
      }
      if (aborted) return
      const { configured, result, measurement } = await runRegression(ctx, { cwd, candidate: main, outputFile: join(io, 'regression.out'), signal })
      if (!configured) {
        checks.push(skipped('regression-run', 'project.regression.cmd is not configured'))
        return
      }
      aborted = result.aborted === true
      if (measurement.state === 'pass') {
        const counted = measurement.passCount === null ? '' : `, ${measurement.passCount} passing`
        checks.push({ id: 'regression-run', status: 'pass', detail: `project.regression passed on ${ctx.config.mainBranch} (${main.slice(0, 12)}${counted})` })
      } else {
        checks.push({ id: 'regression-run', status: 'fail', detail: `project.regression is ${measurement.state} on ${ctx.config.mainBranch} (${measurement.detail}): ${tailOf(result.tail)}` })
      }
    })
  } catch (error) {
    // A scratch repository that cannot be made is a check that could not run: never a pass.
    if (!isRatchetError(error, 'E_GIT')) throw error
    checks.length = 0
    checks.push({ id: 'setup', status: 'fail', detail: `a scratch repository of ${ctx.config.mainBranch} could not be made: ${error.message}` })
    checks.push(skipped('regression-run', 'not run: no scratch repository'))
  } finally {
    removeRecursive(io)
  }
  return { checks, aborted }
}

/**
 * Run every check.
 *
 * @param {object} ctx opened with `checkWorkRoot: false, checkGit: false` (both are reported here)
 * @param {{ signal?: AbortSignal | null, commands?: boolean }} [options] `commands: false` leaves out the
 *   two checks that run setup and regression (they need the supervisor lock)
 * @returns {Promise<{ ok: boolean, failed: number, warnings: number, aborted: boolean,
 *   checks: { id: string, status: 'pass' | 'fail' | 'warn' | 'skip', detail: string }[] }>} `ok` is false
 *   when a check failed; `aborted` when a signal cut a command short (its check is then not a verdict)
 */
export async function runDoctor(ctx, { signal = null, commands = true } = {}) {
  const { config } = ctx
  const checks = []
  const add = (id, status, detail) => checks.push({ id, status, detail })

  const git = await checkGitVersion({ env: ctx.env })
  add('git', git.ok ? 'pass' : 'fail', git.detail)
  // A context exists only for a configuration that validates; the CLI reports an invalid one itself.
  add('config', 'pass', 'config.json is valid')

  const workRoot = checkWorkRoot({ repo: ctx.repo, stateDir: ctx.stateDir, workRoot: ctx.workRoot })
  add('work-root', workRoot.ok ? 'pass' : 'fail', workRoot.ok ? ctx.workRoot : workRoot.problems.map((problem) => problem.message).join('; '))

  // FLOW.md F21.4: a fallback of a DSH worker runs without the ratchet-gate plugin's live controls (the scope
  // guard, the budget after a pass, the deny list, guidance in a try); the done gate still enforces the scope.
  for (const [name, runner] of Object.entries(config.runners)) {
    const plain = (runner.fallback ?? []).filter((other) => runner.preset === 'dsh' && config.runners[other]?.preset !== 'dsh')
    if (plain.length > 0) add(`fallback ${name}`, 'warn', `${name} is a DSH runner; its fallback ${plain.join(', ')} loads no ratchet-gate plugin, so a try on it has no live scope guard, after-pass budget or deny list (the done gate still checks scope afterwards)`)
  }

  const sealed = ctx.integrity.verify({ restore: false })
  add('integrity', sealed.ok ? 'pass' : 'fail', sealed.ok
    ? 'the integrity manifest describes the state directory'
    : `changed outside ratchet: ${sealed.violations.map((violation) => `${violation.path} (${violation.reason})`).join(', ')}. If the change is yours, run "ratchet trust"`)

  // A state file or a task file that cannot be read is a finding, not a reason for doctor to give up.
  let state = null
  try {
    state = loadState(ctx)
    add('state', 'pass', `state.json is readable (tick ${state.tick})`)
  } catch (error) {
    if (!isRatchetError(error, 'E_STATE_INVALID')) throw error
    add('state', 'fail', error.message)
  }

  const halted = exists(ctx.paths.halt())
  const pause = readPause(ctx)
  add('sentinels', halted || pause !== null ? 'warn' : 'pass', halted
    ? 'the supervisor is halted (HALT exists): ticks do nothing until "ratchet unhalt"'
    : pause !== null ? `the supervisor is paused (PAUSE exists): ticks do nothing until ${pause.until === null ? '"ratchet resume"' : `${pause.until}, when it resumes by itself, or "ratchet resume"`}` : 'neither HALT nor PAUSE exists')

  const goal = goalProblem(ctx)
  add('goal', goal === null ? 'pass' : 'fail', goal ?? 'GOAL.md is the approved goal')

  let main = null
  let tip = null
  let branchesOk = false
  if (git.ok) {
    main = await ctx.git.resolveRef(`refs/heads/${config.mainBranch}`)
    const integration = await ctx.git.resolveRef(integrationRef(config))
    const problems = []
    if (main === null) problems.push(`the main branch ${config.mainBranch} does not exist`)
    if (integration === null) {
      // Once state.json records a tip, "ratchet init" refuses (the project exists): the branch is restored
      // at that tip, and a tick that halted on the missing ref (section 7.5, ref check) is released.
      const tip = state?.integration ?? null
      problems.push(tip === null
        ? `the integration branch ${config.integrationBranch} does not exist (run "ratchet init")`
        : `the integration branch ${config.integrationBranch} does not exist, but state.json records its tip ${tip}: "ratchet restore" makes it again at that tip (FLOW.md F19), then run "ratchet unhalt" if a tick halted on it`)
    } else if (state !== null) {
      try {
        const refs = await checkRefs(ctx, { state })
        for (const violation of refs.violations) {
          const remedy = violation.ref === integrationRef(config) ? ' ("ratchet restore" puts it back, and keeps the commits it was moved to)' : ''
          problems.push(`${violation.ref} is ${violation.actual ?? 'missing'}, the ledger expects ${violation.expected ?? 'no such ref'}${remedy}`)
        }
      } catch (error) {
        if (!isRatchetError(error, 'E_LEDGER_INVALID')) throw error
        problems.push(`the refs could not be compared with the ledger: ${error.message}`)
      }
    }
    branchesOk = problems.length === 0
    add('branches', branchesOk ? 'pass' : 'fail', branchesOk ? `${config.mainBranch} and ${config.integrationBranch} exist; ratchet's refs are where the ledger says` : problems.join('; '))

    tip = integration

    const checkouts = await ctx.git.branchCheckouts(config.integrationBranch)
    add('integration-checkout', checkouts.length === 0 ? 'pass' : 'fail', checkouts.length === 0
      ? `${config.integrationBranch} is not checked out in any worktree`
      : `${config.integrationBranch} is checked out in ${checkouts.join(', ')}: ratchet does not advance a checked-out branch, so nothing is integrated (hold integration-checked-out). Check out another branch there`)
  } else {
    add('branches', 'skip', 'not checked: git is unusable')
    add('integration-checkout', 'skip', 'not checked: git is unusable')
  }

  add('roles', config.roles.worker.length === 0 ? 'fail' : 'pass', config.roles.worker.length === 0
    ? 'roles.worker is empty: name at least one worker runner (a tick refuses to run without one)'
    : `worker tiers: ${config.roles.worker.join(', ')}; planner: ${config.roles.planner ?? 'none'}; verifier: ${config.roles.verifier ?? 'none'}; auditor: ${config.roles.auditor ?? 'none'}`)
  if (config.mission.enforce) {
    const problems = missionProblems(ctx)
    add('mission', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : 'requirements retain original source and structured acceptance checks')
  }
  if (config.roles.manager && !config.mission.enforce) add('manager-alignment', 'warn', 'manager is configured but structured mission enforcement is off')
  if (config.execution.backend === 'systemd' && process.platform !== 'linux') add('execution', 'fail', 'hard resource isolation needs a Linux execution host; no unbounded fallback')
  checks.push(...runnerChecks(ctx))
  checks.push(...confinementChecks(ctx))
  for (const [name, runner] of Object.entries(config.runners)) {
    if (runner.preset !== 'command' || runner.format !== 'text') continue
    add(`monitor ${name}`, 'warn', `runner ${name} uses text output and is not watched for trespass or repeated calls or repeated errors; no tool-call events are available. Content stalls, silence, time limits, halt and cancel still work.`)
  }

  add('protected', config.project.protected.length === 0 ? 'fail' : 'pass', config.project.protected.length === 0
    ? 'project.protected is empty: name what no worker may change (test directories, test-runner and build configuration, package manifests and lockfiles, benchmark scripts)'
    : `project.protected: ${config.project.protected.join(', ')}`)

  const { regression } = config.project
  if (!hasCommand(regression.cmd)) add('regression', 'fail', 'project.regression.cmd is empty: without a regression command nothing checks that accepted work keeps the rest working')
  else if (regression.format === 'exit') add('regression', 'warn', 'project.regression.format is "exit": it cannot detect deleted, skipped or undiscovered tests (use "count" or "tap")')
  else add('regression', 'pass', `project.regression.format is "${regression.format}"`)

  if (config.verification.mode === 'off') add('verification', 'warn', 'verification.mode is "off": no verifier and no canary run, and every accepted task is flagged unverified')
  else if (state === null) add('verification', 'warn', 'whether verification is available cannot be told: state.json is unreadable')
  else {
    const available = verificationAvailability(ctx, { state })
    add('verification', available.available ? 'pass' : 'warn', available.available
      ? `verification.mode is "${config.verification.mode}" and the verifier ${available.runner} is available`
      : `verification is not available now: ${available.detail}${available.reason === 'canary' ? ' (run "ratchet canary")' : ''}`)
  }

  const unmetered = unmeteredRunners(config)
  add('budget', unmetered.length === 0 ? 'pass' : 'warn', unmetered.length === 0
    ? 'every frontier runner reports its cost, or none is configured'
    : `unmetered frontier runners (their format cannot report a cost; they are charged by run time): ${unmetered.join(', ')}`)

  const decisions = decisionsSize(ctx)
  add('decisions', decisions.overLimit ? 'warn' : 'pass', decisions.overLimit
    ? `DECISIONS.md is ${decisions.chars} characters, over brief.decisionsMaxChars (${decisions.limit}): consolidate it and apply it with "ratchet decisions set --file PATH"`
    : `DECISIONS.md is ${decisions.chars} of ${decisions.limit} characters`)

  // NX-23 (QUALITY.md, "Two supported configurations"): the defaults and the preset are supported; these are not.
  const experimental = experimentalKeys(config)
  add('experimental', experimental.length === 0 ? 'pass' : 'warn', experimental.length === 0
    ? 'no experimental setting is set'
    : `experimental, outside the supported configurations: ${experimental.map((entry) => `${entry.key} (${entry.why})`).join('; ')}`)

  const stewardTests = tip === null ? null : await stewardshipTestsCheck(ctx, tip)
  if (stewardTests !== null) checks.push(stewardTests)

  checks.push(...dshChecks(ctx))

  let aborted = false
  if (commands && git.ok) {
    if (!workRoot.ok) {
      // A scratch repository lives under the work root: in a misplaced one it would be written into the
      // user's working tree or the state directory (section 2), which doctor never touches.
      const why = 'not run: the work root is misplaced (see work-root), and doctor makes no scratch repository there'
      checks.push({ id: 'setup', status: 'skip', detail: why }, { id: 'regression-run', status: 'skip', detail: why })
    } else {
      const ran = await commandChecks(ctx, main, signal)
      checks.push(...ran.checks)
      aborted = ran.aborted
    }
  }

  const failed = checks.filter((check) => check.status === 'fail').length
  const warnings = checks.filter((check) => check.status === 'warn').length
  return { ok: failed === 0, failed, warnings, aborted, checks }
}

/**
 * A doctor report as text, one check per line and a summary.
 * @param {{ failed: number, warnings: number, checks: { id: string, status: string, detail: string }[] }} report
 * @returns {string}
 */
export function doctorText(report) {
  const label = { pass: 'ok  ', fail: 'FAIL', warn: 'warn', skip: 'skip' }
  const lines = report.checks.map((check) => `${label[check.status] ?? check.status} ${check.id}: ${check.detail}`)
  lines.push(report.failed === 0
    ? `doctor: no check failed${report.warnings === 0 ? '' : `, ${report.warnings} warning(s)`}`
    : `doctor: ${report.failed} check(s) failed${report.warnings === 0 ? '' : `, ${report.warnings} warning(s)`}`)
  return `${lines.join('\n')}\n`
}
