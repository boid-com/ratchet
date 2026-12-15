/**
 * The metric gate of DESIGN.md section 7.3 (`kind: "improve"`): decide whether a change improved a
 * measured quantity beyond noise.
 *
 * The metric command prints a number as its last non-empty output line. In scratch repositories of the
 * base and the candidate it is run in pairs; within a pair the order is chosen by a fair coin from a
 * seeded generator. For pair `i`, `d_i` is the difference oriented so that positive means better and
 * `e_i = d_i - delta_i`, where `delta_i` is `minEffect`, or `minEffect x |base_i|` when `relative`. After
 * `n` pairs the exact sign-flip permutation p-value is
 *
 *   p_n = #{ s in {-1,+1}^n : sum(s_i e_i) >= sum(e_i) } / 2^n
 *
 * with the identity included and sums compared with relative tolerance 1e-9. Looks are taken at
 * `n = n0 .. maxPairs`, where `n0` is the smallest `n >= minPairs` with `2^-n <= alpha / (maxPairs - n + 1)`,
 * and the threshold at every look is `alpha / (maxPairs - n0 + 1)`. Sampling stops at the first look at
 * or below the threshold (`improved`); reaching `maxPairs` without one is `not-improved`; a run that is
 * not `pass` or prints no finite number makes the result `undetermined`.
 *
 * `metric.json` in the attempt's evidence records the seed, each pair's order and samples, every look
 * and the result.
 */
import { randomInt } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { isRatchetError } from './errors.mjs'
import { removeRecursive, writeJson } from './fsx.mjs'
import { runSetup, writeHeldoutFiles } from './gate.mjs'
import { runStep } from './regression.mjs'

/** The relative tolerance with which sums are compared in the permutation test. */
export const SUM_TOLERANCE = 1e-9

const DECIMAL_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const LAST_LINE_BYTES = 64 * 1024

/**
 * Read a metric value from the output of a metric command: the last non-empty line, which must be a
 * finite decimal literal. `Infinity`, `NaN`, hexadecimal and anything with other text on the line are
 * not values.
 * @param {string} text the output, or its end
 * @returns {number | null}
 */
export function parseMetricValue(text) {
  const lines = String(text).split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return null
  const last = lines.at(-1)
  if (!DECIMAL_LITERAL.test(last)) return null
  const value = Number(last)
  return Number.isFinite(value) ? value : null
}

/**
 * The end of a stored output, enough to hold its last line.
 * @param {string} file
 * @returns {string | null} null when the file cannot be read, or when its last line is too long to be a number
 */
function readEnd(file) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch {
    return null
  }
  try {
    const { size } = fstatSync(fd)
    const length = Math.min(size, LAST_LINE_BYTES)
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, size - length + offset)
      if (read === 0) break
      offset += read
    }
    const text = buffer.subarray(0, offset).toString('utf8')
    if (size <= LAST_LINE_BYTES) return text
    // The window starts mid-file: only what follows its first newline is known to be whole lines.
    const firstBreak = text.indexOf('\n')
    return firstBreak === -1 || text.slice(firstBreak).trim() === '' ? null : text.slice(firstBreak + 1)
  } finally {
    closeSync(fd)
  }
}

/**
 * The looks of section 7.3 for a metric: the first look `n0` and the threshold every look uses.
 * @param {{ minPairs: number, maxPairs: number, alpha: number }} metric
 * @returns {{ n0: number, threshold: number, looks: number } | null} null when no `n0 <= maxPairs` exists:
 *   no look can reach its threshold (`metric-unreachable` at admission)
 */
export function lookPlan({ minPairs, maxPairs, alpha }) {
  for (let n = minPairs; n <= maxPairs; n += 1) {
    const looks = maxPairs - n + 1
    if (2 ** -n <= alpha / looks) return { n0: n, threshold: alpha / looks, looks }
  }
  return null
}

/**
 * A fair coin from a seeded generator (mulberry32): the same seed gives the same sequence.
 * @param {number} seed an integer; only its low 32 bits are used
 * @returns {() => boolean}
 */
export function createCoin(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) < 0x80000000
  }
}

