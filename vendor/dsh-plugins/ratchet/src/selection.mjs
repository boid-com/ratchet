/**
 * Affected tests (FLOW.md F11.7, FL-11b): under the batched schedule a done gate runs the suite's targets a
 * change can break, chosen by the project, while the batch keeps running everything and keeps bisecting.
 *
 * The project chooses, Ratchet checks: `project.regression.select` is a command (it reads the changed paths
 * from the file named by `RATCHET_CHANGED_FILES`, one per line, and prints the targets to run, one per line)
 * or a map of path globs to targets. Ratchet never guesses a mapping. Whatever the selector says is safe to
 * act on only because the batch runs every target later: a selector that prints nothing for a change to
 * source, or fails, means "all"; a batch whose culprit failed a test its try did not run journals
 * `selection.miss`.
 */
import { writeFileSync } from 'node:fs'
import { readTextIfExists } from './fsx.mjs'
import { extname, join } from 'node:path'
import { matchAny } from './globs.mjs'
import { judgeRerun, runRegression, runStep, suiteEnv } from './regression.mjs'
import { shellQuote } from './steward.mjs'

/** Targets a selector may name before its answer is treated as "all". */
export const MAX_TARGETS = 1000

/**
 * Whether a path counts for the rule "nothing selected for a change to source means all": what
 * `health.include` covers, minus `health.exclude` and the protected paths. Not the code-health sensors'
 * built-in exclusions (data files, lock files): a change to a data file can break a test, so an empty answer
 * for it runs everything.
 * @param {object} config
 * @param {string} path
 * @returns {boolean}
 */
export function isSource(config, path) {
  return matchAny(config.health.include, path) && !matchAny([...config.health.exclude, ...config.project.protected], path)
}

/**
 * The targets of a map selector: the union of the entries whose globs match a changed path. A changed source
 * path no entry matches makes it "all".
 * @param {readonly { paths: string[], targets: string[] }[]} map
 * @param {readonly string[]} changed
 * @param {(path: string) => boolean} source
 * @returns {{ all: boolean, targets: string[], reason: string }}
 */
export function mapTargets(map, changed, source) {
  const targets = new Set()
  for (const path of changed) {
    const entries = map.filter((entry) => matchAny(entry.paths, path))
    if (entries.length === 0 && source(path)) return { all: true, targets: [], reason: `no entry of the selection map covers ${path}` }
    for (const entry of entries) for (const target of entry.targets) targets.add(target)
  }
  return { all: false, targets: [...targets].sort(), reason: '' }
}

/**
 * Read a command selector's answer: one target per line, blank lines and `#` comments ignored.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseTargets(stdout) {
  return [...new Set(stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')))].sort()
}

/**
 * Choose the targets the done gate runs for a candidate (FLOW.md F11.7). Never throws for the selector's
 * sake: a selector that fails, times out or prints too much means "all".
 *
 * A change to a protected file (what decides or runs the tests) is checked by all of them, and a command
 * selector runs as the base commit has its script, never as the candidate has it: a worker cannot narrow its
 * own gate.
 *
 * @param {object} ctx
 * @param {{ cwd: string, changed: readonly string[], io: string, base: string, protectedGlobs?: readonly string[], signal?: AbortSignal | null }} options
 *   `cwd` is the candidate's checkout (after setup); `io` a directory outside it for the changed-files file,
 *   the selector's script and the output; `base` the commit the candidate is compared with
 * @returns {Promise<{ all: boolean, targets: string[], by: 'cmd' | 'map', reason: string, failed: boolean }>}
 *   `all`: run the whole suite; `targets`: otherwise, what to run (empty: nothing to run, the change touches
 *   no source)
 */
