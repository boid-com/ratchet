import { migrationPolicy } from './migration-policy.mjs'
/**
 * The regression step (DESIGN.md section 4 "regression.format", section 7.2 step 7, section 6.1 step 7):
 *
 * - the three formats: `exit`, `count` (sum of the first capture group over all matches) and `tap`
 *   (result lines, SKIP and TODO directives, per-description occurrence counts);
 * - the baseline of an integration tip: measured in a scratch repository after setup and cached in
 *   `state.baselines`, keyed by commit;
 * - the comparison of a candidate with its baseline, reporting gained and lost tests;
 * - the single re-run that tells a flaky suite from a regression;
 * - for the batched schedule of section 7.10: whether the step is deferred, and how the suite on a commit
 *   is judged against the last commit it passed on (`judgeSuite`).
 *
 * It also holds the step runner the gates share (`runStep`, `stepReceipt`) and `changeState`, the one way
 * the deterministic gates write `state.json`.
 *
 * Nothing here treats `undetermined` as `pass`: a suite that could not be run, printed no count or no
 * result line, or whose output was cut off, is `undetermined`.
 */
import { evidenceCollector } from './evidence.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withActivity } from './activity.mjs'
import { hasCommand } from './config.mjs'
import { recordRun, suiteOutcomes } from './test-runs.mjs'
import { REGRESSION_SUITE } from './test-ids.mjs'
import { runProjectCommand, runArgv } from './exec.mjs'
import { removeRecursive, sha256 } from './fsx.mjs'
import { sharedCall } from './pipeline.mjs'
import { loadState, updateState } from './state.mjs'

/** How many baselines `state.baselines` keeps (the newest by measurement time). */
export const BASELINE_KEEP = 8

/** Reasons of a command result that come from its exit status rather than from a kill or a failure to run. */
const EXIT_REASONS = Object.freeze(['exit', 'exit-code'])

/**
 * Change `state.json` in one critical section of the integrity manifest and, when the caller holds a
 * state document in memory, apply the same change to it, so neither copy loses the change.
 *
 * @param {object} ctx
 * @param {object | null | undefined} state the caller's in-memory state document, or null
 * @param {(state: object) => void} change edits the state it is given, in place
 * @returns {object} the state as written
 */
export function changeState(ctx, state, change) {
  const written = updateState(ctx, (current) => {
    change(current)
  })
  if (state !== null && state !== undefined) change(state)
  return written
}

/**
 * Run one configured command as a gate step. An empty command is a step that is not configured: it is
 * not run and its result is `{ configured: false, state: "skipped" }` (section 4, "Empty commands").
 *
 * @param {object} ctx
 * @param {{ cmd: string, timeoutSec: number, cwd: string, outputFile?: string | null, env?: Record<string, string | null | undefined>, signal?: AbortSignal | null }} step
 * @returns {Promise<object>} `{ configured: false, state: 'skipped' }`, or the tri-state result of
 *   `exec.runProjectCommand` plus `configured: true`
 */
export async function runStep(ctx, { cmd, timeoutSec, cwd, outputFile = null, env = {}, signal = null }) {
  if (!hasCommand(cmd)) return { configured: false, state: 'skipped' }
  const policy = Object.hasOwn(ctx.config.checks ?? {}, cmd) ? ctx.config.checks[cmd] : null
  const collector = policy ? evidenceCollector(policy, { cwd }) : null
  const inputs = ctx.gateInputs?.verify(cwd)
  const source = policy && !inputs ? await runArgv({ argv: ['git', 'rev-parse', 'HEAD^{tree}'], cwd, timeoutSec: 5, env: ctx.env }) : null
  const sourceTree = inputs ? inputs.tree : (source?.state === 'pass' ? source.stdout.trim() : null)
  const checkEnv = inputs ? { ...env, RATCHET_ARTIFACTS: inputs.artifacts } : env
  const result = await runProjectCommand(ctx, { cmd, cwd, timeoutSec, outputFile,
    env: collector ? { ...checkEnv, RATCHET_CHECK_RUN_ID: collector.runId, RATCHET_SOURCE_TREE: sourceTree ?? '' } : checkEnv, signal,
    argv: policy?.argv ?? null, onData: collector?.feed ?? null })
  if (inputs) ctx.gateInputs.verify(cwd, { bytes: true })
  const graded = collector ? collector.finish(result) : result
  if (graded.evidence) graded.evidence.sourceTree = sourceTree
  return { ...graded, configured: true }
}

/**
 * The receipt entry of a step (section 7.2 step 9).
 * @param {object | null} result from `runStep`, or null for a step that did not run
 * @param {{ cmd?: string | null }} [options] `cmd`: include the command string in the entry
 * @returns {object} `{ state: "skipped" }` or `{ cmd?, state, exitCode, ms, outputSha256, truncated }`
 */
export function stepReceipt(result, { cmd = null } = {}) {
  const head = cmd === null ? {} : { cmd }
  if (result === null || result === undefined || result.state === 'skipped') return { ...head, state: 'skipped' }
  return {
    ...head,
    state: result.state,
    exitCode: result.exitCode,
    ms: Math.round(result.ms),
    outputSha256: result.outputSha256,
    truncated: result.truncated,
    ...(result.evidence ? { evidence: result.evidence } : {}),
  }
}

/**
 * Parse one TAP result line. Leading whitespace has been stripped by the caller.
 *
 * The description is the text after the test number (and the conventional ` - `) up to the directive or
 * comment section. That section starts at a `# SKIP` / `# TODO` directive, or at a `#` that stands as a
 * word of its own (whitespace before it, whitespace or the end of the line after it), as in node-tap's
 * `ok 1 - test/a.js # time=12.3ms`: a timing or other comment there is not part of the test's identity.
 * A `#` inside a word (`issue #12`) or escaped (`\#`) belongs to the description.
 *
 * @param {string} line
 * @returns {{ ok: boolean, directive: 'SKIP' | 'TODO' | null, description: string } | null} null when the
 *   line is not an `ok` / `not ok` line
 */