/**
 * `e_i` of one pair: the difference oriented so that positive means better, minus the required effect.
 * @param {{ base: number, candidate: number, direction: 'min' | 'max', minEffect: number, relative: boolean }} pair
 * @returns {{ d: number, delta: number, e: number }}
 */
export function pairEffect({ base, candidate, direction, minEffect, relative }) {
  const d = direction === 'max' ? candidate - base : base - candidate
  const delta = relative ? minEffect * Math.abs(base) : minEffect
  return { d, delta, e: d - delta }
}

/**
 * Every signed sum of the values: `sum(s_i v_i)` for all sign patterns.
 * @param {readonly number[]} values
 * @returns {Float64Array} `2^values.length` sums
 */
function signedSums(values) {
  let sums = new Float64Array(1)
  for (const value of values) {
    const next = new Float64Array(sums.length * 2)
    for (let i = 0; i < sums.length; i += 1) {
      next[2 * i] = sums[i] + value
      next[2 * i + 1] = sums[i] - value
    }
    sums = next
  }
  return sums
}

/**
 * The exact sign-flip permutation p-value of section 7.3:
 * `#{ s in {-1,+1}^n : sum(s_i e_i) >= sum(e_i) } / 2^n`, the identity included. Sums are compared with
 * a tolerance of `SUM_TOLERANCE` times the sum of the absolute values.
 *
 * The count is exact: the sign patterns are enumerated in two halves that are then matched, so the cost
 * is about `2^(n/2)` instead of `2^n`.
 *
 * @param {readonly number[]} effects `e_1 .. e_n`
 * @returns {number} between `2^-n` and 1; 1 for an empty list
 */
export function permutationP(effects) {
  const n = effects.length
  if (n === 0) return 1
  if (effects.some((value) => !Number.isFinite(value))) throw new TypeError('permutationP: every effect must be a finite number')
  const total = effects.reduce((sum, value) => sum + value, 0)
  const scale = effects.reduce((sum, value) => sum + Math.abs(value), 0)
  const cutoff = total - SUM_TOLERANCE * scale
  const split = Math.floor(n / 2)
  const left = signedSums(effects.slice(0, split))
  const right = signedSums(effects.slice(split)).sort()
  let count = 0
  for (const partial of left) {
    // The first index of `right` whose sum reaches the cutoff together with `partial`.
    const need = cutoff - partial
    let low = 0
    let high = right.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (right[middle] >= need) high = middle
      else low = middle + 1
    }
    count += right.length - low
  }
  return count / 2 ** n
}

/**
 * Write a held-out metric's files into one of the supervisor's own checkouts (section 7.3). With
 * `metric.heldout` the files named by `metric.files` live under `.ratchet/heldout/` at the same relative
 * paths; they are never present in a worker's directory.
 *
 * @param {object} ctx
 * @param {{ metric: object, cwd: string }} options
 * @returns {{ ok: boolean, problem: string | null }} `ok` true when nothing had to be written
 */
export function prepareMetricCheckout(ctx, { metric, cwd }) {
  if (!metric.heldout || metric.files.length === 0) return { ok: true, problem: null }
  const written = writeHeldoutFiles({ sourceDir: ctx.paths.heldoutDir(), dir: cwd, files: metric.files })
  return { ok: written.ok, problem: written.problem }
}

/**
 * Run the metric command once in a checkout and read its value.
 *
 * @param {object} ctx
 * @param {{ metric: object, cwd: string, outputFile: string, signal?: AbortSignal | null }} options
 *   `outputFile`: where the output is stored (it is read back for the value)
 * @returns {Promise<{ value: number | null, state: 'pass' | 'undetermined', detail: string, aborted: boolean, result: object }>}
 *   `value` is null, and `state` `undetermined`, when the run was not `pass` or printed no finite number
 */
export async function measureMetric(ctx, { metric, cwd, outputFile, signal = null }) {
  const result = await runStep(ctx, { cmd: metric.cmd, timeoutSec: metric.timeoutSec, cwd, outputFile, signal })
  const undetermined = (detail) => ({ value: null, state: 'undetermined', detail, aborted: result.aborted === true, result })
  if (!result.configured) return undetermined('the metric has no command')
  if (result.state !== 'pass') return undetermined(`the metric command did not pass: ${result.detail}`)
  const end = readEnd(outputFile)
  const value = end === null ? null : parseMetricValue(end)
  if (value === null) return undetermined('the last non-empty line of the metric output is not a finite number')
  return { value, state: 'pass', detail: '', aborted: false, result }
}