export async function selectTargets(ctx, { cwd, changed, io, base, protectedGlobs = [], signal = null }) {
  const { select } = ctx.config.project.regression
  const source = (path) => isSource(ctx.config, path)
  const by = Array.isArray(select.map) ? 'map' : 'cmd'
  const guarded = changed.find((path) => matchAny([...ctx.config.project.protected, ...protectedGlobs], path) || path === select.script)
  if (guarded !== undefined) return { all: true, targets: [], by, reason: `the change touches ${guarded}, which is protected: the whole suite runs`, failed: false }
  const touchesSource = changed.some(source)
  const decide = (by, chosen) => {
    if (chosen.all) return { all: true, targets: [], by, reason: chosen.reason, failed: chosen.failed === true }
    if (chosen.targets.length > MAX_TARGETS) return { all: true, targets: [], by, reason: `the selector named ${chosen.targets.length} targets (more than ${MAX_TARGETS})`, failed: false }
    if (chosen.targets.length === 0 && touchesSource) return { all: true, targets: [], by, reason: 'the selector named no target for a change to source', failed: false }
    return { all: false, targets: chosen.targets, by, reason: '', failed: false }
  }
  if (Array.isArray(select.map)) return decide('map', mapTargets(select.map, changed, source))
  const script = await ctx.git.readFile(base, select.script)
  if (script === null || script.data === null || script.truncated) return decide('cmd', { all: true, targets: [], reason: `the selector's script ${select.script} is not a file of the base commit`, failed: true })
  const copy = join(io, `selector${extname(select.script)}`)
  writeFileSync(copy, script.data)
  const changedFile = join(io, 'changed-files.txt')
  const targetsFile = join(io, 'targets.txt')
  writeFileSync(changedFile, changed.length === 0 ? '' : `${changed.join('\n')}\n`)
  // Its standard output alone is the answer; what it says on stderr goes to the log beside it.
  const cmd = `( ${select.cmd.replaceAll(select.script, shellQuote(copy))}\n) > ${shellQuote(targetsFile)}`
  const result = await runStep(ctx, { cmd, timeoutSec: select.timeoutSec, cwd, outputFile: join(io, 'select.out'), env: { RATCHET_CHANGED_FILES: changedFile }, signal })
  if (result.state !== 'pass') return decide('cmd', { all: true, targets: [], reason: `the selector ${result.state === 'fail' ? 'failed' : 'did not decide'} (${result.detail})`, failed: true })
  return decide('cmd', { all: false, targets: parseTargets(readTextIfExists(targetsFile) ?? '') })
}

/**
 * The names a run of the suite failed: TAP descriptions with a failing result, or the whole suite.
 * @param {object} measurement `regression.measureRun`
 * @returns {string[]}
 */
function failedNames(measurement) {
  const named = Object.keys(measurement.failed ?? {}).sort()
  return named.length > 0 ? named : measurement.state === 'fail' ? ['*'] : []
}

/**
 * The regression step of a done gate that selects (FLOW.md F11.7): choose the targets, run them (or the whole
 * suite when the answer is "all"), and judge the run on its own, since under the batched schedule there is no
 * baseline of the base commit: the tip is green until a batch says otherwise. A failure is run once more, as
 * the full step does, and one that passes the second time is flaky, not a failure.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.cwd the candidate's checkout, after setup
 * @param {readonly string[]} options.changed the paths the candidate changes against its base
 * @param {string} options.io a directory of this gate for the selector's files
 * @param {string} options.base the commit the candidate is compared with (its selector script is run)
 * @param {readonly string[]} [options.protectedGlobs] the task's protected globs, beside the project's
 * @param {string} options.outputFile
 * @param {string} options.rerunOutputFile
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<object>} shaped like `regression.regressionStep`'s result (state, flaky, comparison,
 *   rerun, result, tail, detail, measurement), plus `selection { by, all, targets, reason, failed }`; state
 *   `deferred` when nothing was selected for a change that touches no source
 */
export async function selectedStep(ctx, { cwd, candidate = null, allowProposed = false, changed, io, base: baseCommit, protectedGlobs = [], outputFile, rerunOutputFile, signal = null }) {
  const selection = await selectTargets(ctx, { cwd, changed, io, base: baseCommit, protectedGlobs, signal })
  if (selection.failed) ctx.journal.append('selection.failed', { detail: selection.reason })
  if (!selection.all && selection.targets.length === 0) {
    return { configured: true, state: 'deferred', flaky: false, differing: [], comparison: null, rerun: null, result: null, tail: '', detail: 'the change touches no source and the selector named no target; the batched run covers it', selection, measurement: null, rerunMeasurement: null }
  }
  const env = suiteEnv(ctx.config, selection.all ? null : selection.targets)
  const first = await runRegression(ctx, { cwd, candidate, allowProposed, outputFile, env, signal })
  const judge = (measurement) => {
    const lost = failedNames(measurement)
    const state = measurement.state === 'undetermined' ? 'undetermined' : lost.length > 0 || measurement.run !== 'pass' ? 'fail' : 'pass'
    return { state, passCount: measurement.passCount, baselinePassCount: null, gained: [], lost, detail: state === 'fail' ? `failed: ${lost.join('; ')}` : measurement.detail ?? '' }
  }
  const comparison = judge(first.measurement)
  const base = { configured: true, flaky: false, differing: [], comparison, rerun: null, result: first.result, tail: first.result.tail, detail: comparison.detail, selection, measurement: first.measurement, rerunMeasurement: null }
  if (comparison.state !== 'fail') return { ...base, state: comparison.state }
  const second = await runRegression(ctx, { cwd, candidate, allowProposed, outputFile: rerunOutputFile, env, signal })
  const rerun = judge(second.measurement)
  base.rerunMeasurement = second.measurement
  base.rerunMs = second.result?.ms ?? null
  const verdict = judgeRerun(comparison, rerun)
  if (!verdict.flaky) return { ...base, state: 'fail', rerun }
  return { ...base, state: 'undetermined', flaky: true, differing: verdict.differing, rerun, detail: `the selected tests failed once and ${rerun.state === 'pass' ? 'passed' : 'lost different tests'} when run again` }
}