export function parseTapLine(line) {
  const match = /^(not ok|ok)(?=$|[ \t])[ \t]*(.*)$/.exec(line)
  if (match === null) return null
  let rest = match[2]
  // The test number, then the conventional " - " before the description.
  rest = rest.replace(/^\d+(?=$|[ \t#-])[ \t]*/, '')
  rest = rest.replace(/^-(?=$|[ \t])[ \t]*/, '')
  let directive = null
  const mark = /(?:^|[ \t])#[ \t]*(skip|todo)(?![A-Za-z0-9_])/i.exec(rest)
  if (mark !== null) {
    directive = mark[1].toUpperCase()
    rest = rest.slice(0, mark.index)
  }
  const comment = /(?:^|[ \t])#(?=$|[ \t])/.exec(rest)
  if (comment !== null) rest = rest.slice(0, comment.index)
  return { ok: match[1] === 'ok', directive, description: rest.trim() }
}

/**
 * Count the result lines of TAP output (section 4, `tap`): `ok` / `not ok` lines after stripping leading
 * whitespace, so subtests count. A line with a `# SKIP` or `# TODO` directive is not a pass (and not a
 * failure). A test is identified by its description without the number.
 *
 * @param {string} text
 * @returns {{ resultLines: number, passCount: number, passed: Record<string, number>, failed: Record<string, number>, present: string[] }}
 *   `passed` and `failed` map a description to its number of passing and failing occurrences; `present`
 *   lists every description that has a result line of any kind
 */
export function parseTap(text) {
  const passed = new Map()
  const failed = new Map()
  const present = new Set()
  let resultLines = 0
  let passCount = 0
  for (const raw of text.split('\n')) {
    const parsed = parseTapLine(raw.replace(/\r$/, '').trimStart())
    if (parsed === null) continue
    resultLines += 1
    present.add(parsed.description)
    if (parsed.directive !== null) continue
    const counts = parsed.ok ? passed : failed
    counts.set(parsed.description, (counts.get(parsed.description) ?? 0) + 1)
    if (parsed.ok) passCount += 1
  }
  return { resultLines, passCount, passed: Object.fromEntries(passed), failed: Object.fromEntries(failed), present: [...present] }
}

/**
 * True only when a complete top-level TAP plan accounts for every numbered result.
 * Indented subtests do not contribute to the outer plan.
 */
export function completeTapPlan(output) {
  if (typeof output !== 'string') return false
  let plan = null
  let count = 0
  let leading = false
  for (const line of output.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*Bail out!/i.test(line)) return false
    const result = /^(?:ok|not ok)\s+(\d+)(?:\s|$)/.exec(line)
    if (result) {
      if ((plan !== null && !leading) || Number(result[1]) !== count + 1) return false
      count += 1
      continue
    }
    const match = /^1\.\.(\d+)(?:\s*#.*)?\s*$/.exec(line)
    if (match) {
      if (plan !== null) return false
      plan = Number(match[1])
      leading = count === 0
    }
  }
  return plan !== null && plan > 0 && plan === count
}

/**
 * Hash complete, unambiguous TAP failure diagnostics and the surrounding TAP transcript.
 * Only known volatile metadata inside a failure block is ignored; all surrounding output remains exact.
 * A failure without a complete diagnostic block is not suitable for reusing a diagnosis.
 */
function tapFailureEvidence(output, failed) {
  if (typeof output !== 'string' || !failed || typeof failed !== 'object' || Array.isArray(failed)) return null
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  const failures = []
  const transcript = []
  let transcriptBytes = 0
  const counts = Object.create(null)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const parsed = parseTapLine(line.trimStart())
    if (parsed === null || parsed.ok || parsed.directive !== null) {
      transcriptBytes += Buffer.byteLength(line, 'utf8') + 1
      if (transcriptBytes > 2 * 1024 * 1024 || transcript.length >= 20000) return null
      transcript.push(line)
      continue
    }
    // Nested or unlabeled failures cannot be unambiguously paired with their diagnostics.
    if (line !== line.trimStart() || !parsed.description || lines[i + 1] !== '  ---') return null
    if (transcript.length >= 20000) return null
    // Preserve the position of each failure relative to nearby comments and other output.
    transcript.push({ failure: failures.length })
    const diagnostic = []
    let hasError = false
    let sawError = false
    let errorBlock = false
    let closed = false
    let bytes = 0
    i += 2
    for (; i < lines.length; i += 1) {
      const detail = lines[i]
      if (detail === '  ...') { closed = true; break }
      bytes += Buffer.byteLength(detail, 'utf8') + 1
      if (bytes > 8192 || !detail.startsWith('  ') || parseTapLine(detail.trimStart()) !== null) return null
      const error = /^  error:\s*(.*)$/.exec(detail)
      if (error) {
        if (sawError) return null
        sawError = true
        if (/^[|>][-+]?\s*$/.test(error[1])) errorBlock = true
        else {
          const value = error[1].replace(/^['"]|['"]$/g, '').trim()
          if (value && !/^(?:null|~|undefined|test failed|failed|error|assertionerror|\[\]|\{\})$/i.test(value)) hasError = true
        }
      } else if (errorBlock && /^    \S/.test(detail)) {
        hasError = !/^(?:null|~|undefined|test failed|failed|error|assertionerror)$/i.test(detail.trim())
        errorBlock = false
      } else if (errorBlock && /^  \S/.test(detail)) {
        return null
      }
      // Node TAP's duration field is timing metadata. Keep run IDs because their provenance is unknown.
      if (/^  duration_ms: \d+(?:\.\d+)?\s*$/.test(detail)) continue
      diagnostic.push(detail)
    }
    if (!closed || !hasError || failures.length >= 100) return null
    failures.push({ name: parsed.description, resultLine: line, diagnostic })
    counts[parsed.description] = (counts[parsed.description] ?? 0) + 1
  }
  if (failures.length === 0) return null
  const canonical = (object) => Object.entries(object).sort(([a], [b]) => a.localeCompare(b))
  if (JSON.stringify(canonical(counts)) !== JSON.stringify(canonical(failed))) return null
  return {
    digest: sha256(JSON.stringify({ failures, transcript })),
    excerpt: failures.map((failure) => [failure.resultLine, ...failure.diagnostic].join('\n')).join('\n'),
  }
}

export function tapFailureDiagnostics(output, failed) {
  return tapFailureEvidence(output, failed)?.digest ?? null
}

/**
 * The count of section 4, `count`: the sum of the first capture group over all matches of the pattern.
 * The pattern is applied with the `g` and `m` flags, so `^` and `$` match at line boundaries.
 *
 * @param {string} text
 * @param {string} pattern `project.regression.passCountRegex`
 * @returns {{ count: number | null, matches: number }} `count` is null when nothing matched, the pattern
 *   is not usable, or a matched group is not a non-negative number
 */
export function parseCount(text, pattern) {
  let regex
  try {
    regex = new RegExp(pattern, 'gm')
  } catch {
    return { count: null, matches: 0 }
  }
  let count = 0
  let matches = 0
  for (const match of text.matchAll(regex)) {
    matches += 1
    const group = match[1]
    if (typeof group !== 'string' || !/^\d+(?:\.\d+)?$/.test(group.trim())) return { count: null, matches }
    count += Number(group.trim())
  }
  return matches === 0 || !Number.isFinite(count) ? { count: null, matches } : { count, matches }
}

/**
 * Turn one run of the regression command into a measurement.
 *
 * `state` judges the run on its own, as a baseline would be judged: under `exit` it is the command's
 * state; under `count` it is `undetermined` without a count; under `tap` it is `undetermined` without a
 * result line. `run` is the command's own tri-state.
 *
 * @param {object} options
 * @param {'exit' | 'count' | 'tap'} options.format
 * @param {{ state: string, reason: string, detail: string, exitCode: number | null, truncated: boolean }} options.result the command result
 * @param {string} options.output the stored output of the command
 * @param {string} [options.passCountRegex]
 * @returns {{ format: string, state: 'pass' | 'fail' | 'undetermined', run: string, runReason: string, exitCode: number | null, passCount: number | null, passed: Record<string, number> | null, failed: Record<string, number> | null, present: string[] | null, detail: string }}
 */
export function measureRun({ format, result, output, passCountRegex = '' }) {
  const measurement = {
    format,
    state: result.state,
    run: result.state,
    runReason: result.reason,
    exitCode: result.exitCode,
    passCount: null,
    passed: null,
    failed: null,
    present: null,
    detail: result.detail,
  }
  if (format === 'exit') return measurement
  if (result.truncated) {
    return { ...measurement, state: 'undetermined', detail: 'the output was larger than limits.maxOutputBytes and was cut, so its results cannot be counted' }
  }
  if (format === 'count') {
    const { count } = parseCount(output, passCountRegex)
    measurement.passCount = count
    if (result.state === 'undetermined') return measurement
    if (count === null) return { ...measurement, state: 'undetermined', detail: 'passCountRegex matched nothing in the output' }
    return measurement
  }
  const tap = parseTap(output)
  measurement.passCount = tap.passCount
  measurement.passed = tap.passed
  measurement.failed = tap.failed
  measurement.present = tap.present
  if (!EXIT_REASONS.includes(result.reason)) return { ...measurement, state: 'undetermined' }
  if (tap.resultLines === 0) return { ...measurement, state: 'undetermined', detail: 'the output has no TAP result line' }
  return measurement
}

/**
 * The environment a run of the suite gets (FLOW.md F11.7): `RATCHET_JOBS` when `project.regression.jobs` is
 * set, and the selected targets, one per line, in `RATCHET_TEST_TARGETS`.
 * @param {object} config
 * @param {readonly string[] | null} [targets] null: the whole suite
 * @returns {Record<string, string>}
 */
export function suiteEnv(config, targets = null) {
  const { jobs } = config.project.regression
  return {
    ...(Number.isInteger(jobs) ? { RATCHET_JOBS: String(jobs) } : {}),
    // A whole run removes any RATCHET_TEST_TARGETS the supervisor itself was started with.
    RATCHET_TEST_TARGETS: targets === null ? null : targets.join('\n'),
    // A configured retirement registry is sealed with project config and shared with discovery.
    RATCHET_MIGRATION_RETIRED_FILES: Array.isArray(config.project.regression.migration?.retiredFiles)
      ? JSON.stringify(config.project.regression.migration.retiredFiles) : null,
  }
}

/**
 * Run `project.regression` in a directory and measure it.
 *
 * @param {object} ctx
 * @param {{ cwd: string, outputFile: string, signal?: AbortSignal | null }} options `outputFile` is where
 *   the output is stored (it is read back to count results)
 * @returns {Promise<{ configured: boolean, result: object, measurement: object | null }>} `configured`
 *   false (and `result.state` `skipped`) when no regression command is set
 */
export async function runRegression(ctx, { cwd, outputFile, env = suiteEnv(ctx.config), candidate = null, enrollOverride = [], allowDisabled = false, allowProposed = false, signal = null }) {
  const { cmd, timeoutSec, format, passCountRegex } = ctx.config.project.regression
  let policy
  const pinned = (ctx.config.project.regression.migration?.approvedMigrations?.length ?? 0) > 0
    && (loadState(ctx).testMigrationProtection?.enabled !== false || allowDisabled)
  const checkCheckout = async () => {
    if (candidate === null) return false
    const expected = await ctx.git.treeOf(candidate)
    const head = await runArgv({ argv: ['git', 'rev-parse', 'HEAD^{tree}'], cwd, timeoutSec: 10, env: ctx.env, signal })
    const diff = await runArgv({ argv: ['git', 'diff', '--quiet', 'HEAD', '--'], cwd, timeoutSec: 10, env: ctx.env, signal })
    return Boolean(expected && head.state === 'pass' && head.stdout.trim() === expected && diff.state === 'pass')
  }
  try {
    if (pinned && candidate === null) throw new Error('the immutable regression candidate was not provided')
    if (pinned && !(await checkCheckout())) throw new Error('regression checkout does not match its immutable candidate')
    policy = await migrationPolicy(ctx, candidate, { enrollOverride, allowDisabled, allowProposed })
  } catch (error) {
    const result = { configured: true, cmd, state: 'undetermined', reason: 'migration-policy', detail: error.message, exitCode: null, signal: null, timedOut: false, aborted: signal?.aborted === true, ms: 0, outputFile: null, outputBytes: 0, truncated: false, outputError: null, outputSha256: null, tail: error.message }
    const measurement = { format, state: 'undetermined', run: 'undetermined', exitCode: null, passCount: null, passed: null, failed: null, present: null, detail: error.message }
    return { configured: true, result, measurement, failureDiagnostics: null, failureExcerpt: null, migrationPolicy: null }
  }
  const effectiveEnv = { ...env, RATCHET_MIGRATION_RETIRED_FILES: policy.registryConfigured ? JSON.stringify(policy.files) : null }
  const result = await runStep(ctx, { cmd, timeoutSec, cwd, outputFile, env: effectiveEnv, signal })
  if (!result.configured) return { configured: false, result, measurement: null }
  let output = ''
  if (format !== 'exit' && result.outputError === null) {
    try {
      output = readFileSync(outputFile, 'utf8')
    } catch (error) {
      return {
        configured: true,
        result,
        measurement: { ...measureRun({ format: 'exit', result, output: '' }), format, state: 'undetermined', detail: `the output could not be read back: ${error.message}` },
      }
    }
  }
  let measurement = measureRun({ format, result, output, passCountRegex })
  if (pinned) {
    try {
      if (!(await checkCheckout())) throw new Error('regression checkout changed during execution')
      const after = await migrationPolicy(ctx, candidate, { enrollOverride, allowDisabled, allowProposed })
      if (after.policySha256 !== policy.policySha256) measurement = { ...measurement, state: 'undetermined', detail: 'candidate migration policy changed during regression' }
    } catch (error) {
      measurement = { ...measurement, state: 'undetermined', detail: 'could not recheck candidate migration policy: ' + error.message }
    }
  }
  const tapPlanComplete = format === 'tap' && !result.truncated && result.outputError === null && completeTapPlan(output)
  if (pinned && !tapPlanComplete) measurement = { ...measurement, state: 'undetermined', detail: 'regression TAP output did not complete its outer plan' }
  const registry = policy.registryConfigured ? policy.files : null
  if (Array.isArray(registry)) {
    const expected = sha256(JSON.stringify(registry))
    const markers = output.split(/\r?\n/).filter((line) => line.startsWith('# RATCHET_MIGRATION_REGISTRY_SHA256 '))
    if (format !== 'tap' || markers.length !== 1 || markers[0] !== `# RATCHET_MIGRATION_REGISTRY_SHA256 ${expected}`) {
      measurement = { ...measurement, state: 'undetermined', detail: 'regression runner did not attest the sealed migration registry' }
    }
  }
  const failureEvidence = format === 'tap' && Object.keys(measurement.failed ?? {}).length > 0 && !result.truncated && result.outputError === null
    ? tapFailureEvidence(output, measurement.failed)
    : null
  // Match the existing output-tail disclosure policy, with an additional hard cap for state size.
  const excerptLimit = Math.min(4000, ctx.config.limits.outputTailChars)
  const failureExcerpt = failureEvidence && excerptLimit > 0 ? failureEvidence.excerpt.slice(0, excerptLimit) : null
  return { configured: true, result, measurement, failureDiagnostics: failureEvidence?.digest ?? null, failureExcerpt, migrationPolicy: policy, tapPlanComplete }
}

/**
 * What a cached baseline was measured with. A baseline measured with another setup or regression command,
 * format or pattern is not this configuration's baseline.
 * @param {object} config `ctx.config`
 * @returns {string}
 */
export function baselineKey(config, state = null, allowProposed = false) {
  const { setup, regression } = config.project
  return sha256(JSON.stringify([setup.cmd, regression.cmd, regression.format, regression.passCountRegex, config.checks ?? {}, config.execution ?? {}, ...(Array.isArray(regression.migration?.retiredFiles) ? [regression.migration.retiredFiles] : []), ...(regression.migration?.approvedMigrations?.length ? [regression.migration.approvedMigrations, 'complete-plan-v1', allowProposed, allowProposed ? (state?.integration ?? null) : null, state?.testMigrationProtection?.enabled ?? null, state?.testMigrationProtection?.paths ?? [], state?.testMigrationProtection?.retiredPaths ?? [], state?.testMigrationProtection?.transactions ?? []] : [])])).slice(0, 16)
}

/**
 * Whether dispatch may proceed on a baseline (section 6.1 step 7): not `fail` under `exit` or `count`,
 * and not `undetermined` under any format.
 * @param {{ state: string, format?: string } | null} entry a `state.baselines` entry
 * @param {string} [format] default: the entry's own format
 * @returns {boolean}
 */
export function baselineAcceptable(entry, format = entry?.format) {
  if (entry === null || entry === undefined) return false
  if (entry.state === 'pass') return true
  return entry.state === 'fail' && format === 'tap'
}

/**
 * The cached baseline of a commit under the current configuration, or null.
 * @param {object} state the state document
 * @param {string} commit
 * @param {object} config `ctx.config`
 * @returns {object | null}
 */
export function cachedBaseline(state, commit, config) {
  const entry = state.baselines?.[commit]
  if (entry === null || typeof entry !== 'object') return null
  if ((config.project.regression.migration?.approvedMigrations?.length ?? 0) > 0 && state.testMigrationProtection?.enabled !== false && entry.tapPlanComplete !== true) return null
  return entry.key === baselineKey(config, state) ? entry : null
}

/**
 * Keep the newest `BASELINE_KEEP` entries, always including `keep`.
 * @param {Record<string, object>} baselines
 * @param {string} keep
 * @returns {Record<string, object>}
 */
function pruneBaselines(baselines, keep) {
  const ids = Object.keys(baselines)
  if (ids.length <= BASELINE_KEEP) return baselines
  const newest = ids
    .filter((id) => id !== keep)
    .sort((a, b) => String(baselines[b]?.at ?? '').localeCompare(String(baselines[a]?.at ?? '')))
    .slice(0, BASELINE_KEEP - 1)
  return Object.fromEntries([keep, ...newest].map((id) => [id, baselines[id]]))
}

/** Baseline measurements under way in this process, by state directory, commit and configuration. */
const measuring = new Map()

/**
 * Whether the regression step is left to the batched runs on the accepted work (section 7.10):
 * `project.regression.schedule` is `"batched"` and a regression command is set.
 * @param {object} config `ctx.config`
 * @returns {boolean}
 */
export function regressionDeferred(config) {
  return config.project.regression.schedule === 'batched' && hasCommand(config.project.regression.cmd)
}

/**
 * Whether a done gate runs the selected targets of the batched suite (FLOW.md F11.7).
 * @param {object} config
 * @returns {boolean}
 */
export function regressionSelected(config) {
  const select = config.project.regression.select ?? null
  return regressionDeferred(config) && select !== null
}

/**
 * Store a baseline entry in `state.baselines` (the newest `BASELINE_KEEP` are kept). A batched run caches
 * a failing measurement of the tip only once it has finished looking for its cause (section 7.10).
 * @param {object} ctx
 * @param {object | null} state the caller's in-memory state document, updated along with the file
 * @param {string} commit
 * @param {object} entry as `measureBaseline` makes it
 * @returns {void}
 */
export function recordBaseline(ctx, state, commit, entry) {
  changeState(ctx, state, (current) => {
    current.baselines = pruneBaselines({ ...current.baselines, [commit]: entry }, commit)
  })
}

/**
 * Measure the regression baseline of a commit (section 7.2 step 7): a scratch repository of the commit,
 * `project.setup`, then `project.regression`. The result is cached in `state.baselines[commit]`.
 *
 * @param {object} ctx
 * @param {{ commit: string, state?: object | null, signal?: AbortSignal | null, cache?: 'always' | 'acceptable' }} options
 *   `state`: the caller's in-memory state document, updated along with the file; `cache`: `acceptable`
 *   caches only an acceptable entry (a batched run's measurement of the tip, section 7.10)
 * @returns {Promise<{ configured: boolean, entry: object | null, acceptable: boolean, tail: string, fresh: boolean, aborted?: boolean }>}
 *   `configured` false and `entry` null when no regression command is set (nothing to measure, nothing
 *   cached, `acceptable` true). `entry` is `{ state, exitCode, passCount, passed, failed, at, format, key,
 *   run, setup, detail }`; `tail` is the end of the output of the step that decided the entry. `aborted`
 *   true means the supervisor's signal cut the measurement short: nothing was cached
 * @throws {RatchetError} `E_GIT...` when the scratch repository cannot be made
 */
export async function measureBaseline(ctx, { commit, state = null, signal = null, cache = 'always', allowProposed = false }) {
  const { project } = ctx.config
  if (!hasCommand(project.regression.cmd)) return { configured: false, entry: null, acceptable: true, tail: '', fresh: true }
  // Gates of a parallel batch ask for the same baseline at the same time: measure it once.
  const flight = `${ctx.stateDir}\0${commit}\0${baselineKey(ctx.config, loadState(ctx), allowProposed)}\0${cache}`
  const running = measuring.get(flight)
  if (running !== undefined) {
    const shared = await running
    if (state !== null && state !== undefined) state.baselines = loadState(ctx).baselines
    return shared
  }
  const measurement = measureBaselineNow(ctx, { commit, state, signal, cache, allowProposed }).finally(() => measuring.delete(flight))
  measuring.set(flight, measurement)
  return measurement
}

/**
 * The measurement behind `measureBaseline`.
 * @param {object} ctx
 * @param {{ commit: string, state: object | null, signal: AbortSignal | null, cache: 'always' | 'acceptable' }} options
 * @returns {Promise<{ configured: boolean, entry: object, acceptable: boolean, tail: string, fresh: boolean }>}
 */
async function measureBaselineNow(ctx, { commit, state, signal, cache, allowProposed }) {
  const { project } = ctx.config
  const scratch = ctx.paths.scratch({ purpose: 'baseline' })
  const io = ctx.paths.io({ purpose: 'baseline' })
  let entry
  let tail = ''
  let aborted = false
  try {
    await ctx.git.withScratch({ commit, dir: scratch }, async (dir) => {
      const setup = await runStep(ctx, { cmd: project.setup.cmd, timeoutSec: project.setup.timeoutSec, cwd: dir, outputFile: join(io, 'setup.out'), signal })
      const base = { at: ctx.clock.iso(), format: project.regression.format, key: baselineKey(ctx.config, loadState(ctx), allowProposed), setup: setup.state }
      if (setup.configured && setup.state !== 'pass') {
        tail = setup.tail
        aborted = setup.aborted === true
        entry = { state: 'undetermined', exitCode: null, passCount: null, passed: null, failed: null, ...base, run: 'skipped', detail: `project.setup did not pass on the baseline: ${setup.detail}` }
        return
      }
      const { result, measurement, failureDiagnostics, failureExcerpt, migrationPolicy: policy, tapPlanComplete } = await runRegression(ctx, { cwd: dir, candidate: commit, allowProposed, outputFile: join(io, 'regression.out'), signal })
      tail = result.tail
      aborted = result.aborted === true
      // QUALITY.md Q4: how long the whole suite takes, as a series: a suite that only grows is a cost every
      // later change pays, and nothing else records it.
      if (!aborted) ctx.journal.append('suite.measured', { commit, state: measurement.state, ms: Number.isFinite(result.ms) ? Math.round(result.ms) : null, passCount: measurement.passCount ?? null })
      if (!aborted) recordRun(ctx, { by: 'batch', commit, suite: REGRESSION_SUITE, full: true, ms: result.ms, outcomes: suiteOutcomes(REGRESSION_SUITE, measurement) })
      const outputTailLimit = Math.min(4000, ctx.config.limits.outputTailChars)
      entry = {
        state: measurement.state,
        exitCode: measurement.exitCode,
        passCount: measurement.passCount,
        passed: measurement.passed,
        failed: measurement.failed,
        ...((ctx.config.project.regression.migration?.approvedMigrations?.length ?? 0) > 0 ? { tapPlanComplete } : {}),
        ...(policy?.active?.length ? { migrationRetiredDescriptions: policy.descriptions } : {}),
        // Preserve the full, untruncated output digest for comparing diagnosed failures.
        // Older baseline records remain usable, but cannot supply this evidence.
        ...((measurement.state === 'fail' || Object.keys(measurement.failed ?? {}).length > 0) && !result.truncated && result.outputError === null && typeof result.outputSha256 === 'string'
          ? { outputSha256: result.outputSha256 }
          : {}),
        ...(failureDiagnostics === null ? {} : { failureDiagnostics }),
        ...(failureExcerpt ? { failureExcerpt } : {}),
        ...((measurement.state === 'fail' || Object.keys(measurement.failed ?? {}).length > 0) && typeof result.tail === 'string' && outputTailLimit > 0
          ? { outputTail: result.tail.slice(-outputTailLimit) }
          : {}),
        ...base,
        run: measurement.run,
        detail: measurement.detail,
      }
    })
  } finally {
    removeRecursive(io)
  }
  // A measurement the supervisor itself cut short says nothing about the commit: it is not cached.
  if (aborted) return { configured: true, entry, acceptable: false, tail, fresh: true, aborted: true }
  const acceptable = baselineAcceptable(entry)
  if (cache === 'always' || acceptable) recordBaseline(ctx, state, commit, entry)
  return { configured: true, entry, acceptable, tail, fresh: true, aborted: false }
}

/**
 * The baseline of a commit: the cached one when it was measured under the current configuration,
 * otherwise a fresh measurement.
 *
 * @param {object} ctx
 * @param {{ commit: string, state?: object | null, remeasure?: 'never' | 'unacceptable' | 'always', signal?: AbortSignal | null, cache?: 'always' | 'acceptable', detail?: string }} options
 *   `remeasure`: `unacceptable` measures again when the cached baseline does not allow dispatch (how the
 *   `baseline` hold clears); `always` ignores the cache. `cache` as for `measureBaseline`; `detail`: what
 *   the progress page says the measurement is for
 * @returns {Promise<{ configured: boolean, entry: object | null, acceptable: boolean, tail: string, fresh: boolean }>}
 *   as `measureBaseline`; `fresh` is false for a cached entry (whose `tail` is empty)
 */
export async function ensureBaseline(ctx, { commit, state = null, remeasure = 'never', signal = null, cache = 'always', detail = 'running the full test suite on the current version' }) {
  if (!hasCommand(ctx.config.project.regression.cmd)) return { configured: false, entry: null, acceptable: true, tail: '', fresh: false }
  const cached = remeasure === 'always' ? null : cachedBaseline(state ?? loadState(ctx), commit, ctx.config)
  if (cached !== null && (remeasure === 'never' || baselineAcceptable(cached))) {
    return { configured: true, entry: cached, acceptable: baselineAcceptable(cached), tail: '', fresh: false }
  }
  // Section 6.4: attempts in flight that need the same tip share one measurement.
  return sharedCall(ctx, `baseline:${commit}${cache === 'always' ? '' : `:${cache}`}`, () => withActivity(
    ctx,
    { kind: 'baseline', detail },
    () => measureBaseline(ctx, { commit, state, signal, cache }),
  ))
}

/**
 * A baseline entry seen as a candidate's run (`measureRun`'s shape), so it can be compared with another
 * baseline by `compareRegression`.
 * @param {object} entry a `state.baselines` entry
 * @returns {object}
 */
function entryAsRun(entry) {
  const decided = entry.run === 'pass' || entry.run === 'fail'
  return {
    format: entry.format,
    state: entry.state,
    run: entry.run === 'skipped' ? 'undetermined' : entry.run,
    runReason: decided ? 'exit' : 'other',
    exitCode: entry.exitCode,
    passCount: entry.passCount,
    passed: entry.passed,
    failed: entry.failed,
    present: entry.passed === null ? null : [...new Set([...Object.keys(entry.passed ?? {}), ...Object.keys(entry.failed ?? {})])],
    detail: entry.detail ?? '',
  }
}

/**
 * Judge the full suite on a commit against the last commit it passed on (section 7.10, "Measuring and
 * judging"): the measurement must be acceptable (section 6.1 step 7) and, compared with `green`'s by the
 * rule of `regression.format`, lose nothing. Without a usable measurement of `green`, being acceptable
 * is enough. Pure.
 *
 * @param {object} entry the `state.baselines` entry of the commit
 * @param {object | null} green the entry of the last commit the suite passed on, or null
 * @returns {{ state: 'pass' | 'fail' | 'undetermined', lost: string[], detail: string }}
 */
export function judgeSuite(entry, green, { retired = [] } = {}) {
  if (entry === null || entry === undefined || entry.state === 'undetermined') {
    return { state: 'undetermined', lost: [], detail: entry?.detail || 'the suite could not be run to a result' }
  }
  if (!baselineAcceptable(entry)) return { state: 'fail', lost: [], detail: entry.detail || `the suite ${entry.run === 'skipped' ? 'could not be set up' : 'failed'}` }
  if (green === null || green === undefined || !baselineAcceptable(green) || green.format !== entry.format) return { state: 'pass', lost: [], detail: '' }
  const compared = compareRegression(green, entryAsRun(entry), { retired })
  return { state: compared.state, lost: compared.lost, detail: compared.detail }
}

/**
 * @param {Record<string, number> | null} counts
 * @param {string} description
 * @returns {number}
 */
function countOf(counts, description) {
  return counts !== null && Object.hasOwn(counts, description) ? counts[description] : 0
}

/**
 * Compare a candidate's regression run with the baseline (section 4, section 7.2 step 7).
 *
 * - `exit`: the candidate's own run decides.
 * - `count`: the candidate's run must pass and its count must not be lower than the baseline's.
 * - `tap`: no description may pass fewer times than on the baseline (a lost test), and a description that
 *   (RR-29: a description listed in `project.regression.retired` is neither needed nor counted)
 *   fails on the baseline must still be present; the exit status counts only when the baseline run passed.
 *
 * @param {object | null} baseline a `state.baselines` entry
 * @param {object} candidate from `measureRun`
 * @returns {{ state: 'pass' | 'fail' | 'undetermined', passCount: number | null, baselinePassCount: number | null, gained: string[], lost: string[], detail: string }}
 */
export function compareRegression(baseline, candidate, { retired = [] } = {}) {
  const gone = new Set(retired)
  const { format } = candidate
  const out = { state: 'undetermined', passCount: candidate.passCount, baselinePassCount: baseline?.passCount ?? null, gained: [], lost: [], detail: '' }
  const undetermined = (detail) => ({ ...out, state: 'undetermined', detail })
  const fail = (detail) => ({ ...out, state: 'fail', detail })
  if (format === 'exit') {
    if (candidate.run === 'pass') return { ...out, state: 'pass' }
    return candidate.run === 'fail' ? fail(`the regression command failed (${candidate.detail})`) : undetermined(`the regression command is undetermined (${candidate.detail})`)
  }
  if (baseline === null || baseline === undefined || !baselineAcceptable(baseline, format)) {
    return undetermined(`there is no usable baseline to compare with${baseline?.detail ? ` (${baseline.detail})` : ''}`)
  }
  if (format === 'count') {
    if (candidate.run === 'undetermined') return undetermined(`the regression command is undetermined (${candidate.detail})`)
    if (candidate.run === 'fail') return fail(`the regression command failed (${candidate.detail})`)
    if (candidate.passCount === null) return undetermined('passCountRegex matched nothing in the candidate output')
    if (baseline.passCount === null) return undetermined('the baseline has no pass count')
    if (candidate.passCount < baseline.passCount) return fail(`the pass count dropped from ${baseline.passCount} to ${candidate.passCount}`)
    return { ...out, state: 'pass' }
  }
  if (candidate.state === 'undetermined' && (candidate.passed === null || !EXIT_REASONS.includes(candidate.runReason) || candidate.present.length === 0)) {
    return undetermined(candidate.detail)
  }
  if (baseline.passed === null) return undetermined('the baseline has no TAP results')
  const lost = []
  for (const description of Object.keys(baseline.passed)) {
    if (gone.has(description)) continue
    if (countOf(candidate.passed, description) < baseline.passed[description]) lost.push(description)
  }
  for (const description of Object.keys(baseline.failed ?? {})) {
    if (gone.has(description)) continue
    if (!candidate.present.includes(description) && !lost.includes(description)) lost.push(description)
  }
  const gained = Object.keys(candidate.passed).filter((description) => candidate.passed[description] > countOf(baseline.passed, description))
  const compared = { ...out, gained: gained.sort(), lost: lost.sort() }
  if (lost.length > 0) return { ...compared, state: 'fail', detail: `lost tests: ${lost.sort().join('; ')}` }
  if (baseline.run === 'pass' && candidate.run !== 'pass') {
    const detail = `the regression command ${candidate.run === 'fail' ? 'failed' : 'is undetermined'} (${candidate.detail}) although it passed on the baseline`
    return { ...compared, state: candidate.run === 'fail' ? 'fail' : 'undetermined', detail }
  }
  return { ...compared, state: 'pass' }
}

/**
 * Whether a second run of the suite shows the first failure to be flakiness (section 7.2 step 7): the
 * second run passes, or loses a different set of tests. A second run that is undetermined did not
 * reproduce the failure either.
 *
 * @param {{ state: string, lost: string[] }} first the failing comparison
 * @param {{ state: string, lost: string[] }} second the comparison of the re-run
 * @returns {{ flaky: boolean, differing: string[] }} `differing`: the test names lost in one run and not
 *   in the other
 */
export function judgeRerun(first, second) {
  const differing = [...first.lost.filter((name) => !second.lost.includes(name)), ...second.lost.filter((name) => !first.lost.includes(name))].sort()
  if (second.state !== 'fail') return { flaky: true, differing }
  return { flaky: differing.length > 0, differing }
}

/**
 * The regression step of the done gate on a candidate checkout: run the suite, compare with the
 * baseline, and re-run once before a failure is recorded.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.cwd the candidate's scratch repository (after setup)
 * @param {object | null} options.baseline the `state.baselines` entry of the tip the candidate was built on
 * @param {string} options.outputFile where the first run's output is stored
 * @param {string} options.rerunOutputFile where the re-run's output is stored
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ configured: boolean, state: 'pass' | 'fail' | 'undetermined' | 'skipped', flaky: boolean, differing: string[], comparison: object | null, rerun: object | null, result: object, tail: string, detail: string }>}
 *   `state` is `skipped` when no regression command is set. With `flaky` true the state is
 *   `undetermined`: the failure was not reproduced. `result` is the command result of the run that
 *   decided, `tail` its output tail
 */
export async function regressionStep(ctx, { cwd, candidate = null, allowProposed = false, baseline, outputFile, rerunOutputFile, signal = null, recheckBaseline = null }) {
  const first = await runRegression(ctx, { cwd, candidate, allowProposed, outputFile, signal })
  if (!first.configured) return { configured: false, state: 'skipped', flaky: false, differing: [], comparison: null, rerun: null, result: first.result, tail: '', detail: '' }
  const retired = first.migrationPolicy?.descriptions ?? ctx.config.project.regression.retired ?? []
  const comparison = compareRegression(baseline, first.measurement, { retired })
  // FLOW.md F11.4: the measurements, for the test catalogue's statistics; the receipt does not carry them.
  const base = { configured: true, flaky: false, differing: [], comparison, rerun: null, result: first.result, tail: first.result.tail, detail: comparison.detail, measurement: first.measurement, rerunMeasurement: null }
  if (comparison.state !== 'fail') return { ...base, state: comparison.state }
  const second = await runRegression(ctx, { cwd, candidate, allowProposed, outputFile: rerunOutputFile, signal })
  base.rerunMeasurement = second.measurement
  base.rerunMs = second.result?.ms ?? null
  const rerun = compareRegression(baseline, second.measurement, { retired })
  const verdict = judgeRerun(comparison, rerun)
  if (!verdict.flaky) {
    // Section 7.2 step 7: a suite that fails twice on the candidate is run once more on the baseline
    // commit, now. When the baseline fails too, the environment cannot pass the suite at the moment (a
    // timing-sensitive suite under load): that is not the candidate's failure.
    if (recheckBaseline !== null && !signal?.aborted) {
      const again = await recheckBaseline()
      if (again !== null && again.aborted !== true && again.configured && !again.acceptable) {
        return {
          ...base,
          state: 'undetermined',
          flaky: true,
          baselineFailsNow: true,
          differing: [],
          rerun,
          detail: `the regression suite failed twice on the candidate, and the baseline commit fails it too when run again now (${again.entry.state}: ${again.entry.detail}); the environment cannot pass the suite at the moment`,
        }
      }
    }
    return { ...base, state: 'fail', rerun }
  }
  return {
    ...base,
    state: 'undetermined',
    flaky: true,
    differing: verdict.differing,
    rerun,
    detail: `the regression suite failed once and ${rerun.state === 'pass' ? 'passed' : rerun.state === 'fail' ? 'lost different tests' : 'was undetermined'} when run again`,
  }
}

/**
 * The `regression` entry of a receipt (section 7.2 step 9).
 * @param {object | null} step from `regressionStep`, or null when the step did not run
 * @returns {object} `{ state: "skipped" }`, `{ state: "deferred" }` (section 7.10) or
 *   `{ state, passCount, baselinePassCount, gained, lost, exitCode, ms, outputSha256, truncated, flaky? }`
 */
export function regressionReceipt(step) {
  if (step === null || step === undefined || step.state === 'skipped') return { state: 'skipped' }
  // Section 7.10: the suite was left to the batched run on the accepted work.
  if (step.state === 'deferred') return step.selection === undefined ? { state: 'deferred' } : { state: 'deferred', selection: selectionReceipt(step.selection) }
  const entry = {
    state: step.state,
    passCount: step.comparison.passCount,
    baselinePassCount: step.comparison.baselinePassCount,
    gained: step.comparison.gained,
    lost: step.comparison.lost,
    exitCode: step.result.exitCode,
    ms: Math.round(step.result.ms),
    outputSha256: step.result.outputSha256,
    truncated: step.result.truncated,
  }
  if (step.rerun !== null) entry.rerun = { state: step.rerun.state, passCount: step.rerun.passCount, lost: step.rerun.lost }
  if (step.flaky) entry.flaky = true
  // FLOW.md F11.7: what a selecting gate ran.
  if (step.selection !== undefined) entry.selection = selectionReceipt(step.selection)
  return entry
}

/**
 * The `selection` of a receipt (FLOW.md F11.7): who chose, whether it was all, the targets run.
 * @param {{ by: string, all: boolean, targets: string[], reason: string }} selection
 * @returns {{ by: string, all: boolean, targets: string[], reason: string }}
 */
export function selectionReceipt({ by, all, targets, reason }) {
  return { by, all, targets: [...targets], reason }
}