/**
 * @param {readonly number[]} values
 * @returns {number | null} the mean, null for an empty list
 */
function mean(values) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
}

/**
 * The metric gate (section 7.3) for one candidate.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task a task with `kind: "improve"` and a metric
 * @param {number} options.attempt
 * @param {string} options.base the commit the candidate is compared with (the contract base; after a
 *   replay, the new integration tip with the task's contract files)
 * @param {string} options.candidate the gated candidate
 * @param {boolean} [options.replay] the re-run after a replay: evidence goes to `metric-replay.json`
 * @param {number | null} [options.seed] seed of the order generator (default: random); recorded in the evidence
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ result: 'improved' | 'not-improved' | 'undetermined' | 'aborted', outcome: null | 'not-improved' | 'infra' | 'aborted', cause: string | null, pairs: number, p: number | null, threshold: number | null, n0: number | null, seed: number, baseMean: number | null, candidateMean: number | null, detail: string, feedback: string | null, file: string }>}
 *   `outcome` is the attempt outcome the result means (section 7.2 step 8 for `undetermined`:
 *   `not-improved` when the candidate's run was the undetermined one and the base runs were determinate,
 *   otherwise `infra` with `cause`); null for `improved`. `pairs` counts completed pairs. `feedback` is
 *   the line for the next brief. `file` is the evidence file
 */
export async function runMetricGate(ctx, { task, attempt, base, candidate, replay = false, seed = null, signal = null }) {
  const { metric } = task
  if (metric === null || typeof metric !== 'object') throw new TypeError(`runMetricGate: task ${task.id} has no metric`)
  const startedAt = ctx.clock.iso()
  const usedSeed = seed ?? randomInt(0, 0x100000000)
  const coin = createCoin(usedSeed)
  const plan = lookPlan(metric)
  const file = ctx.paths.evidence(task.id, attempt, replay ? 'metric-replay.json' : 'metric.json')
  const dirs = {
    base: ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'metric-base' }),
    candidate: ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'metric-cand' }),
  }
  const io = ctx.paths.io({ taskId: task.id, attempt, purpose: 'metric' })
  const pairs = []
  const looks = []
  const effects = []
  let decided = null

  /** Stop with `undetermined`: `attributed` says the candidate, not the base or the machine, is the reason. */
  const undetermined = (detail, { attributed = false, cause = 'gate' } = {}) => ({
    result: 'undetermined',
    outcome: attributed ? 'not-improved' : 'infra',
    cause: attributed ? null : cause,
    detail,
  })

  try {
    if (plan === null) {
      decided = undetermined('no look of this metric can reach its threshold (metric-unreachable)')
    } else {
      for (const side of ['base', 'candidate']) {
        await ctx.git.materialize({ commit: side === 'base' ? base : candidate, dir: dirs[side] })
        const setup = await runSetup(ctx, { cwd: dirs[side], outputFile: join(io, `setup-${side}.out`), signal })
        if (setup.aborted === true) decided = { result: 'aborted', outcome: 'aborted', cause: null, detail: 'the supervisor was interrupted while the metric ran' }
        else if (setup.state !== 'skipped' && setup.state !== 'pass') decided = undetermined(`project.setup did not pass on the ${side} checkout: ${setup.detail}`, { cause: 'setup' })
        if (decided !== null) break
        const prepared = prepareMetricCheckout(ctx, { metric, cwd: dirs[side] })
        if (!prepared.ok) decided = undetermined(`the held-out metric files could not be written into the ${side} checkout (${prepared.problem})`, { attributed: side === 'candidate' })
        if (decided !== null) break
      }
    }
    const measure = (side) => measureMetric(ctx, { metric, cwd: dirs[side], outputFile: join(io, `${side}.out`), signal })
    for (let n = 1; decided === null && n <= metric.maxPairs; n += 1) {
      const order = coin() ? 'base-first' : 'candidate-first'
      const sides = order === 'base-first' ? ['base', 'candidate'] : ['candidate', 'base']
      const runs = {}
      for (const side of sides) {
        runs[side] = await measure(side)
        if (runs[side].value === null) break
      }
      const broken = sides.find((side) => runs[side] !== undefined && runs[side].value === null)
      if (broken === undefined) {
        const effect = pairEffect({ base: runs.base.value, candidate: runs.candidate.value, direction: metric.direction, minEffect: metric.minEffect, relative: metric.relative })
        effects.push(effect.e)
        pairs.push({ n, order, base: runs.base.value, candidate: runs.candidate.value, d: effect.d, e: effect.e })
        if (n < plan.n0) continue
        const p = permutationP(effects)
        looks.push({ n, p })
        if (p <= plan.threshold) decided = { result: 'improved', outcome: null, cause: null, detail: `p = ${p} at ${n} pairs, at or below the threshold ${plan.threshold}` }
        continue
      }
      // A candidate run that gave no value is the candidate's doing only if the base gives one.
      if (broken === 'candidate' && runs.base === undefined) runs.base = await measure('base')
      pairs.push({ n, order, base: runs.base?.value ?? null, candidate: runs.candidate?.value ?? null, d: null, e: null, undetermined: broken, detail: runs[broken].detail })
      if (Object.values(runs).some((run) => run.aborted)) {
        decided = { result: 'aborted', outcome: 'aborted', cause: null, detail: 'the supervisor was interrupted while the metric ran' }
      } else if (broken === 'candidate' && runs.base.value !== null) {
        decided = undetermined(`on the candidate, ${runs.candidate.detail}, while the base gave a value`, { attributed: true })
      } else {
        decided = undetermined(`on the base, ${runs.base.detail}`)
      }
    }
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    decided = undetermined(`git could not prepare the metric checkouts: ${error.message}`, { cause: 'git' })
  } finally {
    removeRecursive(dirs.base)
    removeRecursive(dirs.candidate)
    removeRecursive(io)
  }
  decided ??= { result: 'not-improved', outcome: 'not-improved', cause: null, detail: `no look reached the threshold ${plan.threshold} within ${metric.maxPairs} pairs` }

  const complete = pairs.filter((pair) => pair.e !== null)
  const baseMean = mean(complete.map((pair) => pair.base))
  const candidateMean = mean(complete.map((pair) => pair.candidate))
  const p = looks.at(-1)?.p ?? null
  let feedback = null
  if (decided.outcome === 'not-improved') {
    feedback = decided.result === 'undetermined'
      ? `not-improved: the metric \`${metric.heldout ? '(held-out)' : metric.cmd}\` could not be measured on your change: ${decided.detail}.`
      : `not-improved: over ${complete.length} paired runs the metric averaged ${candidateMean} on your change and ${baseMean} on the base (${metric.direction === 'max' ? 'higher' : 'lower'} is better); that difference is not distinguishable from noise.`
  }
  writeJson(file, {
    taskId: task.id,
    attempt,
    base,
    candidate,
    ...(replay ? { replay: true } : {}),
    metric: { direction: metric.direction, minEffect: metric.minEffect, relative: metric.relative, minPairs: metric.minPairs, maxPairs: metric.maxPairs, alpha: metric.alpha, heldout: metric.heldout },
    seed: usedSeed,
    n0: plan?.n0 ?? null,
    threshold: plan?.threshold ?? null,
    pairs,
    looks,
    result: decided.result,
    outcome: decided.outcome,
    p,
    baseMean,
    candidateMean,
    detail: decided.detail,
    startedAt,
    endedAt: ctx.clock.iso(),
  })
  const event = { taskId: task.id, attempt, result: decided.result, pairs: complete.length }
  if (p !== null) event.p = p
  if (replay) event.replay = true
  ctx.journal.append('metric.result', event)
  return {
    result: decided.result,
    outcome: decided.outcome,
    cause: decided.cause,
    pairs: complete.length,
    p,
    threshold: plan?.threshold ?? null,
    n0: plan?.n0 ?? null,
    seed: usedSeed,
    baseMean,
    candidateMean,
    detail: decided.detail,
    feedback,
    file,
  }
}
